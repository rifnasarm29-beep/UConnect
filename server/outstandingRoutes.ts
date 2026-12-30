import crypto from 'node:crypto';
import type { Express, Request, Response } from 'express';
import type {
  CustomerOutstandingKpis,
  OutstandingImportIssueRecord,
  OutstandingInvoiceRecord,
  OutstandingSchemaStatus,
  RegionCode,
  UserRole,
} from '../src/types.ts';
import type { AwsDatabaseService } from './awsDb.ts';
import {
  normalizeCustomerCodeKey,
  roundCurrency2,
  validateAndParseOutstandingJson,
  type CustomerDirectoryLookupEntry,
} from './outstandingEngine.ts';
import { OutstandingStore } from './outstandingStore.ts';

export interface OutstandingAuthCustomer {
  customerAccountId: string;
  customerCode: string;
  customerName: string;
  companyName: string;
}

export interface OutstandingInternalUser {
  uid: string;
  email: string;
  displayName: string;
  role: UserRole;
  isSuperAdmin: boolean;
  primaryRegion: RegionCode | '';
  authorizedRegions: RegionCode[];
  canAccessSalesOrder: boolean;
  canManageOutstanding?: boolean;
}

export interface OutstandingRoutesDeps {
  baseDir: string;
  awsDb: AwsDatabaseService;
  requireCustomerAuth: (req: Request) =>
    | { ok: true; customer: OutstandingAuthCustomer; sid: string; sessionType: 'customer' | 'super_user_test' }
    | { ok: false; status: number; error: string };
  requireInternalAuth: (req: Request) => Promise<
    | { ok: true; user: OutstandingInternalUser }
    | { ok: false; status: number; error: string }
  >;
  canInternalUserSeeRecord: (
    user: OutstandingInternalUser,
    record: {
      region?: string;
      assignedSalesExecUid?: string;
      assignedSalesExecEmail?: string;
      assignedSalesExecName?: string;
      assignedAsmName?: string;
      assignedAsmEmail?: string;
    }
  ) => boolean;
  getSyncedAndMasterCustomerDirectory: () => Promise<CustomerDirectoryLookupEntry[]>;
  getClientIp: (req: Request) => string;
  pushSecurityLog: (entry: {
    eventType: string;
    actorType: 'customer' | 'internal' | 'anonymous';
    actorId: string;
    actorLabel: string;
    ip: string;
    summary: string;
  }) => void;
  notifyCustomersReportPublished: (customerCodes: string[], versionNumber: number, periodLabel: string) => void;
  savePortalStore: () => void;
}

function canViewOutstandingInternal(user: OutstandingInternalUser): boolean {
  if (user.isSuperAdmin) return true;
  if (user.canManageOutstanding === true) return true;
  return user.role === 'manager' || user.role === 'asm' || user.role === 'operator';
}

function canManageOutstandingReports(user: OutstandingInternalUser): boolean {
  if (user.isSuperAdmin) return true;
  if (typeof user.canManageOutstanding === 'boolean') {
    return user.canManageOutstanding && user.role !== 'viewer';
  }
  return user.role === 'manager';
}

function computeCustomerKpis(
  invoices: OutstandingInvoiceRecord[],
  report: { reportRunDate: string | null; reportPeriodLabel: string; publishedAt?: string | null } | null
): CustomerOutstandingKpis {
  let totalPending = 0;
  let totalCollected = 0;
  let totalDifference = 0;
  let totalOverdue = 0;
  let creditBalanceTotal = 0;
  let outstandingCount = 0;
  let overdueCount = 0;
  let paidCount = 0;

  for (const inv of invoices) {
    totalPending = roundCurrency2(totalPending + inv.pendingAmount);
    totalCollected = roundCurrency2(totalCollected + (inv.collectedAmount ?? 0));
    totalDifference = roundCurrency2(totalDifference + inv.difference);
    if (inv.computedStatus === 'Overdue') {
      overdueCount += 1;
      outstandingCount += 1;
      totalOverdue = roundCurrency2(totalOverdue + inv.overdueAmount);
    } else if (inv.computedStatus === 'Current') {
      outstandingCount += 1;
    } else if (inv.computedStatus === 'Credit Balance') {
      creditBalanceTotal = roundCurrency2(creditBalanceTotal + inv.difference);
    } else if (inv.computedStatus === 'Paid') {
      paidCount += 1;
    }
  }

  return {
    totalOutstandingBalance: totalDifference,
    totalPendingAmount: totalPending,
    totalCollectedAmount: totalCollected,
    totalOverdueAmount: totalOverdue,
    creditBalanceTotal,
    outstandingInvoiceCount: outstandingCount,
    overdueInvoiceCount: overdueCount,
    paidInvoiceCount: paidCount,
    latestReportDate: report?.reportRunDate || null,
    reportPeriodLabel: report?.reportPeriodLabel || '',
    publishedAt: report?.publishedAt || null,
  };
}

export function mountOutstandingRoutes(app: Express, deps: OutstandingRoutesDeps): void {
  const store = new OutstandingStore(deps.awsDb, deps.baseDir);

  // =========================================================================
  // CUSTOMER PORTAL: READ-ONLY OWN OUTSTANDING ENDPOINT
  // =========================================================================
  app.get('/api/portal/outstanding', async (req: Request, res: Response) => {
    const auth = deps.requireCustomerAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }

    const ip = deps.getClientIp(req);

    // Block cross-customer tampering via query/URL parameters at the API gate
    const queryCustCode = String(req.query.customerCode || req.query.dealerId || '').trim();
    const queryCustAccId = String(req.query.customerAccountId || '').trim();
    if (
      (queryCustCode &&
        normalizeCustomerCodeKey(queryCustCode) !== normalizeCustomerCodeKey(auth.customer.customerCode)) ||
      (queryCustAccId && queryCustAccId !== auth.customer.customerAccountId)
    ) {
      deps.pushSecurityLog({
        eventType: 'unauthorized_access_blocked',
        actorType: 'customer',
        actorId: auth.customer.customerAccountId,
        actorLabel: auth.customer.customerCode,
        ip,
        summary: `Blocked cross-customer outstanding access attempt targeting "${queryCustCode || queryCustAccId}"`,
      });
      deps.savePortalStore();
      res.status(403).json({ error: 'Access denied: customers can only view their own outstanding information.' });
      return;
    }

    try {
      const requestedVersionId = String(req.query.versionId || '').trim() || undefined;
      const { targetReport, historicalVersions, invoices: allCustomerInvoices } =
        await store.listCustomerPublishedInvoices({
          customerCode: auth.customer.customerCode,
          requestedVersionId,
        });

      const kpis = computeCustomerKpis(allCustomerInvoices, targetReport);

      // Server-side search, status filter, date filter, sort & pagination
      const q = String(req.query.q || '').trim().toLowerCase();
      const statusFilter = String(req.query.status || 'all').trim();
      const invFrom = String(req.query.invoiceDateFrom || '').trim();
      const invTo = String(req.query.invoiceDateTo || '').trim();
      const dueFrom = String(req.query.dueDateFrom || '').trim();
      const dueTo = String(req.query.dueDateTo || '').trim();
      const sortBy = String(req.query.sortBy || 'dueDate').trim();
      const sortDir = String(req.query.sortDir || 'asc').trim().toLowerCase() === 'desc' ? -1 : 1;
      const page = Math.max(1, Number(req.query.page || 1) || 1);
      const pageSize = Math.min(200, Math.max(5, Number(req.query.pageSize || 25) || 25));

      let filtered = allCustomerInvoices.filter((inv) => {
        if (q) {
          const hay = `${inv.invoiceNumber} ${inv.salesPerson} ${inv.remarks} ${inv.collectionDateGivenBySalesTeam} ${inv.monthGroupLabel}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        if (statusFilter && statusFilter !== 'all' && inv.computedStatus !== statusFilter) {
          return false;
        }
        if (invFrom && (!inv.invoiceDate || inv.invoiceDate < invFrom)) return false;
        if (invTo && (!inv.invoiceDate || inv.invoiceDate > invTo)) return false;
        if (dueFrom && (!inv.dueDate || inv.dueDate < dueFrom)) return false;
        if (dueTo && (!inv.dueDate || inv.dueDate > dueTo)) return false;
        return true;
      });

      filtered = [...filtered].sort((a, b) => {
        if (sortBy === 'invoiceDate') {
          return String(a.invoiceDate || '').localeCompare(String(b.invoiceDate || '')) * sortDir;
        }
        if (sortBy === 'pendingAmount') {
          return (a.pendingAmount - b.pendingAmount) * sortDir;
        }
        if (sortBy === 'difference') {
          return (a.difference - b.difference) * sortDir;
        }
        if (sortBy === 'invoiceNumber') {
          return a.invoiceNumber.localeCompare(b.invoiceNumber) * sortDir;
        }
        return String(a.dueDate || a.invoiceDate || '').localeCompare(String(b.dueDate || b.invoiceDate || '')) * sortDir;
      });

      const totalItems = filtered.length;
      const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
      const safePage = Math.min(page, totalPages);
      const paged = filtered.slice((safePage - 1) * pageSize, safePage * pageSize);

      if (targetReport) {
        void store.appendAuditLog({
          actorType: 'customer',
          actorUserId: auth.customer.customerAccountId,
          actorEmail: auth.customer.customerCode,
          actorRole: auth.sessionType === 'super_user_test' ? 'super_user_test' : 'customer',
          action: 'CUSTOMER_OUTSTANDING_VIEWED',
          reportVersionId: targetReport.id,
          schemaVersion: targetReport.schemaVersion,
          targetCustomerCode: auth.customer.customerCode,
          ipAddress: ip,
          summary: `Customer ${auth.customer.customerCode} viewed My Outstanding (v${targetReport.versionNumber}, invoices=${allCustomerInvoices.length})`,
          details: { invoiceCount: allCustomerInvoices.length, totalDifference: kpis.totalOutstandingBalance },
        });
      }

      res.json({
        hasPublishedReport: Boolean(targetReport),
        reportVersion: targetReport,
        historicalVersions,
        customer: {
          customerCode: auth.customer.customerCode,
          dealerId: auth.customer.customerCode,
          customerName: auth.customer.customerName,
          companyName: auth.customer.companyName,
        },
        kpis,
        invoices: paged,
        pagination: {
          page: safePage,
          pageSize,
          totalItems,
          totalPages,
        },
      });
    } catch (err) {
      console.error('Customer outstanding fetch error:', err);
      res.status(500).json({ error: 'Unable to load customer outstanding report.' });
    }
  });

  // =========================================================================
  // INTERNAL ADMIN / SALES / ASM: OUTSTANDING OVERVIEW & SCOPED EXPLORER
  // =========================================================================
  app.get('/api/portal/internal/outstanding/overview', async (req: Request, res: Response) => {
    const auth = await deps.requireInternalAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    if (!canViewOutstandingInternal(auth.user)) {
      res.status(403).json({ error: 'You are not authorized to access Customer Outstanding reports.' });
      return;
    }

    const canManage = canManageOutstandingReports(auth.user);
    const canViewAudit = auth.user.isSuperAdmin || auth.user.role === 'manager';

    try {
      const [allVersions, schemas, mappings, customerDirectory] = await Promise.all([
        store.listReportVersions(),
        canManage ? store.listSchemaVersions() : Promise.resolve([]),
        canManage ? store.listCustomerMappings() : Promise.resolve([]),
        deps.getSyncedAndMasterCustomerDirectory(),
      ]);

      const visibleVersions = canManage
        ? allVersions
        : allVersions.filter(
            (v) => v.publicationStatus === 'published' || v.publicationStatus === 'superseded'
          );

      const latestPublished =
        allVersions.find((v) => v.isLatestPublished && v.publicationStatus === 'published') || null;

      const requestedVersionId = String(req.query.versionId || '').trim();
      const activeInspectionVersion = requestedVersionId
        ? visibleVersions.find((v) => v.id === requestedVersionId) || latestPublished
        : latestPublished || (canManage ? visibleVersions[0] || null : null);

      let scopedInvoices: OutstandingInvoiceRecord[] = [];
      let issues: OutstandingImportIssueRecord[] = [];
      if (activeInspectionVersion) {
        const rawInvoices = await store.getReportInvoices(activeInspectionVersion.id);
        scopedInvoices = rawInvoices.filter((inv) => {
          if (canManage) return true;
          if (inv.matchStatus !== 'matched') return false;
          return deps.canInternalUserSeeRecord(auth.user, {
            region: inv.regionCode,
            assignedSalesExecUid: inv.assignedSalesExecUid,
            assignedSalesExecEmail: inv.assignedSalesExecEmail,
            assignedSalesExecName: inv.assignedSalesExecName,
            assignedAsmName: inv.assignedAsmName,
            assignedAsmEmail: inv.assignedAsmEmail,
          });
        });
        if (canManage) {
          issues = await store.getReportIssues(activeInspectionVersion.id);
        }
      }

      const scopedDirectory = customerDirectory.filter((c) => {
        if (canManage) return true;
        return deps.canInternalUserSeeRecord(auth.user, {
          region: c.regionCode,
          assignedSalesExecUid: c.assignedSalesExecUid,
          assignedSalesExecEmail: c.assignedSalesExecEmail,
          assignedSalesExecName: c.assignedSalesExecName,
          assignedAsmName: c.assignedAsmName,
          assignedAsmEmail: c.assignedAsmEmail,
        });
      });

      const auditLogs = canViewAudit ? await store.listAuditLogs(150) : [];

      void store.appendAuditLog({
        actorType: 'internal',
        actorUserId: auth.user.uid,
        actorEmail: auth.user.email,
        actorRole: auth.user.role,
        action: 'ADMIN_OUTSTANDING_VIEWED',
        reportVersionId: activeInspectionVersion?.id || '',
        schemaVersion: activeInspectionVersion?.schemaVersion || '',
        targetCustomerCode: '',
        ipAddress: deps.getClientIp(req),
        summary: `${auth.user.email} (${auth.user.role}) viewed Outstanding dashboard (${scopedInvoices.length} scoped invoice(s))`,
        details: { scopedCount: scopedInvoices.length },
      });

      res.json({
        caller: {
          role: auth.user.role,
          isSuperAdmin: auth.user.isSuperAdmin,
          canManageReports: canManage,
          canApproveSchemas: auth.user.isSuperAdmin,
          canViewAudit,
        },
        latestPublished,
        activeInspectionVersion,
        versions: visibleVersions,
        schemas,
        mappings,
        customerDirectory: scopedDirectory,
        scopedInvoices,
        issues,
        auditLogs,
      });
    } catch (err) {
      console.error('Internal outstanding overview error:', err);
      res.status(500).json({ error: 'Unable to load Outstanding Report Management overview.' });
    }
  });

  app.get('/api/portal/internal/outstanding/versions/:versionId', async (req: Request, res: Response) => {
    const auth = await deps.requireInternalAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    if (!canViewOutstandingInternal(auth.user)) {
      res.status(403).json({ error: 'Unauthorized to access Outstanding Reports.' });
      return;
    }

    const canManage = canManageOutstandingReports(auth.user);
    const report = await store.getReportSummaryById(String(req.params.versionId || ''));
    if (!report) {
      res.status(404).json({ error: 'Outstanding report version not found.' });
      return;
    }
    if (!canManage && report.publicationStatus !== 'published' && report.publicationStatus !== 'superseded') {
      res.status(403).json({ error: 'Only authorized Finance/Admin users may inspect unpublished report drafts.' });
      return;
    }

    const rawInvoices = await store.getReportInvoices(report.id);
    const scopedInvoices = rawInvoices.filter((inv) => {
      if (canManage) return true;
      if (inv.matchStatus !== 'matched') return false;
      return deps.canInternalUserSeeRecord(auth.user, {
        region: inv.regionCode,
        assignedSalesExecUid: inv.assignedSalesExecUid,
        assignedSalesExecEmail: inv.assignedSalesExecEmail,
        assignedSalesExecName: inv.assignedSalesExecName,
        assignedAsmName: inv.assignedAsmName,
        assignedAsmEmail: inv.assignedAsmEmail,
      });
    });

    const issues = canManage ? await store.getReportIssues(report.id) : [];
    res.json({ report, invoices: scopedInvoices, issues });
  });

  // =========================================================================
  // ADMIN ONLY: UPLOAD & VALIDATE JSON OUTSTANDING REPORT
  // =========================================================================
  app.post('/api/portal/internal/outstanding/upload', async (req: Request, res: Response) => {
    const auth = await deps.requireInternalAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    if (!canManageOutstandingReports(auth.user)) {
      deps.pushSecurityLog({
        eventType: 'unauthorized_access_blocked',
        actorType: 'internal',
        actorId: auth.user.uid,
        actorLabel: auth.user.email,
        ip: deps.getClientIp(req),
        summary: `Blocked unauthorized Outstanding report upload attempt by ${auth.user.email} (${auth.user.role})`,
      });
      deps.savePortalStore();
      res.status(403).json({ error: 'Only Super User or authorized Finance/Admin users can upload Outstanding Reports.' });
      return;
    }

    const fileName = String(req.body?.fileName || 'outstanding_report.json').trim().slice(0, 180) || 'outstanding_report.json';
    const requestedSchemaVersion = String(req.body?.schemaVersion || 'TOTAL_RECEIVABLE_V1').trim();
    let payload: unknown = req.body?.payload;
    if (typeof payload === 'string') {
      try {
        payload = JSON.parse(payload);
      } catch {
        res.status(400).json({ error: 'Invalid JSON syntax in uploaded file.' });
        return;
      }
    }

    try {
      const [schemaRegistry, customerDirectory, mappings] = await Promise.all([
        store.listSchemaVersions(),
        deps.getSyncedAndMasterCustomerDirectory(),
        store.listCustomerMappings(),
      ]);

      const reportVersionId = `ORV-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto
        .randomBytes(3)
        .toString('hex')
        .toUpperCase()}`;

      const validated = validateAndParseOutstandingJson({
        reportVersionId,
        rawPayload: payload,
        requestedSchemaVersion,
        schemaRegistry,
        customerDirectory,
        mappings,
      });

      if (!validated.ok) {
        await store.appendAuditLog({
          actorType: 'internal',
          actorUserId: auth.user.uid,
          actorEmail: auth.user.email,
          actorRole: auth.user.role,
          action: 'REPORT_REJECTED',
          reportVersionId: '',
          schemaVersion: requestedSchemaVersion,
          targetCustomerCode: '',
          ipAddress: deps.getClientIp(req),
          summary: `Rejected invalid JSON upload "${fileName}": ${validated.error}`,
          details: { fileName, error: validated.error },
        });
        res.status(400).json({ error: validated.error });
        return;
      }

      const createdSummary = await store.createReportDraftVersion({
        reportVersionId,
        sourceFileName: fileName,
        rawPayload: (typeof payload === 'object' && !Array.isArray(payload) ? payload : { rows: payload }) as Record<string, unknown>,
        parsed: validated.parsed,
        actorUid: auth.user.uid,
        actorEmail: auth.user.email,
        actorName: auth.user.displayName,
        actorRole: auth.user.role,
        ipAddress: deps.getClientIp(req),
      });

      res.json({
        ok: true,
        report: createdSummary,
        invoices: validated.parsed.invoices,
        issues: validated.parsed.issues,
        canPublish: validated.parsed.canPublish,
      });
    } catch (err) {
      console.error('Outstanding report upload error:', err);
      res.status(500).json({ error: err instanceof Error ? err.message : 'Unable to process Outstanding Report JSON.' });
    }
  });

  // =========================================================================
  // ADMIN ONLY: RESOLVE UNMATCHED CUSTOMER MAPPING
  // =========================================================================
  app.post('/api/portal/internal/outstanding/mappings', async (req: Request, res: Response) => {
    const auth = await deps.requireInternalAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    if (!canManageOutstandingReports(auth.user)) {
      res.status(403).json({ error: 'Only Super User or authorized Admin users can manage customer mappings.' });
      return;
    }

    const sourceCustomerName = String(req.body?.sourceCustomerName || '').trim();
    const targetCustomerCode = String(req.body?.customerCode || req.body?.dealerId || '').trim();
    const notes = String(req.body?.notes || '').trim().slice(0, 300);

    if (!sourceCustomerName || !targetCustomerCode) {
      res.status(400).json({ error: 'Both sourceCustomerName and target Dealer ID / customerCode are required.' });
      return;
    }

    try {
      const directory = await deps.getSyncedAndMasterCustomerDirectory();
      const targetKey = normalizeCustomerCodeKey(targetCustomerCode);
      const target = directory.find(
        (c) => normalizeCustomerCodeKey(c.dealerId) === targetKey || normalizeCustomerCodeKey(c.customerCode) === targetKey
      );
      if (!target) {
        res.status(404).json({ error: `Customer Master record "${targetCustomerCode}" not found.` });
        return;
      }

      const result = await store.upsertCustomerMappingAndRevalidateDrafts({
        sourceCustomerName,
        targetCustomer: target,
        notes,
        actorUid: auth.user.uid,
        actorEmail: auth.user.email,
        actorRole: auth.user.role,
        ipAddress: deps.getClientIp(req),
        customerDirectory: directory,
      });

      res.json({ ok: true, ...result });
    } catch (err) {
      console.error('Outstanding customer mapping error:', err);
      res.status(500).json({ error: err instanceof Error ? err.message : 'Unable to save customer mapping.' });
    }
  });

  // =========================================================================
  // ADMIN ONLY: PUBLISH / WITHDRAW REPORT VERSION
  // =========================================================================
  app.post('/api/portal/internal/outstanding/versions/:versionId/publish', async (req: Request, res: Response) => {
    const auth = await deps.requireInternalAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    if (!canManageOutstandingReports(auth.user)) {
      res.status(403).json({ error: 'Only Super User or authorized Admin users can publish Outstanding Reports.' });
      return;
    }

    try {
      const result = await store.publishReportVersion({
        reportVersionId: String(req.params.versionId || ''),
        actorUid: auth.user.uid,
        actorEmail: auth.user.email,
        actorName: auth.user.displayName,
        actorRole: auth.user.role,
        ipAddress: deps.getClientIp(req),
      });
      if (result.ok === false) {
        res.status(result.status).json({ error: result.error });
        return;
      }
      const invoices = await store.getReportInvoices(result.report.id);
      const uniqueCustCodes = [...new Set(invoices.map((i) => i.customerCode).filter(Boolean))];
      deps.notifyCustomersReportPublished(
        uniqueCustCodes,
        result.report.versionNumber,
        result.report.reportPeriodLabel
      );
      res.json({ ok: true, report: result.report });
    } catch (err) {
      console.error('Outstanding publish error:', err);
      res.status(500).json({ error: 'Unable to publish Outstanding Report.' });
    }
  });

  app.post('/api/portal/internal/outstanding/versions/:versionId/withdraw', async (req: Request, res: Response) => {
    const auth = await deps.requireInternalAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    if (!canManageOutstandingReports(auth.user)) {
      res.status(403).json({ error: 'Only Super User or authorized Admin users can withdraw Outstanding Reports.' });
      return;
    }

    const reason = String(req.body?.reason || '').trim().slice(0, 300);
    if (reason.length < 3) {
      res.status(400).json({ error: 'Please provide a brief withdrawal reason (minimum 3 characters).' });
      return;
    }

    try {
      const result = await store.withdrawReportVersion({
        reportVersionId: String(req.params.versionId || ''),
        reason,
        actorUid: auth.user.uid,
        actorEmail: auth.user.email,
        actorRole: auth.user.role,
        ipAddress: deps.getClientIp(req),
      });
      if (result.ok === false) {
        res.status(result.status).json({ error: result.error });
        return;
      }
      res.json({ ok: true, report: result.report });
    } catch (err) {
      console.error('Outstanding withdraw error:', err);
      res.status(500).json({ error: 'Unable to withdraw Outstanding Report.' });
    }
  });

  // =========================================================================
  // SCHEMA VERSION CONTROL (CONTROLLED UPDATES — NEVER SILENT OVERWRITE)
  // =========================================================================
  app.post('/api/portal/internal/outstanding/schemas', async (req: Request, res: Response) => {
    const auth = await deps.requireInternalAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    if (!auth.user.isSuperAdmin && !canManageOutstandingReports(auth.user)) {
      res.status(403).json({ error: 'Only Super User or Finance/Admin users can register schema versions.' });
      return;
    }

    const schemaVersion = String(req.body?.schemaVersion || '').trim();
    const formatId = String(req.body?.formatId || 'TOTAL_RECEIVABLE_V1').trim();
    const formatName = String(req.body?.formatName || '').trim();
    const schemaDefinition = req.body?.schemaDefinition;

    if (!schemaVersion || !formatName || !schemaDefinition || typeof schemaDefinition !== 'object') {
      res.status(400).json({ error: 'schemaVersion, formatName, and schemaDefinition JSON object are required.' });
      return;
    }

    try {
      const created = await store.createSchemaVersion({
        schemaVersion,
        formatId,
        formatName,
        sourceTemplate: String(req.body?.sourceTemplate || 'Receivable_Format.xlsx').trim(),
        sheetName: String(req.body?.sheetName || 'Total Receivable').trim(),
        schemaDefinition: schemaDefinition as Record<string, unknown>,
        compatibilityNotes: Array.isArray(req.body?.compatibilityNotes) ? req.body.compatibilityNotes : [],
        actorEmail: auth.user.email,
        actorUid: auth.user.uid,
        actorRole: auth.user.role,
        ipAddress: deps.getClientIp(req),
      });
      res.json({ ok: true, schema: created });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to create schema version.' });
    }
  });

  app.patch('/api/portal/internal/outstanding/schemas/:schemaVersion', async (req: Request, res: Response) => {
    const auth = await deps.requireInternalAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    if (!auth.user.isSuperAdmin) {
      res.status(403).json({ error: 'Only the Super User may approve, deprecate, or set the default JSON schema version.' });
      return;
    }

    const nextStatus = String(req.body?.status || '').trim() as OutstandingSchemaStatus;
    if (!['pending_verification', 'approved', 'deprecated'].includes(nextStatus)) {
      res.status(400).json({ error: 'Invalid schema status.' });
      return;
    }

    try {
      const updated = await store.updateSchemaStatus({
        schemaVersion: String(req.params.schemaVersion || ''),
        status: nextStatus,
        setDefault: typeof req.body?.setDefault === 'boolean' ? req.body.setDefault : undefined,
        actorEmail: auth.user.email,
        actorUid: auth.user.uid,
        actorRole: auth.user.role,
        ipAddress: deps.getClientIp(req),
      });
      if (!updated) {
        res.status(404).json({ error: 'Schema version not found.' });
        return;
      }
      res.json({ ok: true, schema: updated });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Unable to update schema version.' });
    }
  });

  app.get('/api/portal/internal/outstanding/audit', async (req: Request, res: Response) => {
    const auth = await deps.requireInternalAuth(req);
    if (!auth.ok) {
      res.status(auth.status).json({ error: auth.error });
      return;
    }
    if (!auth.user.isSuperAdmin && auth.user.role !== 'manager') {
      res.status(403).json({ error: 'Only Super User or Admin may inspect Outstanding audit history.' });
      return;
    }
    const logs = await store.listAuditLogs(250);
    res.json({ logs });
  });
}
