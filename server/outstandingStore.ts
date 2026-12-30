import crypto from 'node:crypto';
import type { PoolClient } from 'pg';
import type {
  OutstandingAuditLogRecord,
  OutstandingCompatibilityNote,
  OutstandingCustomerMappingRecord,
  OutstandingImportIssueRecord,
  OutstandingInvoiceRecord,
  OutstandingReconciliationSummary,
  OutstandingReportVersionSummary,
  OutstandingSchemaStatus,
  OutstandingSchemaVersionRecord,
  OutstandingSidePanelData,
} from '../src/types.ts';
import type { AwsDatabaseService } from './awsDb.ts';
import {
  buildDefaultSchemaVersions,
  normalizeCustomerCodeKey,
  normalizeLookupName,
  resolveCustomerMatch,
  roundCurrency2,
  type CustomerDirectoryLookupEntry,
  type ParsedAndValidatedReport,
} from './outstandingEngine.ts';

interface StoredReportFull extends OutstandingReportVersionSummary {
  titleBlock: Record<string, unknown>;
  groupingMeta: Record<string, unknown>;
  footerSummary: Record<string, unknown>;
  rawPayload: Record<string, unknown>;
}

interface LocalOutstandingStoreState extends Record<string, unknown> {
  schemas: OutstandingSchemaVersionRecord[];
  reports: StoredReportFull[];
  invoicesByReport: Record<string, OutstandingInvoiceRecord[]>;
  issuesByReport: Record<string, OutstandingImportIssueRecord[]>;
  mappings: OutstandingCustomerMappingRecord[];
  auditLogs: OutstandingAuditLogRecord[];
}

function toIsoString(val: unknown): string {
  if (!val) return new Date().toISOString();
  if (val instanceof Date) return val.toISOString();
  const dt = new Date(String(val));
  return Number.isNaN(dt.getTime()) ? new Date().toISOString() : dt.toISOString();
}

function toNullableIsoDate(val: unknown): string | null {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString().slice(0, 10);
  const str = String(val).trim();
  if (!str) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) return str.slice(0, 10);
  const dt = new Date(str);
  return Number.isNaN(dt.getTime()) ? null : dt.toISOString().slice(0, 10);
}

export class OutstandingStore {
  private awsDb: AwsDatabaseService;
  private baseDir: string;
  private seededPg = false;

  constructor(awsDb: AwsDatabaseService, baseDir: string) {
    this.awsDb = awsDb;
    this.baseDir = baseDir;
  }

  private async ensureSeeded(): Promise<void> {
    const pool = await this.awsDb.getPgPool();
    const defaults = buildDefaultSchemaVersions(this.baseDir);
    if (pool) {
      if (this.seededPg) return;
      for (const s of defaults) {
        await pool.query(
          `INSERT INTO outstanding_schema_versions (
            id, schema_version, format_id, format_name, module_name, source_template,
            sheet_name, status, is_default, schema_definition, compatibility_notes,
            approved_by_email, approved_at, created_by_email, created_at, updated_at
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12,$13,$14,$15,$16)
          ON CONFLICT (schema_version) DO NOTHING`,
          [
            s.id,
            s.schemaVersion,
            s.formatId,
            s.formatName,
            s.module,
            s.sourceTemplate,
            s.sheetName,
            s.status,
            s.isDefault,
            JSON.stringify(s.schemaDefinition),
            JSON.stringify(s.compatibilityNotes),
            s.approvedByEmail || '',
            s.approvedAt || null,
            s.createdByEmail,
            s.createdAt,
            s.updatedAt,
          ]
        );
      }
      this.seededPg = true;
      return;
    }

    const existing = await this.awsDb.loadLocalOutstandingStore<LocalOutstandingStoreState>();
    if (!existing) {
      const initial: LocalOutstandingStoreState = {
        schemas: defaults,
        reports: [],
        invoicesByReport: {},
        issuesByReport: {},
        mappings: [],
        auditLogs: [],
      };
      await this.awsDb.saveLocalOutstandingStore(initial);
    } else if (!Array.isArray(existing.schemas) || existing.schemas.length === 0) {
      existing.schemas = defaults;
      await this.awsDb.saveLocalOutstandingStore(existing);
    }
  }

  private async getLocalState(): Promise<LocalOutstandingStoreState> {
    await this.ensureSeeded();
    const state = await this.awsDb.loadLocalOutstandingStore<LocalOutstandingStoreState>();
    return (
      state || {
        schemas: buildDefaultSchemaVersions(this.baseDir),
        reports: [],
        invoicesByReport: {},
        issuesByReport: {},
        mappings: [],
        auditLogs: [],
      }
    );
  }

  private async saveLocalState(next: LocalOutstandingStoreState): Promise<void> {
    await this.awsDb.saveLocalOutstandingStore(next);
  }

  async appendAuditLog(entry: Omit<OutstandingAuditLogRecord, 'id' | 'occurredAt'>): Promise<void> {
    await this.ensureSeeded();
    const id = `OAUD-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    const occurredAt = new Date().toISOString();
    const pool = await this.awsDb.getPgPool();

    if (pool) {
      await pool.query(
        `INSERT INTO outstanding_audit_logs (
          id, actor_type, actor_user_id, actor_email, actor_role, action,
          report_version_id, schema_version, target_customer_code, ip_address, summary, details, occurred_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13)`,
        [
          id,
          entry.actorType,
          entry.actorUserId,
          entry.actorEmail,
          entry.actorRole,
          entry.action,
          entry.reportVersionId,
          entry.schemaVersion,
          entry.targetCustomerCode,
          entry.ipAddress,
          entry.summary,
          JSON.stringify(entry.details || {}),
          occurredAt,
        ]
      );
      return;
    }

    const state = await this.getLocalState();
    state.auditLogs.unshift({
      id,
      ...entry,
      occurredAt,
    });
    if (state.auditLogs.length > 5000) {
      state.auditLogs = state.auditLogs.slice(0, 5000);
    }
    await this.saveLocalState(state);
  }

  async listAuditLogs(limit = 200): Promise<OutstandingAuditLogRecord[]> {
    await this.ensureSeeded();
    const safeLimit = Math.min(500, Math.max(1, Math.floor(limit)));
    const pool = await this.awsDb.getPgPool();
    if (pool) {
      const res = await pool.query<{
        id: string;
        actor_type: 'internal' | 'customer' | 'system';
        actor_user_id: string;
        actor_email: string;
        actor_role: string;
        action: string;
        report_version_id: string;
        schema_version: string;
        target_customer_code: string;
        ip_address: string;
        summary: string;
        details: Record<string, unknown>;
        occurred_at: Date | string;
      }>(
        `SELECT id, actor_type, actor_user_id, actor_email, actor_role, action,
                report_version_id, schema_version, target_customer_code, ip_address, summary, details, occurred_at
         FROM outstanding_audit_logs
         ORDER BY occurred_at DESC
         LIMIT $1`,
        [safeLimit]
      );
      return res.rows.map((r) => ({
        id: r.id,
        actorType: r.actor_type,
        actorUserId: r.actor_user_id,
        actorEmail: r.actor_email,
        actorRole: r.actor_role,
        action: r.action,
        reportVersionId: r.report_version_id,
        schemaVersion: r.schema_version,
        targetCustomerCode: r.target_customer_code,
        ipAddress: r.ip_address,
        summary: r.summary,
        details: r.details || {},
        occurredAt: toIsoString(r.occurred_at),
      }));
    }

    const state = await this.getLocalState();
    return state.auditLogs.slice(0, safeLimit);
  }

  async listSchemaVersions(): Promise<OutstandingSchemaVersionRecord[]> {
    await this.ensureSeeded();
    const pool = await this.awsDb.getPgPool();
    if (pool) {
      const res = await pool.query<{
        id: string;
        schema_version: string;
        format_id: string;
        format_name: string;
        module_name: string;
        source_template: string;
        sheet_name: string;
        status: OutstandingSchemaStatus;
        is_default: boolean;
        schema_definition: Record<string, unknown>;
        compatibility_notes: OutstandingCompatibilityNote[];
        approved_by_email: string;
        approved_at: Date | string | null;
        created_by_email: string;
        created_at: Date | string;
        updated_at: Date | string;
      }>(
        `SELECT id, schema_version, format_id, format_name, module_name, source_template, sheet_name,
                status, is_default, schema_definition, compatibility_notes, approved_by_email, approved_at,
                created_by_email, created_at, updated_at
         FROM outstanding_schema_versions
         ORDER BY is_default DESC, created_at ASC`
      );
      return res.rows.map((r) => ({
        id: r.id,
        schemaVersion: r.schema_version,
        formatId: r.format_id,
        formatName: r.format_name,
        module: r.module_name,
        sourceTemplate: r.source_template,
        sheetName: r.sheet_name,
        status: r.status,
        isDefault: r.is_default,
        schemaDefinition: r.schema_definition || {},
        compatibilityNotes: Array.isArray(r.compatibility_notes) ? r.compatibility_notes : [],
        approvedByEmail: r.approved_by_email || '',
        approvedAt: r.approved_at ? toIsoString(r.approved_at) : null,
        createdByEmail: r.created_by_email,
        createdAt: toIsoString(r.created_at),
        updatedAt: toIsoString(r.updated_at),
      }));
    }

    const state = await this.getLocalState();
    return [...state.schemas];
  }

  async updateSchemaStatus(params: {
    schemaVersion: string;
    status: OutstandingSchemaStatus;
    setDefault?: boolean;
    actorEmail: string;
    actorUid: string;
    actorRole: string;
    ipAddress: string;
  }): Promise<OutstandingSchemaVersionRecord | null> {
    await this.ensureSeeded();
    const nowIso = new Date().toISOString();
    const pool = await this.awsDb.getPgPool();

    if (pool) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const check = await client.query<{ schema_version: string }>(
          'SELECT schema_version FROM outstanding_schema_versions WHERE schema_version = $1',
          [params.schemaVersion]
        );
        if (check.rowCount === 0) {
          await client.query('ROLLBACK');
          return null;
        }
        if (params.setDefault) {
          await client.query('UPDATE outstanding_schema_versions SET is_default = FALSE WHERE is_default = TRUE');
        }
        await client.query(
          `UPDATE outstanding_schema_versions
           SET status = $1,
               is_default = COALESCE($2, is_default),
               approved_by_email = CASE WHEN $1 = 'approved' THEN $3 ELSE approved_by_email END,
               approved_at = CASE WHEN $1 = 'approved' THEN NOW() ELSE approved_at END,
               updated_at = NOW()
           WHERE schema_version = $4`,
          [params.status, typeof params.setDefault === 'boolean' ? params.setDefault : null, params.actorEmail, params.schemaVersion]
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    } else {
      const state = await this.getLocalState();
      const target = state.schemas.find((s) => s.schemaVersion === params.schemaVersion);
      if (!target) return null;
      if (params.setDefault) {
        for (const s of state.schemas) s.isDefault = false;
        target.isDefault = true;
      }
      target.status = params.status;
      if (params.status === 'approved') {
        target.approvedByEmail = params.actorEmail;
        target.approvedAt = nowIso;
      }
      target.updatedAt = nowIso;
      await this.saveLocalState(state);
    }

    await this.appendAuditLog({
      actorType: 'internal',
      actorUserId: params.actorUid,
      actorEmail: params.actorEmail,
      actorRole: params.actorRole,
      action: params.status === 'approved' ? 'SCHEMA_VERSION_APPROVED' : 'SCHEMA_VERSION_UPDATED',
      reportVersionId: '',
      schemaVersion: params.schemaVersion,
      targetCustomerCode: '',
      ipAddress: params.ipAddress,
      summary: `Updated schema ${params.schemaVersion} status to ${params.status}${params.setDefault ? ' (set as default)' : ''}`,
      details: { status: params.status, setDefault: Boolean(params.setDefault) },
    });

    const list = await this.listSchemaVersions();
    return list.find((s) => s.schemaVersion === params.schemaVersion) || null;
  }

  async createSchemaVersion(params: {
    schemaVersion: string;
    formatId: string;
    formatName: string;
    sourceTemplate?: string;
    sheetName?: string;
    schemaDefinition: Record<string, unknown>;
    compatibilityNotes?: OutstandingCompatibilityNote[];
    actorEmail: string;
    actorUid: string;
    actorRole: string;
    ipAddress: string;
  }): Promise<OutstandingSchemaVersionRecord> {
    await this.ensureSeeded();
    const nowIso = new Date().toISOString();
    const rec: OutstandingSchemaVersionRecord = {
      id: `SCHEMA-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      schemaVersion: params.schemaVersion.trim(),
      formatId: params.formatId.trim() || 'TOTAL_RECEIVABLE_V1',
      formatName: params.formatName.trim(),
      module: 'Finance / Sales Receivable',
      sourceTemplate: params.sourceTemplate || 'Receivable_Format.xlsx',
      sheetName: params.sheetName || 'Total Receivable',
      status: 'pending_verification',
      isDefault: false,
      schemaDefinition: params.schemaDefinition,
      compatibilityNotes: params.compatibilityNotes || [],
      approvedByEmail: '',
      approvedAt: null,
      createdByEmail: params.actorEmail,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const pool = await this.awsDb.getPgPool();
    if (pool) {
      await pool.query(
        `INSERT INTO outstanding_schema_versions (
          id, schema_version, format_id, format_name, module_name, source_template,
          sheet_name, status, is_default, schema_definition, compatibility_notes,
          approved_by_email, approved_at, created_by_email, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12,$13,$14,$15,$16)`,
        [
          rec.id,
          rec.schemaVersion,
          rec.formatId,
          rec.formatName,
          rec.module,
          rec.sourceTemplate,
          rec.sheetName,
          rec.status,
          rec.isDefault,
          JSON.stringify(rec.schemaDefinition),
          JSON.stringify(rec.compatibilityNotes),
          '',
          null,
          rec.createdByEmail,
          rec.createdAt,
          rec.updatedAt,
        ]
      );
    } else {
      const state = await this.getLocalState();
      if (state.schemas.some((s) => s.schemaVersion === rec.schemaVersion)) {
        throw new Error(`Schema version "${rec.schemaVersion}" already exists.`);
      }
      state.schemas.push(rec);
      await this.saveLocalState(state);
    }

    await this.appendAuditLog({
      actorType: 'internal',
      actorUserId: params.actorUid,
      actorEmail: params.actorEmail,
      actorRole: params.actorRole,
      action: 'SCHEMA_VERSION_CREATED',
      reportVersionId: '',
      schemaVersion: rec.schemaVersion,
      targetCustomerCode: '',
      ipAddress: params.ipAddress,
      summary: `Registered controlled schema version ${rec.schemaVersion} (${rec.formatName})`,
      details: { formatId: rec.formatId },
    });

    return rec;
  }

  async listCustomerMappings(): Promise<OutstandingCustomerMappingRecord[]> {
    await this.ensureSeeded();
    const pool = await this.awsDb.getPgPool();
    if (pool) {
      const res = await pool.query<{
        id: string;
        source_customer_name: string;
        normalized_source_name: string;
        dealer_id: string;
        customer_code: string;
        customer_name: string;
        notes: string;
        verified_by_email: string;
        verified_at: Date | string;
        is_active: boolean;
      }>(
        `SELECT id, source_customer_name, normalized_source_name, dealer_id, customer_code,
                customer_name, notes, verified_by_email, verified_at, is_active
         FROM outstanding_customer_mappings
         ORDER BY verified_at DESC`
      );
      return res.rows.map((r) => ({
        id: r.id,
        sourceCustomerName: r.source_customer_name,
        normalizedSourceName: r.normalized_source_name,
        dealerId: r.dealer_id,
        customerCode: r.customer_code,
        customerName: r.customer_name,
        notes: r.notes,
        verifiedByEmail: r.verified_by_email,
        verifiedAt: toIsoString(r.verified_at),
        isActive: r.is_active,
      }));
    }

    const state = await this.getLocalState();
    return [...state.mappings];
  }

  async upsertCustomerMappingAndRevalidateDrafts(params: {
    sourceCustomerName: string;
    targetCustomer: CustomerDirectoryLookupEntry;
    notes: string;
    actorUid: string;
    actorEmail: string;
    actorRole: string;
    ipAddress: string;
    customerDirectory: CustomerDirectoryLookupEntry[];
  }): Promise<{ mapping: OutstandingCustomerMappingRecord; revalidatedDraftIds: string[] }> {
    await this.ensureSeeded();
    const norm = normalizeLookupName(params.sourceCustomerName);
    if (!norm) throw new Error('Source customer name is required.');
    const nowIso = new Date().toISOString();
    const mappingId = `OCMAP-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;

    const pool = await this.awsDb.getPgPool();
    let savedMapping: OutstandingCustomerMappingRecord = {
      id: mappingId,
      sourceCustomerName: params.sourceCustomerName.trim(),
      normalizedSourceName: norm,
      dealerId: params.targetCustomer.dealerId || params.targetCustomer.customerCode,
      customerCode: params.targetCustomer.customerCode,
      customerName: params.targetCustomer.customerName,
      notes: params.notes.trim(),
      verifiedByEmail: params.actorEmail,
      verifiedAt: nowIso,
      isActive: true,
    };

    let existingAction: 'CUSTOMER_MAPPING_CREATED' | 'CUSTOMER_MAPPING_UPDATED' = 'CUSTOMER_MAPPING_CREATED';
    const revalidatedDraftIds: string[] = [];

    if (pool) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const prev = await client.query<{ id: string }>(
          'SELECT id FROM outstanding_customer_mappings WHERE normalized_source_name = $1',
          [norm]
        );
        if ((prev.rowCount || 0) > 0) existingAction = 'CUSTOMER_MAPPING_UPDATED';

        const upRes = await client.query<{ id: string }>(
          `INSERT INTO outstanding_customer_mappings (
            id, source_customer_name, normalized_source_name, dealer_id, customer_code,
            customer_name, notes, verified_by_email, verified_at, is_active, created_at, updated_at
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,TRUE,$9,$9)
          ON CONFLICT (normalized_source_name) DO UPDATE SET
            source_customer_name = EXCLUDED.source_customer_name,
            dealer_id = EXCLUDED.dealer_id,
            customer_code = EXCLUDED.customer_code,
            customer_name = EXCLUDED.customer_name,
            notes = EXCLUDED.notes,
            verified_by_email = EXCLUDED.verified_by_email,
            verified_at = EXCLUDED.verified_at,
            is_active = TRUE,
            updated_at = NOW()
          RETURNING id`,
          [
            savedMapping.id,
            savedMapping.sourceCustomerName,
            norm,
            savedMapping.dealerId,
            savedMapping.customerCode,
            savedMapping.customerName,
            savedMapping.notes,
            savedMapping.verifiedByEmail,
            nowIso,
          ]
        );
        savedMapping.id = upRes.rows[0]?.id || savedMapping.id;

        // Re-link unmatched/ambiguous rows inside unpublished drafts ONLY (never touch published/superseded historical versions)
        const drafts = await client.query<{
          id: string;
          duplicate_invoice_count: number;
          invalid_row_count: number;
          reconciliation_summary: OutstandingReconciliationSummary;
        }>(
          `SELECT id, duplicate_invoice_count, invalid_row_count, reconciliation_summary
           FROM outstanding_report_versions
           WHERE publication_status IN ('needs_review', 'draft_validated')`
        );

        for (const draft of drafts.rows) {
          const upd = await client.query(
            `UPDATE outstanding_invoices
             SET dealer_id = $1,
                 customer_code = $2,
                 matched_customer_account_id = $3,
                 region_code = $4,
                 assigned_sales_exec_uid = $5,
                 assigned_sales_exec_email = $6,
                 assigned_sales_exec_name = $7,
                 assigned_asm_name = $8,
                 assigned_asm_email = $9,
                 match_status = 'matched',
                 match_method = 'admin_mapping',
                 updated_at = NOW()
             WHERE report_version_id = $10
               AND match_status <> 'matched'
               AND LOWER(TRIM(REGEXP_REPLACE(source_customer_name, '\\s+', ' ', 'g'))) = $11`,
            [
              savedMapping.dealerId,
              savedMapping.customerCode,
              params.targetCustomer.matchedCustomerAccountId,
              params.targetCustomer.regionCode,
              params.targetCustomer.assignedSalesExecUid,
              params.targetCustomer.assignedSalesExecEmail,
              params.targetCustomer.assignedSalesExecName,
              params.targetCustomer.assignedAsmName,
              params.targetCustomer.assignedAsmEmail,
              draft.id,
              norm,
            ]
          );
          if ((upd.rowCount || 0) > 0) {
            await client.query(
              `UPDATE outstanding_import_issues
               SET resolved = TRUE,
                   resolution_notes = $1
               WHERE report_version_id = $2
                 AND issue_type IN ('unmatched_customer', 'ambiguous_customer')
                 AND LOWER(TRIM(REGEXP_REPLACE(source_customer_name, '\\s+', ' ', 'g'))) = $3`,
              [`Mapped to ${savedMapping.dealerId} by ${params.actorEmail}`, draft.id, norm]
            );
            const countsRes = await client.query<{ matched_cnt: string; unmatched_cnt: string }>(
              `SELECT
                 COUNT(*) FILTER (WHERE match_status = 'matched')::text AS matched_cnt,
                 COUNT(*) FILTER (WHERE match_status <> 'matched')::text AS unmatched_cnt
               FROM outstanding_invoices
               WHERE report_version_id = $1`,
              [draft.id]
            );
            const matchedCnt = Number(countsRes.rows[0]?.matched_cnt || 0);
            const unmatchedCnt = Number(countsRes.rows[0]?.unmatched_cnt || 0);
            const reconciled = draft.reconciliation_summary?.reconciled !== false;
            const nextStatus =
              draft.invalid_row_count > 0 || draft.duplicate_invoice_count > 0 || !reconciled
                ? 'rejected'
                : unmatchedCnt > 0
                  ? 'needs_review'
                  : 'draft_validated';
            await client.query(
              `UPDATE outstanding_report_versions
               SET matched_rows = $1,
                   unmatched_rows = $2,
                   publication_status = $3,
                   updated_at = NOW()
               WHERE id = $4`,
              [matchedCnt, unmatchedCnt, nextStatus, draft.id]
            );
            revalidatedDraftIds.push(draft.id);
          }
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    } else {
      const state = await this.getLocalState();
      const idx = state.mappings.findIndex((m) => m.normalizedSourceName === norm);
      if (idx >= 0) {
        existingAction = 'CUSTOMER_MAPPING_UPDATED';
        savedMapping = { ...savedMapping, id: state.mappings[idx].id };
        state.mappings[idx] = savedMapping;
      } else {
        state.mappings.unshift(savedMapping);
      }

      for (const report of state.reports) {
        if (report.publicationStatus !== 'needs_review' && report.publicationStatus !== 'draft_validated') {
          continue;
        }
        const invs = state.invoicesByReport[report.id] || [];
        let touched = false;
        for (const inv of invs) {
          if (inv.matchStatus !== 'matched' && normalizeLookupName(inv.customerName) === norm) {
            const matchRes = resolveCustomerMatch(
              { suppliedDealerId: '', suppliedCustomerCode: '', sourceCustomerName: inv.customerName },
              params.customerDirectory,
              state.mappings
            );
            if (matchRes.matchStatus === 'matched' && matchRes.matched) {
              inv.dealerId = matchRes.matched.dealerId;
              inv.customerCode = matchRes.matched.customerCode;
              inv.matchedCustomerAccountId = matchRes.matched.matchedCustomerAccountId;
              inv.regionCode = matchRes.matched.regionCode;
              inv.assignedSalesExecUid = matchRes.matched.assignedSalesExecUid;
              inv.assignedSalesExecEmail = matchRes.matched.assignedSalesExecEmail;
              inv.assignedSalesExecName = matchRes.matched.assignedSalesExecName;
              inv.assignedAsmName = matchRes.matched.assignedAsmName;
              inv.assignedAsmEmail = matchRes.matched.assignedAsmEmail;
              inv.matchStatus = 'matched';
              inv.matchMethod = 'admin_mapping';
              touched = true;
            }
          }
        }
        if (touched) {
          const issues = state.issuesByReport[report.id] || [];
          for (const iss of issues) {
            if (
              (iss.issueType === 'unmatched_customer' || iss.issueType === 'ambiguous_customer') &&
              normalizeLookupName(iss.sourceCustomerName) === norm
            ) {
              iss.resolved = true;
              iss.resolutionNotes = `Mapped to ${savedMapping.dealerId} by ${params.actorEmail}`;
            }
          }
          report.matchedRows = invs.filter((i) => i.matchStatus === 'matched').length;
          report.unmatchedRows = invs.filter((i) => i.matchStatus !== 'matched').length;
          const reconciled = report.reconciliationSummary?.reconciled !== false;
          report.publicationStatus =
            report.invalidRowCount > 0 || report.duplicateInvoiceCount > 0 || !reconciled
              ? 'rejected'
              : report.unmatchedRows > 0
                ? 'needs_review'
                : 'draft_validated';
          revalidatedDraftIds.push(report.id);
        }
      }
      await this.saveLocalState(state);
    }

    await this.appendAuditLog({
      actorType: 'internal',
      actorUserId: params.actorUid,
      actorEmail: params.actorEmail,
      actorRole: params.actorRole,
      action: existingAction,
      reportVersionId: revalidatedDraftIds[0] || '',
      schemaVersion: '',
      targetCustomerCode: savedMapping.customerCode,
      ipAddress: params.ipAddress,
      summary: `Mapped source customer "${savedMapping.sourceCustomerName}" -> ${savedMapping.dealerId} (${savedMapping.customerName})`,
      details: {
        sourceCustomerName: savedMapping.sourceCustomerName,
        dealerId: savedMapping.dealerId,
        revalidatedDraftIds,
      },
    });

    return { mapping: savedMapping, revalidatedDraftIds };
  }

  async createReportDraftVersion(params: {
    reportVersionId: string;
    sourceFileName: string;
    rawPayload: Record<string, unknown>;
    parsed: ParsedAndValidatedReport;
    actorUid: string;
    actorEmail: string;
    actorName: string;
    actorRole: string;
    ipAddress: string;
  }): Promise<OutstandingReportVersionSummary> {
    await this.ensureSeeded();
    const { parsed } = params;
    const nowIso = new Date().toISOString();
    const pool = await this.awsDb.getPgPool();

    let versionNumber = 1;
    if (pool) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const vRes = await client.query<{ max_ver: string }>(
          'SELECT COALESCE(MAX(version_number), 0)::text AS max_ver FROM outstanding_report_versions'
        );
        versionNumber = Number(vRes.rows[0]?.max_ver || 0) + 1;

        await client.query(
          `INSERT INTO outstanding_report_versions (
            id, version_number, schema_version, format_id, source_file_name, company_name,
            report_period_label, report_run_date, publication_status, is_latest_published,
            title_block, grouping_meta, footer_summary, side_panel, validation_summary, reconciliation_summary,
            total_rows, matched_rows, unmatched_rows, duplicate_invoice_count, invalid_row_count,
            total_pending_amount, total_collected_amount, total_difference_amount,
            uploaded_by_uid, uploaded_by_email, uploaded_by_name, uploaded_at,
            raw_payload, created_at, updated_at
          ) VALUES (
            $1,$2,$3,$4,$5,$6,$7,$8,$9,FALSE,
            $10::jsonb,$11::jsonb,$12::jsonb,$13::jsonb,$14::jsonb,$15::jsonb,
            $16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28::jsonb,$27,$27
          )`,
          [
            params.reportVersionId,
            versionNumber,
            parsed.schemaVersion,
            parsed.formatId,
            params.sourceFileName,
            parsed.companyName,
            parsed.reportPeriodLabel,
            parsed.reportRunDate,
            parsed.publicationStatus,
            JSON.stringify(parsed.titleBlock),
            JSON.stringify(parsed.groupingMeta),
            JSON.stringify(parsed.footerSummary),
            JSON.stringify(parsed.sidePanel),
            JSON.stringify({ canPublish: parsed.canPublish, issueCount: parsed.issues.length }),
            JSON.stringify(parsed.reconciliationSummary),
            parsed.totalRows,
            parsed.matchedRows,
            parsed.unmatchedRows,
            parsed.duplicateInvoiceCount,
            parsed.invalidRowCount,
            parsed.totalPendingAmount,
            parsed.totalCollectedAmount,
            parsed.totalDifferenceAmount,
            params.actorUid,
            params.actorEmail,
            params.actorName,
            nowIso,
            JSON.stringify(params.rawPayload),
          ]
        );

        for (const inv of parsed.invoices) {
          await client.query(
            `INSERT INTO outstanding_invoices (
              id, report_version_id, row_index, month_group_label, month_group_date,
              dealer_id, customer_code, source_customer_name, matched_customer_account_id,
              region_code, assigned_sales_exec_uid, assigned_sales_exec_email, assigned_sales_exec_name,
              assigned_asm_name, assigned_asm_email, match_status, match_method,
              invoice_number, invoice_date, invoice_date_raw, delivery_date, delivery_date_raw,
              pending_amount, collection_date_given_by_sales_team, due_date, due_date_raw,
              days_from_delivery_date, credit_period_days, sales_person, remarks,
              collected_amount, difference_amount, computed_status, overdue_amount, raw_row, created_at, updated_at
            ) VALUES (
              $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,
              $18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35::jsonb,$36,$36
            )`,
            [
              inv.id,
              params.reportVersionId,
              inv.rowIndex,
              inv.monthGroupLabel,
              inv.monthGroupDate,
              inv.dealerId,
              inv.customerCode,
              inv.customerName,
              inv.matchedCustomerAccountId,
              inv.regionCode,
              inv.assignedSalesExecUid,
              inv.assignedSalesExecEmail,
              inv.assignedSalesExecName,
              inv.assignedAsmName,
              inv.assignedAsmEmail,
              inv.matchStatus,
              inv.matchMethod,
              inv.invoiceNumber,
              inv.invoiceDate,
              inv.invoiceDateRaw,
              inv.deliveryDate,
              inv.deliveryDateRaw,
              inv.pendingAmount,
              inv.collectionDateGivenBySalesTeam,
              inv.dueDate,
              inv.dueDateRaw,
              inv.daysFromDeliveryDate,
              inv.creditPeriodDays,
              inv.salesPerson,
              inv.remarks,
              inv.collectedAmount,
              inv.difference,
              inv.computedStatus,
              inv.overdueAmount,
              JSON.stringify(inv),
              nowIso,
            ]
          );
        }

        for (const iss of parsed.issues) {
          await client.query(
            `INSERT INTO outstanding_import_issues (
              id, report_version_id, row_index, issue_type, severity, invoice_number,
              source_customer_name, field_name, message, resolved, resolution_notes, raw_row, created_at
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13)`,
            [
              iss.id,
              params.reportVersionId,
              iss.rowIndex,
              iss.issueType,
              iss.severity,
              iss.invoiceNumber,
              iss.sourceCustomerName,
              iss.fieldName,
              iss.message,
              iss.resolved,
              iss.resolutionNotes || '',
              '{}',
              iss.createdAt,
            ]
          );
        }

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    } else {
      const state = await this.getLocalState();
      versionNumber = state.reports.reduce((max, r) => Math.max(max, r.versionNumber), 0) + 1;
      const summary: StoredReportFull = {
        id: params.reportVersionId,
        versionNumber,
        schemaVersion: parsed.schemaVersion,
        formatId: parsed.formatId,
        sourceFileName: params.sourceFileName,
        companyName: parsed.companyName,
        reportPeriodLabel: parsed.reportPeriodLabel,
        reportRunDate: parsed.reportRunDate,
        publicationStatus: parsed.publicationStatus,
        isLatestPublished: false,
        totalRows: parsed.totalRows,
        matchedRows: parsed.matchedRows,
        unmatchedRows: parsed.unmatchedRows,
        duplicateInvoiceCount: parsed.duplicateInvoiceCount,
        invalidRowCount: parsed.invalidRowCount,
        totalPendingAmount: parsed.totalPendingAmount,
        totalCollectedAmount: parsed.totalCollectedAmount,
        totalDifferenceAmount: parsed.totalDifferenceAmount,
        reconciliationSummary: parsed.reconciliationSummary,
        sidePanel: parsed.sidePanel,
        uploadedByEmail: params.actorEmail,
        uploadedByName: params.actorName,
        uploadedAt: nowIso,
        publishedAt: null,
        withdrawnAt: null,
        titleBlock: parsed.titleBlock,
        groupingMeta: parsed.groupingMeta,
        footerSummary: parsed.footerSummary,
        rawPayload: params.rawPayload,
      };
      state.reports.unshift(summary);
      state.invoicesByReport[params.reportVersionId] = parsed.invoices;
      state.issuesByReport[params.reportVersionId] = parsed.issues;
      await this.saveLocalState(state);
    }

    await this.appendAuditLog({
      actorType: 'internal',
      actorUserId: params.actorUid,
      actorEmail: params.actorEmail,
      actorRole: params.actorRole,
      action: parsed.publicationStatus === 'rejected' ? 'REPORT_REJECTED' : 'REPORT_UPLOADED',
      reportVersionId: params.reportVersionId,
      schemaVersion: parsed.schemaVersion,
      targetCustomerCode: '',
      ipAddress: params.ipAddress,
      summary: `Uploaded ${params.sourceFileName} (v${versionNumber}, status=${parsed.publicationStatus}, rows=${parsed.totalRows}, matched=${parsed.matchedRows}, unmatched=${parsed.unmatchedRows}, duplicates=${parsed.duplicateInvoiceCount})`,
      details: {
        versionNumber,
        totalRows: parsed.totalRows,
        matchedRows: parsed.matchedRows,
        unmatchedRows: parsed.unmatchedRows,
        duplicateInvoiceCount: parsed.duplicateInvoiceCount,
        totalPendingAmount: parsed.totalPendingAmount,
      },
    });

    const created = await this.getReportSummaryById(params.reportVersionId);
    if (!created) throw new Error('Unable to load newly created report version.');
    return created;
  }

  private mapPgReportRow(r: Record<string, unknown>): OutstandingReportVersionSummary {
    return {
      id: String(r.id),
      versionNumber: Number(r.version_number || 1),
      schemaVersion: String(r.schema_version || ''),
      formatId: String(r.format_id || ''),
      sourceFileName: String(r.source_file_name || ''),
      companyName: String(r.company_name || ''),
      reportPeriodLabel: String(r.report_period_label || ''),
      reportRunDate: toNullableIsoDate(r.report_run_date),
      publicationStatus: String(r.publication_status || 'draft_validated') as OutstandingReportVersionSummary['publicationStatus'],
      isLatestPublished: Boolean(r.is_latest_published),
      totalRows: Number(r.total_rows || 0),
      matchedRows: Number(r.matched_rows || 0),
      unmatchedRows: Number(r.unmatched_rows || 0),
      duplicateInvoiceCount: Number(r.duplicate_invoice_count || 0),
      invalidRowCount: Number(r.invalid_row_count || 0),
      totalPendingAmount: roundCurrency2(Number(r.total_pending_amount || 0)),
      totalCollectedAmount: roundCurrency2(Number(r.total_collected_amount || 0)),
      totalDifferenceAmount: roundCurrency2(Number(r.total_difference_amount || 0)),
      reconciliationSummary: (r.reconciliation_summary || {}) as OutstandingReconciliationSummary,
      sidePanel: (r.side_panel || {}) as OutstandingSidePanelData,
      uploadedByEmail: String(r.uploaded_by_email || ''),
      uploadedByName: String(r.uploaded_by_name || ''),
      uploadedAt: toIsoString(r.uploaded_at),
      publishedByEmail: String(r.published_by_email || ''),
      publishedByName: String(r.published_by_name || ''),
      publishedAt: r.published_at ? toIsoString(r.published_at) : null,
      withdrawnByEmail: String(r.withdrawn_by_email || ''),
      withdrawnAt: r.withdrawn_at ? toIsoString(r.withdrawn_at) : null,
      withdrawReason: String(r.withdraw_reason || ''),
    };
  }

  private mapPgInvoiceRow(r: Record<string, unknown>): OutstandingInvoiceRecord {
    return {
      id: String(r.id),
      reportVersionId: String(r.report_version_id),
      rowIndex: Number(r.row_index || 0),
      monthGroupLabel: String(r.month_group_label || ''),
      monthGroupDate: toNullableIsoDate(r.month_group_date),
      dealerId: String(r.dealer_id || ''),
      customerCode: String(r.customer_code || ''),
      customerName: String(r.source_customer_name || ''),
      matchedCustomerAccountId: String(r.matched_customer_account_id || ''),
      regionCode: String(r.region_code || ''),
      assignedSalesExecUid: String(r.assigned_sales_exec_uid || ''),
      assignedSalesExecEmail: String(r.assigned_sales_exec_email || ''),
      assignedSalesExecName: String(r.assigned_sales_exec_name || ''),
      assignedAsmName: String(r.assigned_asm_name || ''),
      assignedAsmEmail: String(r.assigned_asm_email || ''),
      matchStatus: String(r.match_status || 'unmatched') as OutstandingInvoiceRecord['matchStatus'],
      matchMethod: String(r.match_method || 'unmatched') as OutstandingInvoiceRecord['matchMethod'],
      invoiceNumber: String(r.invoice_number || ''),
      invoiceDate: toNullableIsoDate(r.invoice_date),
      invoiceDateRaw: String(r.invoice_date_raw || ''),
      deliveryDate: toNullableIsoDate(r.delivery_date),
      deliveryDateRaw: String(r.delivery_date_raw || ''),
      pendingAmount: roundCurrency2(Number(r.pending_amount || 0)),
      collectionDateGivenBySalesTeam: String(r.collection_date_given_by_sales_team || ''),
      dueDate: toNullableIsoDate(r.due_date),
      dueDateRaw: String(r.due_date_raw || ''),
      daysFromDeliveryDate:
        r.days_from_delivery_date === null || r.days_from_delivery_date === undefined
          ? null
          : Number(r.days_from_delivery_date),
      creditPeriodDays:
        r.credit_period_days === null || r.credit_period_days === undefined
          ? null
          : Number(r.credit_period_days),
      salesPerson: String(r.sales_person || ''),
      remarks: String(r.remarks || ''),
      collectedAmount:
        r.collected_amount === null || r.collected_amount === undefined
          ? null
          : roundCurrency2(Number(r.collected_amount)),
      difference: roundCurrency2(Number(r.difference_amount || 0)),
      computedStatus: String(r.computed_status || 'Current') as OutstandingInvoiceRecord['computedStatus'],
      overdueAmount: roundCurrency2(Number(r.overdue_amount || 0)),
    };
  }

  async listReportVersions(): Promise<OutstandingReportVersionSummary[]> {
    await this.ensureSeeded();
    const pool = await this.awsDb.getPgPool();
    if (pool) {
      const res = await pool.query<Record<string, unknown>>(
        `SELECT id, version_number, schema_version, format_id, source_file_name, company_name,
                report_period_label, report_run_date, publication_status, is_latest_published,
                total_rows, matched_rows, unmatched_rows, duplicate_invoice_count, invalid_row_count,
                total_pending_amount, total_collected_amount, total_difference_amount,
                reconciliation_summary, side_panel, uploaded_by_email, uploaded_by_name, uploaded_at,
                published_by_email, published_by_name, published_at, withdrawn_by_email, withdrawn_at, withdraw_reason
         FROM outstanding_report_versions
         ORDER BY version_number DESC`
      );
      return res.rows.map((r) => this.mapPgReportRow(r));
    }

    const state = await this.getLocalState();
    return [...state.reports]
      .sort((a, b) => b.versionNumber - a.versionNumber)
      .map(({ titleBlock: _tb, groupingMeta: _gm, footerSummary: _fs, rawPayload: _rp, ...summary }) => summary);
  }

  async getReportSummaryById(reportVersionId: string): Promise<OutstandingReportVersionSummary | null> {
    const all = await this.listReportVersions();
    return all.find((r) => r.id === reportVersionId) || null;
  }

  async getLatestPublishedReport(): Promise<OutstandingReportVersionSummary | null> {
    await this.ensureSeeded();
    const pool = await this.awsDb.getPgPool();
    if (pool) {
      const res = await pool.query<Record<string, unknown>>(
        `SELECT id, version_number, schema_version, format_id, source_file_name, company_name,
                report_period_label, report_run_date, publication_status, is_latest_published,
                total_rows, matched_rows, unmatched_rows, duplicate_invoice_count, invalid_row_count,
                total_pending_amount, total_collected_amount, total_difference_amount,
                reconciliation_summary, side_panel, uploaded_by_email, uploaded_by_name, uploaded_at,
                published_by_email, published_by_name, published_at, withdrawn_by_email, withdrawn_at, withdraw_reason
         FROM outstanding_report_versions
         WHERE is_latest_published = TRUE AND publication_status = 'published'
         LIMIT 1`
      );
      return res.rows[0] ? this.mapPgReportRow(res.rows[0]) : null;
    }

    const state = await this.getLocalState();
    const found = state.reports.find((r) => r.isLatestPublished && r.publicationStatus === 'published');
    if (!found) return null;
    const { titleBlock: _tb, groupingMeta: _gm, footerSummary: _fs, rawPayload: _rp, ...summary } = found;
    return summary;
  }

  async getReportInvoices(reportVersionId: string): Promise<OutstandingInvoiceRecord[]> {
    await this.ensureSeeded();
    const pool = await this.awsDb.getPgPool();
    if (pool) {
      const res = await pool.query<Record<string, unknown>>(
        `SELECT * FROM outstanding_invoices WHERE report_version_id = $1 ORDER BY row_index ASC`,
        [reportVersionId]
      );
      return res.rows.map((r) => this.mapPgInvoiceRow(r));
    }

    const state = await this.getLocalState();
    return [...(state.invoicesByReport[reportVersionId] || [])];
  }

  async getReportIssues(reportVersionId: string): Promise<OutstandingImportIssueRecord[]> {
    await this.ensureSeeded();
    const pool = await this.awsDb.getPgPool();
    if (pool) {
      const res = await pool.query<{
        id: string;
        report_version_id: string;
        row_index: number;
        issue_type: OutstandingImportIssueRecord['issueType'];
        severity: 'error' | 'warning';
        invoice_number: string;
        source_customer_name: string;
        field_name: string;
        message: string;
        resolved: boolean;
        resolution_notes: string;
        created_at: Date | string;
      }>(
        `SELECT id, report_version_id, row_index, issue_type, severity, invoice_number,
                source_customer_name, field_name, message, resolved, resolution_notes, created_at
         FROM outstanding_import_issues
         WHERE report_version_id = $1
         ORDER BY severity ASC, row_index ASC`,
        [reportVersionId]
      );
      return res.rows.map((r) => ({
        id: r.id,
        reportVersionId: r.report_version_id,
        rowIndex: r.row_index,
        issueType: r.issue_type,
        severity: r.severity,
        invoiceNumber: r.invoice_number,
        sourceCustomerName: r.source_customer_name,
        fieldName: r.field_name,
        message: r.message,
        resolved: r.resolved,
        resolutionNotes: r.resolution_notes,
        createdAt: toIsoString(r.created_at),
      }));
    }

    const state = await this.getLocalState();
    return [...(state.issuesByReport[reportVersionId] || [])];
  }

  async publishReportVersion(params: {
    reportVersionId: string;
    actorUid: string;
    actorEmail: string;
    actorName: string;
    actorRole: string;
    ipAddress: string;
  }): Promise<{ ok: true; report: OutstandingReportVersionSummary } | { ok: false; status: number; error: string }> {
    await this.ensureSeeded();
    const nowIso = new Date().toISOString();
    const pool = await this.awsDb.getPgPool();

    if (pool) {
      const client: PoolClient = await pool.connect();
      try {
        await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
        const res = await client.query<Record<string, unknown>>(
          'SELECT * FROM outstanding_report_versions WHERE id = $1 FOR UPDATE',
          [params.reportVersionId]
        );
        const row = res.rows[0];
        if (!row) {
          await client.query('ROLLBACK');
          return { ok: false, status: 404, error: 'Report version not found.' };
        }
        const summary = this.mapPgReportRow(row);
        if (summary.publicationStatus === 'rejected') {
          await client.query('ROLLBACK');
          return { ok: false, status: 400, error: 'Rejected reports with invalid rows, duplicates, or reconciliation mismatches cannot be published.' };
        }
        if (summary.unmatchedRows > 0) {
          await client.query('ROLLBACK');
          return { ok: false, status: 400, error: `${summary.unmatchedRows} customer mapping(s) are still unresolved. Map all customers before publishing.` };
        }
        if (summary.duplicateInvoiceCount > 0 || summary.invalidRowCount > 0 || summary.totalRows === 0) {
          await client.query('ROLLBACK');
          return { ok: false, status: 400, error: 'Report contains unresolved validation errors or duplicate invoices and cannot be published.' };
        }

        await client.query(
          `UPDATE outstanding_report_versions
           SET is_latest_published = FALSE,
               publication_status = CASE WHEN publication_status = 'published' THEN 'superseded' ELSE publication_status END,
               updated_at = NOW()
           WHERE is_latest_published = TRUE AND id <> $1`,
          [params.reportVersionId]
        );

        await client.query(
          `UPDATE outstanding_report_versions
           SET publication_status = 'published',
               is_latest_published = TRUE,
               published_by_uid = $1,
               published_by_email = $2,
               published_by_name = $3,
               published_at = $4,
               updated_at = NOW()
           WHERE id = $5`,
          [params.actorUid, params.actorEmail, params.actorName, nowIso, params.reportVersionId]
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    } else {
      const state = await this.getLocalState();
      const target = state.reports.find((r) => r.id === params.reportVersionId);
      if (!target) {
        return { ok: false, status: 404, error: 'Report version not found.' };
      }
      if (target.publicationStatus === 'rejected') {
        return { ok: false, status: 400, error: 'Rejected reports with invalid rows, duplicates, or reconciliation mismatches cannot be published.' };
      }
      if (target.unmatchedRows > 0) {
        return { ok: false, status: 400, error: `${target.unmatchedRows} customer mapping(s) are still unresolved. Map all customers before publishing.` };
      }
      if (target.duplicateInvoiceCount > 0 || target.invalidRowCount > 0 || target.totalRows === 0) {
        return { ok: false, status: 400, error: 'Report contains unresolved validation errors or duplicate invoices and cannot be published.' };
      }
      for (const r of state.reports) {
        if (r.isLatestPublished && r.id !== target.id) {
          r.isLatestPublished = false;
          if (r.publicationStatus === 'published') r.publicationStatus = 'superseded';
        }
      }
      target.publicationStatus = 'published';
      target.isLatestPublished = true;
      target.publishedByEmail = params.actorEmail;
      target.publishedByName = params.actorName;
      target.publishedAt = nowIso;
      await this.saveLocalState(state);
    }

    const updated = await this.getReportSummaryById(params.reportVersionId);
    if (!updated) {
      return { ok: false, status: 500, error: 'Unable to load published report.' };
    }

    await this.appendAuditLog({
      actorType: 'internal',
      actorUserId: params.actorUid,
      actorEmail: params.actorEmail,
      actorRole: params.actorRole,
      action: 'REPORT_PUBLISHED',
      reportVersionId: updated.id,
      schemaVersion: updated.schemaVersion,
      targetCustomerCode: '',
      ipAddress: params.ipAddress,
      summary: `Published Outstanding Report v${updated.versionNumber} (${updated.sourceFileName}, Total Pending LKR ${updated.totalPendingAmount.toFixed(2)})`,
      details: {
        versionNumber: updated.versionNumber,
        matchedRows: updated.matchedRows,
        totalPendingAmount: updated.totalPendingAmount,
      },
    });

    return { ok: true, report: updated };
  }

  async withdrawReportVersion(params: {
    reportVersionId: string;
    reason: string;
    actorUid: string;
    actorEmail: string;
    actorRole: string;
    ipAddress: string;
  }): Promise<{ ok: true; report: OutstandingReportVersionSummary } | { ok: false; status: number; error: string }> {
    await this.ensureSeeded();
    const nowIso = new Date().toISOString();
    const pool = await this.awsDb.getPgPool();

    if (pool) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
        const res = await client.query<Record<string, unknown>>(
          'SELECT * FROM outstanding_report_versions WHERE id = $1 FOR UPDATE',
          [params.reportVersionId]
        );
        const row = res.rows[0];
        if (!row) {
          await client.query('ROLLBACK');
          return { ok: false, status: 404, error: 'Report version not found.' };
        }
        const wasLatest = Boolean(row.is_latest_published);

        await client.query(
          `UPDATE outstanding_report_versions
           SET publication_status = 'withdrawn',
               is_latest_published = FALSE,
               withdrawn_by_email = $1,
               withdrawn_at = $2,
               withdraw_reason = $3,
               updated_at = NOW()
           WHERE id = $4`,
          [params.actorEmail, nowIso, params.reason.trim(), params.reportVersionId]
        );

        // If the withdrawn report was the active published report, restore previous published/superseded version if any
        if (wasLatest) {
          await client.query(
            `UPDATE outstanding_report_versions
             SET publication_status = 'published',
                 is_latest_published = TRUE,
                 updated_at = NOW()
             WHERE id = (
               SELECT id FROM outstanding_report_versions
               WHERE id <> $1 AND publication_status IN ('superseded', 'published')
               ORDER BY version_number DESC
               LIMIT 1
             )`,
            [params.reportVersionId]
          );
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    } else {
      const state = await this.getLocalState();
      const target = state.reports.find((r) => r.id === params.reportVersionId);
      if (!target) {
        return { ok: false, status: 404, error: 'Report version not found.' };
      }
      const wasLatest = target.isLatestPublished;
      target.publicationStatus = 'withdrawn';
      target.isLatestPublished = false;
      target.withdrawnByEmail = params.actorEmail;
      target.withdrawnAt = nowIso;
      target.withdrawReason = params.reason.trim();
      if (wasLatest) {
        const fallback = state.reports
          .filter((r) => r.id !== target.id && (r.publicationStatus === 'superseded' || r.publicationStatus === 'published'))
          .sort((a, b) => b.versionNumber - a.versionNumber)[0];
        if (fallback) {
          fallback.publicationStatus = 'published';
          fallback.isLatestPublished = true;
        }
      }
      await this.saveLocalState(state);
    }

    const updated = await this.getReportSummaryById(params.reportVersionId);
    if (!updated) return { ok: false, status: 404, error: 'Report version not found.' };

    await this.appendAuditLog({
      actorType: 'internal',
      actorUserId: params.actorUid,
      actorEmail: params.actorEmail,
      actorRole: params.actorRole,
      action: 'REPORT_WITHDRAWN',
      reportVersionId: updated.id,
      schemaVersion: updated.schemaVersion,
      targetCustomerCode: '',
      ipAddress: params.ipAddress,
      summary: `Withdrew Outstanding Report v${updated.versionNumber}: ${params.reason || 'Administrative withdrawal'}`,
      details: { reason: params.reason },
    });

    return { ok: true, report: updated };
  }

  async listCustomerPublishedInvoices(params: {
    customerCode: string;
    requestedVersionId?: string;
  }): Promise<{
    targetReport: OutstandingReportVersionSummary | null;
    historicalVersions: Array<{
      id: string;
      versionNumber: number;
      reportPeriodLabel: string;
      reportRunDate: string | null;
      publishedAt: string | null;
      isLatestPublished: boolean;
    }>;
    invoices: OutstandingInvoiceRecord[];
  }> {
    await this.ensureSeeded();
    const normCode = normalizeCustomerCodeKey(params.customerCode);
    const pool = await this.awsDb.getPgPool();

    if (pool) {
      const versRes = await pool.query<Record<string, unknown>>(
        `SELECT id, version_number, schema_version, format_id, source_file_name, company_name,
                report_period_label, report_run_date, publication_status, is_latest_published,
                total_rows, matched_rows, unmatched_rows, duplicate_invoice_count, invalid_row_count,
                total_pending_amount, total_collected_amount, total_difference_amount,
                reconciliation_summary, side_panel, uploaded_by_email, uploaded_by_name, uploaded_at,
                published_by_email, published_by_name, published_at, withdrawn_by_email, withdrawn_at, withdraw_reason
         FROM outstanding_report_versions
         WHERE publication_status IN ('published', 'superseded')
         ORDER BY is_latest_published DESC, version_number DESC`
      );
      const versions = versRes.rows.map((r) => this.mapPgReportRow(r));
      const historicalVersions = versions.map((v) => ({
        id: v.id,
        versionNumber: v.versionNumber,
        reportPeriodLabel: v.reportPeriodLabel,
        reportRunDate: v.reportRunDate,
        publishedAt: v.publishedAt || null,
        isLatestPublished: v.isLatestPublished,
      }));
      const targetReport = params.requestedVersionId
        ? versions.find((v) => v.id === params.requestedVersionId) || null
        : versions.find((v) => v.isLatestPublished) || versions[0] || null;
      if (!targetReport) {
        return { targetReport: null, historicalVersions, invoices: [] };
      }

      // Strict database-level isolation by authenticated customerCode / dealerId
      const invRes = await pool.query<Record<string, unknown>>(
        `SELECT * FROM outstanding_invoices
         WHERE report_version_id = $1
           AND match_status = 'matched'
           AND (UPPER(REPLACE(customer_code, ' ', '')) = $2 OR UPPER(REPLACE(dealer_id, ' ', '')) = $2)
         ORDER BY COALESCE(due_date, invoice_date, created_at::date) ASC, row_index ASC`,
        [targetReport.id, normCode]
      );
      return {
        targetReport,
        historicalVersions,
        invoices: invRes.rows.map((r) => this.mapPgInvoiceRow(r)),
      };
    }

    const state = await this.getLocalState();
    const publishedVersions = state.reports
      .filter((r) => r.publicationStatus === 'published' || r.publicationStatus === 'superseded')
      .sort((a, b) => Number(b.isLatestPublished) - Number(a.isLatestPublished) || b.versionNumber - a.versionNumber);

    const historicalVersions = publishedVersions.map((v) => ({
      id: v.id,
      versionNumber: v.versionNumber,
      reportPeriodLabel: v.reportPeriodLabel,
      reportRunDate: v.reportRunDate,
      publishedAt: v.publishedAt || null,
      isLatestPublished: v.isLatestPublished,
    }));

    const target = params.requestedVersionId
      ? publishedVersions.find((v) => v.id === params.requestedVersionId) || null
      : publishedVersions.find((v) => v.isLatestPublished) || publishedVersions[0] || null;

    if (!target) {
      return { targetReport: null, historicalVersions, invoices: [] };
    }

    const { titleBlock: _tb, groupingMeta: _gm, footerSummary: _fs, rawPayload: _rp, ...targetSummary } = target;
    const invoices = (state.invoicesByReport[target.id] || []).filter(
      (inv) =>
        inv.matchStatus === 'matched' &&
        (normalizeCustomerCodeKey(inv.customerCode) === normCode ||
          normalizeCustomerCodeKey(inv.dealerId) === normCode)
    );
    return { targetReport: targetSummary, historicalVersions, invoices };
  }
}
