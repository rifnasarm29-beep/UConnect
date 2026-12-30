import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  OutstandingCompatibilityNote,
  OutstandingCustomerMappingRecord,
  OutstandingImportIssueRecord,
  OutstandingInvoiceRecord,
  OutstandingInvoiceStatus,
  OutstandingMatchMethod,
  OutstandingMatchStatus,
  OutstandingReconciliationSummary,
  OutstandingReportVersionSummary,
  OutstandingSchemaVersionRecord,
  OutstandingSidePanelData,
} from '../src/types.ts';

export interface CustomerDirectoryLookupEntry {
  customerCode: string;
  dealerId: string;
  customerName: string;
  businessName: string;
  matchedCustomerAccountId: string;
  regionCode: string;
  assignedSalesExecUid: string;
  assignedSalesExecEmail: string;
  assignedSalesExecName: string;
  assignedAsmName: string;
  assignedAsmEmail: string;
}

export const TOTAL_RECEIVABLE_V1_COMPATIBILITY_NOTES: OutstandingCompatibilityNote[] = [
  {
    code: 'MISSING_DEALER_ID_COLUMN',
    severity: 'warning',
    summary:
      'Template dataTable.columns defines customerName (Col B) without dealerId or customerCode, whereas Customer Master uses unique Dealer ID (dealer_id) as primary key.',
    proposedCorrection:
      'Keep TOTAL_RECEIVABLE_V1 backward compatible using Verified Admin Customer Mappings + exact unique name match (no fuzzy matching), and add optional dealerId/customerCode in proposed TOTAL_RECEIVABLE_V1.1.',
  },
  {
    code: 'MISSING_CUSTOMER_CREDIT_TERMS',
    severity: 'warning',
    summary:
      'Existing customer_master / customers table does not store creditPeriodDays (Col J).',
    proposedCorrection:
      'Persist creditPeriodDays at the invoice level in outstanding_invoices rather than modifying unrelated Customer Master records automatically.',
  },
  {
    code: 'COMBINED_SALES_PERSON_TEXT',
    severity: 'info',
    summary:
      "Template salesPerson (Col K) combines SE name and team label in one free-text string (e.g. 'Dilantha ( Saleem )'), while Customer Master stores SE and ASM separately.",
    proposedCorrection:
      'Preserve salesPerson verbatim on outstanding_invoices and derive RBAC ownership from the matched Customer Master record.',
  },
  {
    code: 'DESCRIPTOR_VS_PAYLOAD_ENVELOPE',
    severity: 'warning',
    summary:
      'export_format_total_receivable_cbf2e7d4.json describes export metadata (status: Pending Verification) rather than a concrete runtime JSON payload array.',
    proposedCorrection:
      'Accept standard TOTAL_RECEIVABLE_V1 JSON payloads (titleBlock, dataTable.rows / rows / invoices, footerSummary, sidePanel) and reject template-descriptor-only uploads.',
  },
  {
    code: 'TO_BE_RECEIVED_FORMULA_ADVISORY',
    severity: 'warning',
    summary:
      'footerSummary.toBeReceived formula (Total + Collected Payments + Non Delivery + Short Supply) adds rather than nets Collected Payments per template notes.',
    proposedCorrection:
      'Preserve reported footerSummary verbatim without altering accounting math and surface an explicit reconciliation advisory during Admin review.',
  },
  {
    code: 'PENDING_AGEING_AND_GROUPING_RULES',
    severity: 'info',
    summary:
      'Month grouping basis (invoiceDate vs deliveryDate) and Ageing buckets (10-14, 15-20, Above 21) are marked Pending Verification in the template.',
    proposedCorrection:
      'Support optional grouping metadata and ageingBuckets pass-through; derive overdue status strictly from explicit dueDate < reportRunDate.',
  },
];

export function loadDefaultExportTemplateDefinition(baseDir: string): Record<string, unknown> {
  const candidates = [
    path.resolve(baseDir, 'public', 'assets', 'aistudio', 'export_format_total_receivable_cbf2e7d4.json'),
    path.resolve(process.cwd(), 'public', 'assets', 'aistudio', 'export_format_total_receivable_cbf2e7d4.json'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      try {
        return JSON.parse(fs.readFileSync(p, 'utf8')) as Record<string, unknown>;
      } catch {
        // Fallback below
      }
    }
  }
  return {
    exportFormat: {
      formatId: 'TOTAL_RECEIVABLE_V1',
      formatName: 'Total Receivable Report',
      module: 'Finance / Sales Receivable',
      sourceTemplate: 'Receivable_Format.xlsx',
      sheetName: 'Total Receivable',
      status: 'Pending Verification',
      requiredRowFields: ['customerName', 'invoiceNumber', 'pendingAmount'],
      optionalRowFields: [
        'invoiceDate',
        'deliveryDate',
        'collectionDateGivenBySalesTeam',
        'dueDate',
        'daysFromDeliveryDate',
        'creditPeriodDays',
        'salesPerson',
        'remarks',
        'collectedAmount',
        'difference',
      ],
    },
  };
}

export function buildDefaultSchemaVersions(baseDir: string): OutstandingSchemaVersionRecord[] {
  const nowIso = new Date().toISOString();
  const v1Def = loadDefaultExportTemplateDefinition(baseDir);
  return [
    {
      id: 'SCHEMA-TOTAL_RECEIVABLE_V1',
      schemaVersion: 'TOTAL_RECEIVABLE_V1',
      formatId: 'TOTAL_RECEIVABLE_V1',
      formatName: 'Total Receivable Report',
      module: 'Finance / Sales Receivable',
      sourceTemplate: 'Receivable_Format.xlsx',
      sheetName: 'Total Receivable',
      status: 'pending_verification',
      isDefault: true,
      schemaDefinition: v1Def,
      compatibilityNotes: TOTAL_RECEIVABLE_V1_COMPATIBILITY_NOTES,
      approvedByEmail: '',
      approvedAt: null,
      createdByEmail: 'system',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: 'SCHEMA-TOTAL_RECEIVABLE_V1_1',
      schemaVersion: 'TOTAL_RECEIVABLE_V1.1',
      formatId: 'TOTAL_RECEIVABLE_V1',
      formatName: 'Total Receivable Report (Proposed Dealer ID Extension)',
      module: 'Finance / Sales Receivable',
      sourceTemplate: 'Receivable_Format.xlsx',
      sheetName: 'Total Receivable',
      status: 'pending_verification',
      isDefault: false,
      schemaDefinition: {
        extendsSchema: 'TOTAL_RECEIVABLE_V1',
        proposedAdditions: {
          rowFields: ['dealerId', 'customerCode'],
          envelopeFields: ['schemaVersion', 'formatId', 'reportRunDate', 'titleBlock', 'rows', 'footerSummary', 'sidePanel'],
        },
        baseContract: v1Def,
      },
      compatibilityNotes: [
        {
          code: 'ADDITIVE_DEALER_ID_PROPOSAL',
          severity: 'info',
          summary:
            'Adds optional dealerId / customerCode fields to invoice rows while preserving all TOTAL_RECEIVABLE_V1 columns verbatim.',
        },
      ],
      approvedByEmail: '',
      approvedAt: null,
      createdByEmail: 'system',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ];
}

export function roundCurrency2(val: number): number {
  return Math.round((val + Number.EPSILON) * 100) / 100;
}

export function normalizeLookupName(raw: unknown): string {
  return String(raw || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export function normalizeCustomerCodeKey(raw: unknown): string {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
}

const MONTH_NAME_MAP: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1900 || year > 2200 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

export function formatIsoToDdMmYyyy(iso: string | null): string {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return '';
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

export function parseReportDate(
  raw: unknown
): { ok: true; iso: string | null; rawDisplay: string } | { ok: false; rawDisplay: string; reason: string } {
  if (raw === null || raw === undefined) {
    return { ok: true, iso: null, rawDisplay: '' };
  }
  const str = String(raw).trim();
  if (!str || str === '-' || str === '—') {
    return { ok: true, iso: null, rawDisplay: '' };
  }

  // ISO YYYY-MM-DD (or timestamp starting with YYYY-MM-DD)
  const isoMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})(?:T.*)?$/);
  if (isoMatch) {
    const y = Number(isoMatch[1]);
    const m = Number(isoMatch[2]);
    const d = Number(isoMatch[3]);
    if (!isValidCalendarDate(y, m, d)) {
      return { ok: false, rawDisplay: str, reason: `Invalid calendar date "${str}".` };
    }
    const iso = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    return { ok: true, iso, rawDisplay: formatIsoToDdMmYyyy(iso) };
  }

  // Template dd/mm/yyyy or dd-mm-yyyy or dd.mm.yyyy
  const dmyMatch = str.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
  if (dmyMatch) {
    const d = Number(dmyMatch[1]);
    const m = Number(dmyMatch[2]);
    let y = Number(dmyMatch[3]);
    if (dmyMatch[3].length === 2) {
      y += y >= 70 ? 1900 : 2000;
    }
    if (!isValidCalendarDate(y, m, d)) {
      return { ok: false, rawDisplay: str, reason: `Invalid dd/mm/yyyy calendar date "${str}".` };
    }
    const iso = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    return { ok: true, iso, rawDisplay: formatIsoToDdMmYyyy(iso) };
  }

  // Excel style 1-Jul-2026 or 01 Jul 2026
  const dMonYMatch = str.match(/^(\d{1,2})[\s\-/]([A-Za-z]+)[\s\-/](\d{2,4})$/);
  if (dMonYMatch) {
    const d = Number(dMonYMatch[1]);
    const m = MONTH_NAME_MAP[dMonYMatch[2].toLowerCase()];
    let y = Number(dMonYMatch[3]);
    if (dMonYMatch[3].length === 2) y += y >= 70 ? 1900 : 2000;
    if (!m || !isValidCalendarDate(y, m, d)) {
      return { ok: false, rawDisplay: str, reason: `Invalid date "${str}".` };
    }
    const iso = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    return { ok: true, iso, rawDisplay: formatIsoToDdMmYyyy(iso) };
  }

  return { ok: false, rawDisplay: str, reason: `Unrecognized date format "${str}" (expected dd/mm/yyyy or YYYY-MM-DD).` };
}

export function addDaysIso(iso: string, days: number): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || !Number.isFinite(days)) return null;
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + Math.trunc(days)));
  if (Number.isNaN(dt.getTime())) return null;
  return dt.toISOString().slice(0, 10);
}

export function diffDaysIso(fromIso: string, toIso: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromIso) || !/^\d{4}-\d{2}-\d{2}$/.test(toIso)) return null;
  const [fy, fm, fd] = fromIso.split('-').map(Number);
  const [ty, tm, td] = toIso.split('-').map(Number);
  const a = Date.UTC(fy, fm - 1, fd);
  const b = Date.UTC(ty, tm - 1, td);
  return Math.round((b - a) / 86_400_000);
}

export function parseCurrencyValue(
  raw: unknown,
  nullable = false
): { ok: true; value: number | null } | { ok: false; reason: string } {
  if (raw === null || raw === undefined) {
    return nullable ? { ok: true, value: null } : { ok: false, reason: 'Missing mandatory amount.' };
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      return { ok: false, reason: 'Amount is not a finite number.' };
    }
    return { ok: true, value: roundCurrency2(raw) };
  }
  const str = String(raw).trim();
  if (!str) {
    return nullable ? { ok: true, value: null } : { ok: false, reason: 'Empty mandatory amount.' };
  }
  if (str === '-' || str === '—') {
    return { ok: true, value: 0 };
  }
  // Accounting parenthesis negative e.g. "(1,250.00)"
  let negative = false;
  let cleaned = str;
  const parenMatch = cleaned.match(/^\((.+)\)$/);
  if (parenMatch) {
    negative = true;
    cleaned = parenMatch[1];
  }
  cleaned = cleaned.replace(/^(?:LKR|Rs\.?|USD|\$)\s*/i, '').replace(/,/g, '').trim();
  if (!/^[-+]?\d+(?:\.\d+)?$/.test(cleaned)) {
    return { ok: false, reason: `Invalid numeric currency "${str}".` };
  }
  const num = Number(cleaned);
  if (!Number.isFinite(num)) {
    return { ok: false, reason: `Out-of-range currency "${str}".` };
  }
  const signed = negative ? -Math.abs(num) : num;
  return { ok: true, value: roundCurrency2(signed) };
}

export function parseOptionalInteger(
  raw: unknown
): { ok: true; value: number | null } | { ok: false; reason: string } {
  if (raw === null || raw === undefined || String(raw).trim() === '') {
    return { ok: true, value: null };
  }
  const num = typeof raw === 'number' ? raw : Number(String(raw).replace(/,/g, '').trim());
  if (!Number.isFinite(num) || !Number.isInteger(num)) {
    return { ok: false, reason: `Invalid integer value "${String(raw)}".` };
  }
  return { ok: true, value: num };
}

export function computeInvoiceStatus(
  pendingAmount: number,
  difference: number,
  dueDateIso: string | null,
  referenceDateIso: string
): { computedStatus: OutstandingInvoiceStatus; overdueAmount: number } {
  if (difference < 0 || pendingAmount < 0) {
    return { computedStatus: 'Credit Balance', overdueAmount: 0 };
  }
  if (difference <= 0) {
    return { computedStatus: 'Paid', overdueAmount: 0 };
  }
  // Strictly never mark an invoice Overdue if dueDate is unavailable
  if (dueDateIso && dueDateIso < referenceDateIso) {
    return { computedStatus: 'Overdue', overdueAmount: roundCurrency2(difference) };
  }
  return { computedStatus: 'Current', overdueAmount: 0 };
}

export function resolveCustomerMatch(
  params: {
    suppliedDealerId: string;
    suppliedCustomerCode: string;
    sourceCustomerName: string;
  },
  customerDirectory: CustomerDirectoryLookupEntry[],
  mappings: OutstandingCustomerMappingRecord[]
): {
  matchStatus: OutstandingMatchStatus;
  matchMethod: OutstandingMatchMethod;
  matched: CustomerDirectoryLookupEntry | null;
  reason?: string;
} {
  const byCodeMap = new Map<string, CustomerDirectoryLookupEntry>();
  const byNameMap = new Map<string, CustomerDirectoryLookupEntry[]>();
  for (const entry of customerDirectory) {
    const codeKey = normalizeCustomerCodeKey(entry.dealerId || entry.customerCode);
    if (codeKey) byCodeMap.set(codeKey, entry);
    const custCodeKey = normalizeCustomerCodeKey(entry.customerCode);
    if (custCodeKey) byCodeMap.set(custCodeKey, entry);

    const names = new Set(
      [normalizeLookupName(entry.customerName), normalizeLookupName(entry.businessName)].filter(Boolean)
    );
    for (const nm of names) {
      const arr = byNameMap.get(nm) || [];
      arr.push(entry);
      byNameMap.set(nm, arr);
    }
  }

  // 1. Primary: Explicit Dealer ID / Customer Code in JSON
  const dealerKey = normalizeCustomerCodeKey(params.suppliedDealerId);
  if (dealerKey) {
    const found = byCodeMap.get(dealerKey);
    if (found) {
      return { matchStatus: 'matched', matchMethod: 'dealer_id', matched: found };
    }
    return {
      matchStatus: 'unmatched',
      matchMethod: 'unmatched',
      matched: null,
      reason: `Dealer ID "${params.suppliedDealerId}" was not found in Customer Master.`,
    };
  }

  const custCodeKey = normalizeCustomerCodeKey(params.suppliedCustomerCode);
  if (custCodeKey) {
    const found = byCodeMap.get(custCodeKey);
    if (found) {
      return { matchStatus: 'matched', matchMethod: 'customer_code', matched: found };
    }
    return {
      matchStatus: 'unmatched',
      matchMethod: 'unmatched',
      matched: null,
      reason: `Customer Code "${params.suppliedCustomerCode}" was not found in Customer Master.`,
    };
  }

  // 2. Verified Admin-Maintained Customer Name Mapping
  const normSource = normalizeLookupName(params.sourceCustomerName);
  if (!normSource) {
    return {
      matchStatus: 'unmatched',
      matchMethod: 'unmatched',
      matched: null,
      reason: 'Customer Name and Dealer ID are both blank.',
    };
  }

  const activeMapping = mappings.find(
    (m) => m.isActive && m.normalizedSourceName === normSource
  );
  if (activeMapping) {
    const targetKey = normalizeCustomerCodeKey(activeMapping.dealerId || activeMapping.customerCode);
    const found = byCodeMap.get(targetKey);
    if (found) {
      return { matchStatus: 'matched', matchMethod: 'admin_mapping', matched: found };
    }
  }

  // 3. Exact Unique Customer Name / Business Name (NO fuzzy matching, NO duplicate ambiguity)
  const candidates = byNameMap.get(normSource) || [];
  if (candidates.length === 1) {
    return { matchStatus: 'matched', matchMethod: 'exact_unique_name', matched: candidates[0] };
  }
  if (candidates.length > 1) {
    return {
      matchStatus: 'ambiguous',
      matchMethod: 'unmatched',
      matched: null,
      reason: `Customer Name "${params.sourceCustomerName}" matches ${candidates.length} Customer Master records (${candidates.map((c) => c.dealerId).join(', ')}). Manual Dealer ID mapping required.`,
    };
  }

  return {
    matchStatus: 'unmatched',
    matchMethod: 'unmatched',
    matched: null,
    reason: `No Customer Master record found for "${params.sourceCustomerName}". Assign a verified Dealer ID mapping before publishing.`,
  };
}

function isBlankSeparatorRow(row: Record<string, unknown>): boolean {
  return Object.values(row).every((v) => v === null || v === undefined || String(v).trim() === '');
}

function isMonthBreakHeaderRow(row: Record<string, unknown>): { isHeader: boolean; monthLabel: string; monthIso: string | null } {
  const hasInv = String(row.invoiceNumber ?? row['Inv. Number'] ?? '').trim() !== '';
  const hasPending = row.pendingAmount !== undefined && row.pendingAmount !== null && String(row.pendingAmount).trim() !== '';
  if (hasInv || hasPending) return { isHeader: false, monthLabel: '', monthIso: null };

  const explicitMarker = String(row.rowType ?? row.type ?? '').trim().toLowerCase();
  const rawName = String(row.customerName ?? row['Customer Name'] ?? row.monthGroup ?? row.label ?? '').trim();
  if (!rawName) return { isHeader: false, monthLabel: '', monthIso: null };

  // Full date value in customerName column (e.g. Excel date serial/string styled as MMM yyyy)
  const parsedDate = parseReportDate(rawName);
  if (parsedDate.ok && parsedDate.iso) {
    const dt = new Date(`${parsedDate.iso}T00:00:00Z`);
    const monthLabel = dt.toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
    return { isHeader: true, monthLabel, monthIso: parsedDate.iso };
  }

  // Month name + year (e.g. "DECEMBER 2026", "Dec 2026", "Dec-2026")
  const monYearMatch = rawName.match(/^([A-Za-z]+)[\s\-/]+(\d{2,4})$/);
  if (monYearMatch) {
    const m = MONTH_NAME_MAP[monYearMatch[1].toLowerCase()];
    let y = Number(monYearMatch[2]);
    if (monYearMatch[2].length === 2) y += y >= 70 ? 1900 : 2000;
    if (m && y >= 1900 && y <= 2200) {
      const monthIso = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-01`;
      const dt = new Date(`${monthIso}T00:00:00Z`);
      const monthLabel = dt.toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
      return { isHeader: true, monthLabel, monthIso };
    }
  }

  // YYYY-MM
  const ymMatch = rawName.match(/^(\d{4})-(\d{2})$/);
  if (ymMatch) {
    const y = Number(ymMatch[1]);
    const m = Number(ymMatch[2]);
    if (m >= 1 && m <= 12) {
      const monthIso = `${ymMatch[1]}-${ymMatch[2]}-01`;
      const dt = new Date(`${monthIso}T00:00:00Z`);
      const monthLabel = dt.toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
      return { isHeader: true, monthLabel, monthIso };
    }
  }

  if (explicitMarker === 'month_header') {
    return { isHeader: true, monthLabel: rawName, monthIso: null };
  }

  return { isHeader: false, monthLabel: '', monthIso: null };
}

export interface ParsedAndValidatedReport {
  schemaVersion: string;
  formatId: string;
  companyName: string;
  reportPeriodLabel: string;
  reportRunDate: string | null;
  titleBlock: Record<string, unknown>;
  groupingMeta: Record<string, unknown>;
  footerSummary: Record<string, unknown>;
  sidePanel: OutstandingSidePanelData;
  reconciliationSummary: OutstandingReconciliationSummary;
  invoices: OutstandingInvoiceRecord[];
  issues: OutstandingImportIssueRecord[];
  totalRows: number;
  matchedRows: number;
  unmatchedRows: number;
  duplicateInvoiceCount: number;
  invalidRowCount: number;
  totalPendingAmount: number;
  totalCollectedAmount: number;
  totalDifferenceAmount: number;
  canPublish: boolean;
  publicationStatus: 'draft_validated' | 'needs_review' | 'rejected';
}

export function validateAndParseOutstandingJson(params: {
  reportVersionId: string;
  rawPayload: unknown;
  requestedSchemaVersion: string;
  schemaRegistry: OutstandingSchemaVersionRecord[];
  customerDirectory: CustomerDirectoryLookupEntry[];
  mappings: OutstandingCustomerMappingRecord[];
}): { ok: true; parsed: ParsedAndValidatedReport } | { ok: false; error: string } {
  const { reportVersionId, rawPayload, requestedSchemaVersion, schemaRegistry, customerDirectory, mappings } = params;

  if (!rawPayload || (typeof rawPayload !== 'object' && !Array.isArray(rawPayload))) {
    return { ok: false, error: 'Uploaded file must be a valid JSON object or array matching TOTAL_RECEIVABLE_V1.' };
  }

  const targetSchema = schemaRegistry.find((s) => s.schemaVersion === requestedSchemaVersion);
  if (!targetSchema) {
    return { ok: false, error: `Unknown JSON schema version "${requestedSchemaVersion}".` };
  }
  if (targetSchema.status === 'deprecated') {
    return { ok: false, error: `Schema version "${requestedSchemaVersion}" is deprecated and cannot be used for new uploads.` };
  }

  const root = rawPayload as Record<string, unknown>;

  // Explicitly detect accidental upload of the metadata descriptor (export_format_total_receivable_*.json) itself
  if (
    root.exportFormat &&
    typeof root.exportFormat === 'object' &&
    !Array.isArray((root as { rows?: unknown }).rows) &&
    !Array.isArray((root as { invoices?: unknown }).invoices) &&
    !Array.isArray((root as { data?: unknown }).data) &&
    !Array.isArray(((root.dataTable as Record<string, unknown> | undefined) || {}).rows)
  ) {
    return {
      ok: false,
      error:
        'Uploaded JSON is the schema format specification (exportFormat metadata without invoice rows). Please upload a Finance Total Receivable JSON report containing invoice data rows.',
    };
  }

  // Validate formatId / schemaVersion if present on payload
  const payloadFormatId = String(root.formatId || (root.exportFormat as Record<string, unknown> | undefined)?.formatId || '').trim();
  const payloadSchemaVer = String(root.schemaVersion || '').trim();
  if (payloadFormatId && payloadFormatId !== targetSchema.formatId) {
    return {
      ok: false,
      error: `JSON formatId "${payloadFormatId}" does not match selected schema format "${targetSchema.formatId}".`,
    };
  }
  if (payloadSchemaVer && payloadSchemaVer !== targetSchema.schemaVersion && !(payloadSchemaVer === 'TOTAL_RECEIVABLE_V1' && targetSchema.formatId === 'TOTAL_RECEIVABLE_V1')) {
    return {
      ok: false,
      error: `JSON schemaVersion "${payloadSchemaVer}" does not match selected schema version "${targetSchema.schemaVersion}".`,
    };
  }

  // Locate rows array following TOTAL_RECEIVABLE_V1 hierarchy (dataTable.rows -> rows -> invoices -> records -> data -> top-level array)
  let rawRows: unknown[] | null = null;
  if (Array.isArray(rawPayload)) {
    rawRows = rawPayload;
  } else {
    const dt = root.dataTable as Record<string, unknown> | undefined;
    if (dt && Array.isArray(dt.rows)) rawRows = dt.rows;
    else if (dt && Array.isArray(dt.data)) rawRows = dt.data;
    else if (Array.isArray(root.rows)) rawRows = root.rows;
    else if (Array.isArray(root.invoices)) rawRows = root.invoices;
    else if (Array.isArray(root.records)) rawRows = root.records;
    else if (Array.isArray(root.data)) rawRows = root.data;
  }

  if (!rawRows) {
    return {
      ok: false,
      error:
        'Invalid JSON structure: expected invoice array at "dataTable.rows", "rows", "invoices", "records", or root array.',
    };
  }
  if (rawRows.length === 0) {
    return {
      ok: false,
      error: 'Report contains zero rows. Empty Outstanding Reports cannot be imported or published.',
    };
  }
  if (rawRows.length > 20_000) {
    return { ok: false, error: 'Report exceeds maximum 20,000 rows per upload.' };
  }

  const titleBlock = (root.titleBlock && typeof root.titleBlock === 'object' ? root.titleBlock : {}) as Record<string, unknown>;
  const groupingMeta = (root.grouping && typeof root.grouping === 'object' ? root.grouping : {}) as Record<string, unknown>;
  const footerSummary = (root.footerSummary && typeof root.footerSummary === 'object' ? root.footerSummary : {}) as Record<string, unknown>;
  const sidePanel = (root.sidePanel && typeof root.sidePanel === 'object' ? root.sidePanel : {}) as OutstandingSidePanelData;

  const companyName = String(
    titleBlock.companyName || root.companyName || 'Ultra Aluminium (PVT) Ltd.'
  ).trim();
  const reportPeriodLabel = String(
    titleBlock.reportPeriodLabel || root.reportPeriodLabel || ''
  ).trim();

  const rawRunDate = root.reportRunDate ?? titleBlock.reportRunDate ?? root.reportDate ?? root.asOfDate;
  const parsedRunDate = parseReportDate(rawRunDate);
  const referenceDateIso =
    (parsedRunDate.ok && parsedRunDate.iso) || new Date().toISOString().slice(0, 10);

  const issues: OutstandingImportIssueRecord[] = [];
  const makeIssue = (
    item: Omit<OutstandingImportIssueRecord, 'id' | 'reportVersionId' | 'resolved' | 'createdAt'>
  ): OutstandingImportIssueRecord => ({
    id: `ISS-${crypto.randomBytes(5).toString('hex').toUpperCase()}`,
    reportVersionId,
    resolved: false,
    createdAt: new Date().toISOString(),
    ...item,
  });

  if (!parsedRunDate.ok) {
    issues.push(
      makeIssue({
        rowIndex: 0,
        issueType: 'invalid_date',
        severity: 'error',
        invoiceNumber: '',
        sourceCustomerName: '',
        fieldName: 'reportRunDate',
        message: parsedRunDate.reason,
      })
    );
  }

  const invoices: OutstandingInvoiceRecord[] = [];
  const seenInvoices = new Map<string, number>();
  let currentMonthLabel = '';
  let currentMonthDate: string | null = null;
  let dataRowCount = 0;
  let matchedRows = 0;
  let unmatchedRows = 0;
  let duplicateInvoiceCount = 0;
  let invalidRowCount = 0;

  let totalPendingAmount = 0;
  let totalCollectedAmount = 0;
  let totalDifferenceAmount = 0;

  rawRows.forEach((rawItem, idx) => {
    const rowNo = idx + 1;
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      dataRowCount += 1;
      invalidRowCount += 1;
      issues.push(
        makeIssue({
          rowIndex: rowNo,
          issueType: 'schema_error',
          severity: 'error',
          invoiceNumber: '',
          sourceCustomerName: '',
          fieldName: 'row',
          message: `Row #${rowNo} is not a JSON object.`,
        })
      );
      return;
    }

    const row = rawItem as Record<string, unknown>;
    if (isBlankSeparatorRow(row)) return;

    const monthHeader = isMonthBreakHeaderRow(row);
    if (monthHeader.isHeader) {
      currentMonthLabel = monthHeader.monthLabel;
      currentMonthDate = monthHeader.monthIso;
      return;
    }

    dataRowCount += 1;

    const sourceCustomerName = String(
      row.customerName ?? row['Customer Name'] ?? ''
    ).trim();
    const invoiceNumber = String(
      row.invoiceNumber ?? row['Inv. Number'] ?? ''
    ).trim();
    const suppliedDealerId = String(row.dealerId ?? row['Dealer ID'] ?? '').trim();
    const suppliedCustomerCode = String(row.customerCode ?? row.customerId ?? row['Customer ID'] ?? '').trim();

    let rowHasFatalError = false;

    if (!sourceCustomerName && !suppliedDealerId && !suppliedCustomerCode) {
      rowHasFatalError = true;
      issues.push(
        makeIssue({
          rowIndex: rowNo,
          issueType: 'missing_field',
          severity: 'error',
          invoiceNumber,
          sourceCustomerName: '',
          fieldName: 'customerName',
          message: `Row #${rowNo}: Missing mandatory "customerName" (or Dealer ID).`,
        })
      );
    }

    if (!invoiceNumber) {
      rowHasFatalError = true;
      issues.push(
        makeIssue({
          rowIndex: rowNo,
          issueType: 'missing_field',
          severity: 'error',
          invoiceNumber: '',
          sourceCustomerName,
          fieldName: 'invoiceNumber',
          message: `Row #${rowNo}: Missing mandatory "invoiceNumber".`,
        })
      );
    } else {
      const invKey = invoiceNumber.toUpperCase();
      if (seenInvoices.has(invKey)) {
        rowHasFatalError = true;
        duplicateInvoiceCount += 1;
        issues.push(
          makeIssue({
            rowIndex: rowNo,
            issueType: 'duplicate_invoice',
            severity: 'error',
            invoiceNumber,
            sourceCustomerName,
            fieldName: 'invoiceNumber',
            message: `Duplicate invoiceNumber "${invoiceNumber}" at row #${rowNo} (first seen at row #${seenInvoices.get(invKey)}).`,
          })
        );
      } else {
        seenInvoices.set(invKey, rowNo);
      }
    }

    const pendingRes = parseCurrencyValue(row.pendingAmount ?? row['Pending Amount'], false);
    if (!pendingRes.ok || pendingRes.value === null) {
      rowHasFatalError = true;
      issues.push(
        makeIssue({
          rowIndex: rowNo,
          issueType: pendingRes.ok ? 'missing_field' : 'invalid_amount',
          severity: 'error',
          invoiceNumber,
          sourceCustomerName,
          fieldName: 'pendingAmount',
          message: `Row #${rowNo} (${invoiceNumber || 'no inv'}): ${pendingRes.ok ? 'Missing pendingAmount' : pendingRes.reason}`,
        })
      );
    }

    const collectedRaw = row.collectedAmount ?? row.amount ?? row['Amount'];
    const collectedRes = parseCurrencyValue(collectedRaw, true);
    if (!collectedRes.ok) {
      rowHasFatalError = true;
      issues.push(
        makeIssue({
          rowIndex: rowNo,
          issueType: 'invalid_amount',
          severity: 'error',
          invoiceNumber,
          sourceCustomerName,
          fieldName: 'collectedAmount',
          message: `Row #${rowNo} (${invoiceNumber || 'no inv'}): ${collectedRes.reason}`,
        })
      );
    }

    const suppliedDiffRaw = row.difference ?? row['Difference'];
    const diffRes = parseCurrencyValue(suppliedDiffRaw, true);
    if (!diffRes.ok) {
      rowHasFatalError = true;
      issues.push(
        makeIssue({
          rowIndex: rowNo,
          issueType: 'invalid_amount',
          severity: 'error',
          invoiceNumber,
          sourceCustomerName,
          fieldName: 'difference',
          message: `Row #${rowNo} (${invoiceNumber || 'no inv'}): ${diffRes.reason}`,
        })
      );
    }

    const invDateRes = parseReportDate(row.invoiceDate ?? row['Inv. Date']);
    if (!invDateRes.ok) {
      rowHasFatalError = true;
      issues.push(
        makeIssue({
          rowIndex: rowNo,
          issueType: 'invalid_date',
          severity: 'error',
          invoiceNumber,
          sourceCustomerName,
          fieldName: 'invoiceDate',
          message: `Row #${rowNo} (${invoiceNumber}): ${invDateRes.reason}`,
        })
      );
    }

    const delivDateRes = parseReportDate(row.deliveryDate ?? row['Delivery date']);
    if (!delivDateRes.ok) {
      rowHasFatalError = true;
      issues.push(
        makeIssue({
          rowIndex: rowNo,
          issueType: 'invalid_date',
          severity: 'error',
          invoiceNumber,
          sourceCustomerName,
          fieldName: 'deliveryDate',
          message: `Row #${rowNo} (${invoiceNumber}): ${delivDateRes.reason}`,
        })
      );
    }

    const dueDateRes = parseReportDate(row.dueDate ?? row['Due Date']);
    if (!dueDateRes.ok) {
      rowHasFatalError = true;
      issues.push(
        makeIssue({
          rowIndex: rowNo,
          issueType: 'invalid_date',
          severity: 'error',
          invoiceNumber,
          sourceCustomerName,
          fieldName: 'dueDate',
          message: `Row #${rowNo} (${invoiceNumber}): ${dueDateRes.reason}`,
        })
      );
    }

    const creditDaysRes = parseOptionalInteger(row.creditPeriodDays ?? row['Credit Period (Days)']);
    if (!creditDaysRes.ok) {
      rowHasFatalError = true;
      issues.push(
        makeIssue({
          rowIndex: rowNo,
          issueType: 'schema_error',
          severity: 'error',
          invoiceNumber,
          sourceCustomerName,
          fieldName: 'creditPeriodDays',
          message: `Row #${rowNo} (${invoiceNumber}): ${creditDaysRes.reason}`,
        })
      );
    }

    const daysFromDelivRes = parseOptionalInteger(row.daysFromDeliveryDate ?? row['Days from Delivery Date']);
    if (!daysFromDelivRes.ok) {
      rowHasFatalError = true;
      issues.push(
        makeIssue({
          rowIndex: rowNo,
          issueType: 'schema_error',
          severity: 'error',
          invoiceNumber,
          sourceCustomerName,
          fieldName: 'daysFromDeliveryDate',
          message: `Row #${rowNo} (${invoiceNumber}): ${daysFromDelivRes.reason}`,
        })
      );
    }

    if (rowHasFatalError) {
      invalidRowCount += 1;
      return;
    }

    const pendingAmount = pendingRes.ok ? (pendingRes.value as number) : 0;
    const collectedAmount = collectedRes.ok ? collectedRes.value : null;
    const suppliedDiff = diffRes.ok ? diffRes.value : null;
    let difference =
      collectedAmount !== null
        ? roundCurrency2(pendingAmount - collectedAmount)
        : suppliedDiff !== null
          ? suppliedDiff
          : pendingAmount;

    if (collectedAmount !== null && suppliedDiff !== null) {
      const expected = roundCurrency2(pendingAmount - collectedAmount);
      if (Math.abs(expected - suppliedDiff) > 0.01) {
        issues.push(
          makeIssue({
            rowIndex: rowNo,
            issueType: 'reconciliation_mismatch',
            severity: 'warning',
            invoiceNumber,
            sourceCustomerName,
            fieldName: 'difference',
            message: `Row #${rowNo} (${invoiceNumber}): Supplied difference (${suppliedDiff.toFixed(2)}) differs from pendingAmount - collectedAmount (${expected.toFixed(2)}). Preserved formula value ${expected.toFixed(2)}.`,
          })
        );
      }
      difference = expected;
    }

    const invDateIso = invDateRes.ok ? invDateRes.iso : null;
    const delivDateIso = delivDateRes.ok ? delivDateRes.iso : null;
    const creditDays = creditDaysRes.ok ? creditDaysRes.value : null;

    let finalDueDateIso = dueDateRes.ok ? dueDateRes.iso : null;
    let finalDueDateRaw = dueDateRes.ok ? dueDateRes.rawDisplay : '';
    if (!finalDueDateIso && delivDateIso && creditDays !== null && creditDays >= 0) {
      finalDueDateIso = addDaysIso(delivDateIso, creditDays);
      finalDueDateRaw = formatIsoToDdMmYyyy(finalDueDateIso);
    }

    let finalDaysFromDelivery = daysFromDelivRes.ok ? daysFromDelivRes.value : null;
    if (finalDaysFromDelivery === null && delivDateIso) {
      finalDaysFromDelivery = diffDaysIso(delivDateIso, referenceDateIso);
    }

    const rowMonthLabel = String(row.monthGroupLabel || currentMonthLabel || '').trim() ||
      (delivDateIso
        ? new Date(`${delivDateIso}T00:00:00Z`).toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' })
        : invDateIso
          ? new Date(`${invDateIso}T00:00:00Z`).toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' })
          : '');

    const { computedStatus, overdueAmount } = computeInvoiceStatus(
      pendingAmount,
      difference,
      finalDueDateIso,
      referenceDateIso
    );

    const matchRes = resolveCustomerMatch(
      { suppliedDealerId, suppliedCustomerCode, sourceCustomerName },
      customerDirectory,
      mappings
    );

    if (matchRes.matchStatus === 'matched' && matchRes.matched) {
      matchedRows += 1;
    } else {
      unmatchedRows += 1;
      issues.push(
        makeIssue({
          rowIndex: rowNo,
          issueType: matchRes.matchStatus === 'ambiguous' ? 'ambiguous_customer' : 'unmatched_customer',
          severity: 'error',
          invoiceNumber,
          sourceCustomerName,
          fieldName: suppliedDealerId ? 'dealerId' : 'customerName',
          message: `Row #${rowNo} (${invoiceNumber}): ${matchRes.reason || 'Unmatched customer.'}`,
        })
      );
    }

    totalPendingAmount = roundCurrency2(totalPendingAmount + pendingAmount);
    totalCollectedAmount = roundCurrency2(totalCollectedAmount + (collectedAmount ?? 0));
    totalDifferenceAmount = roundCurrency2(totalDifferenceAmount + difference);

    invoices.push({
      id: `OINV-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
      reportVersionId,
      rowIndex: rowNo,
      monthGroupLabel: rowMonthLabel,
      monthGroupDate: currentMonthDate,
      dealerId: matchRes.matched?.dealerId || suppliedDealerId,
      customerCode: matchRes.matched?.customerCode || suppliedCustomerCode,
      customerName: sourceCustomerName || matchRes.matched?.customerName || '',
      matchedCustomerAccountId: matchRes.matched?.matchedCustomerAccountId || '',
      regionCode: matchRes.matched?.regionCode || '',
      assignedSalesExecUid: matchRes.matched?.assignedSalesExecUid || '',
      assignedSalesExecEmail: matchRes.matched?.assignedSalesExecEmail || '',
      assignedSalesExecName: matchRes.matched?.assignedSalesExecName || '',
      assignedAsmName: matchRes.matched?.assignedAsmName || '',
      assignedAsmEmail: matchRes.matched?.assignedAsmEmail || '',
      matchStatus: matchRes.matchStatus,
      matchMethod: matchRes.matchMethod,
      invoiceNumber,
      invoiceDate: invDateIso,
      invoiceDateRaw: invDateRes.ok ? invDateRes.rawDisplay : '',
      deliveryDate: delivDateIso,
      deliveryDateRaw: delivDateRes.ok ? delivDateRes.rawDisplay : '',
      pendingAmount,
      collectionDateGivenBySalesTeam: String(
        row.collectionDateGivenBySalesTeam ?? row['Collection Date Given by Sales Team'] ?? ''
      ).trim(),
      dueDate: finalDueDateIso,
      dueDateRaw: finalDueDateRaw,
      daysFromDeliveryDate: finalDaysFromDelivery,
      creditPeriodDays: creditDays,
      salesPerson: String(row.salesPerson ?? row['Sales Person'] ?? '').trim(),
      remarks: String(row.remarks ?? row['Remarks'] ?? '').trim(),
      collectedAmount,
      difference,
      computedStatus,
      overdueAmount,
    });
  });

  // Reconciliation against footerSummary & sidePanel
  const footerTotalRes = parseCurrencyValue(footerSummary.total ?? footerSummary.Total, true);
  const footerCollectedRes = parseCurrencyValue(
    footerSummary.collectedPayments ?? footerSummary['Collected Payments'],
    true
  );
  const shortSupplyRes = parseCurrencyValue(
    footerSummary.shortSupply ?? footerSummary['Short Supply'] ?? sidePanel.reconciliation?.shortSupply,
    true
  );
  const nonDeliveryRes = parseCurrencyValue(
    footerSummary.nonDelivery ?? footerSummary['Non Delivery'] ?? sidePanel.reconciliation?.nonDelivery,
    true
  );
  const toBeReceivedRes = parseCurrencyValue(
    footerSummary.toBeReceived ?? footerSummary['To Be Received'],
    true
  );
  const actualReceivableRes = parseCurrencyValue(sidePanel.reconciliation?.actualReceivable, true);
  const totalReceivableRes = parseCurrencyValue(sidePanel.reconciliation?.totalReceivable, true);

  const reportedFooterTotal = footerTotalRes.ok ? footerTotalRes.value : null;
  const reportedActualReceivable = actualReceivableRes.ok ? actualReceivableRes.value : null;
  const comparisonTarget = reportedFooterTotal ?? reportedActualReceivable;
  const varianceAmount =
    comparisonTarget !== null ? roundCurrency2(totalPendingAmount - comparisonTarget) : 0;
  const reconciled = Math.abs(varianceAmount) <= 0.01;
  const advisories: string[] = [];

  if (comparisonTarget !== null && !reconciled) {
    issues.push(
      makeIssue({
        rowIndex: 0,
        issueType: 'reconciliation_mismatch',
        severity: 'error',
        invoiceNumber: '',
        sourceCustomerName: '',
        fieldName: 'footerSummary.total',
        message: `Imported row total pendingAmount (LKR ${totalPendingAmount.toFixed(2)}) does not match reported summary total (LKR ${comparisonTarget.toFixed(2)}). Variance: LKR ${varianceAmount.toFixed(2)}.`,
      })
    );
  }

  const reportedFooterCollected = footerCollectedRes.ok ? footerCollectedRes.value : null;
  const reportedToBeReceived = toBeReceivedRes.ok ? toBeReceivedRes.value : null;
  if (reportedToBeReceived !== null && (reportedFooterCollected ?? 0) > 0) {
    advisories.push(
      'Template advisory: footerSummary.toBeReceived follows Receivable_Format.xlsx formula (Total + Collected Payments + Non Delivery + Short Supply) and does not net out Collected Payments.'
    );
  }

  // Derive Sales-Person-Wise summary if sidePanel omitted it
  const normalizedSidePanel: OutstandingSidePanelData = { ...sidePanel };
  if (!normalizedSidePanel.salesPersonWiseOutstanding || normalizedSidePanel.salesPersonWiseOutstanding.length === 0) {
    const spMap = new Map<string, number>();
    for (const inv of invoices) {
      const sp = inv.salesPerson || 'Unassigned';
      spMap.set(sp, roundCurrency2((spMap.get(sp) || 0) + inv.pendingAmount));
    }
    normalizedSidePanel.salesPersonWiseOutstanding = Array.from(spMap.entries())
      .map(([salesPerson, pendingAmount]) => ({ salesPerson, pendingAmount }))
      .sort((a, b) => b.pendingAmount - a.pendingAmount);
  }

  if (!normalizedSidePanel.monthlyTotals || normalizedSidePanel.monthlyTotals.length === 0) {
    const mMap = new Map<string, number>();
    for (const inv of invoices) {
      const lbl = inv.monthGroupLabel || 'Unspecified';
      mMap.set(lbl, roundCurrency2((mMap.get(lbl) || 0) + inv.pendingAmount));
    }
    normalizedSidePanel.monthlyTotals = Array.from(mMap.entries()).map(([label, value]) => ({
      label,
      value,
    }));
  }

  const hasBlockingError = issues.some((i) => i.severity === 'error');
  const canPublish = invoices.length > 0 && !hasBlockingError && unmatchedRows === 0 && duplicateInvoiceCount === 0 && invalidRowCount === 0;
  const publicationStatus: ParsedAndValidatedReport['publicationStatus'] =
    invoices.length === 0 || invalidRowCount > 0 || duplicateInvoiceCount > 0 || !reconciled
      ? 'rejected'
      : unmatchedRows > 0
        ? 'needs_review'
        : 'draft_validated';

  return {
    ok: true,
    parsed: {
      schemaVersion: targetSchema.schemaVersion,
      formatId: targetSchema.formatId,
      companyName,
      reportPeriodLabel,
      reportRunDate: parsedRunDate.ok ? parsedRunDate.iso : null,
      titleBlock,
      groupingMeta,
      footerSummary,
      sidePanel: normalizedSidePanel,
      reconciliationSummary: {
        computedTotalPending: totalPendingAmount,
        computedTotalCollected: totalCollectedAmount,
        computedTotalDifference: totalDifferenceAmount,
        reportedFooterTotal,
        reportedFooterCollected,
        reportedShortSupply: shortSupplyRes.ok ? shortSupplyRes.value : null,
        reportedNonDelivery: nonDeliveryRes.ok ? nonDeliveryRes.value : null,
        reportedToBeReceived,
        reportedActualReceivable,
        reportedTotalReceivable: totalReceivableRes.ok ? totalReceivableRes.value : null,
        varianceAmount,
        reconciled,
        advisories,
      },
      invoices,
      issues,
      totalRows: dataRowCount,
      matchedRows,
      unmatchedRows,
      duplicateInvoiceCount,
      invalidRowCount,
      totalPendingAmount,
      totalCollectedAmount,
      totalDifferenceAmount,
      canPublish,
      publicationStatus,
    },
  };
}
