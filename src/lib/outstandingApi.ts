import { apiFetch, parseApiJson } from './apiUrl.ts';
import type {
  CustomerOutstandingResponse,
  OutstandingAuditLogRecord,
  OutstandingCompatibilityNote,
  OutstandingCustomerMappingRecord,
  OutstandingImportIssueRecord,
  OutstandingInvoiceRecord,
  OutstandingReportVersionSummary,
  OutstandingSchemaStatus,
  OutstandingSchemaVersionRecord,
} from '../types';

export interface OutstandingInternalOverview {
  caller: {
    role: string;
    isSuperAdmin: boolean;
    canManageReports: boolean;
    canApproveSchemas: boolean;
    canViewAudit: boolean;
  };
  latestPublished: OutstandingReportVersionSummary | null;
  activeInspectionVersion: OutstandingReportVersionSummary | null;
  versions: OutstandingReportVersionSummary[];
  schemas: OutstandingSchemaVersionRecord[];
  mappings: OutstandingCustomerMappingRecord[];
  customerDirectory: Array<{
    customerCode: string;
    dealerId: string;
    customerName: string;
    businessName: string;
    regionCode: string;
    assignedSalesExecName: string;
    assignedAsmName: string;
  }>;
  scopedInvoices: OutstandingInvoiceRecord[];
  issues: OutstandingImportIssueRecord[];
  auditLogs: OutstandingAuditLogRecord[];
}

export async function portalFetchMyOutstanding(
  sessionToken: string,
  params?: {
    versionId?: string;
    q?: string;
    status?: string;
    invoiceDateFrom?: string;
    invoiceDateTo?: string;
    dueDateFrom?: string;
    dueDateTo?: string;
    sortBy?: string;
    sortDir?: 'asc' | 'desc';
    page?: number;
    pageSize?: number;
  }
): Promise<CustomerOutstandingResponse> {
  const qs = new URLSearchParams();
  if (params?.versionId) qs.set('versionId', params.versionId);
  if (params?.q?.trim()) qs.set('q', params.q.trim());
  if (params?.status && params.status !== 'all') qs.set('status', params.status);
  if (params?.invoiceDateFrom) qs.set('invoiceDateFrom', params.invoiceDateFrom);
  if (params?.invoiceDateTo) qs.set('invoiceDateTo', params.invoiceDateTo);
  if (params?.dueDateFrom) qs.set('dueDateFrom', params.dueDateFrom);
  if (params?.dueDateTo) qs.set('dueDateTo', params.dueDateTo);
  if (params?.sortBy) qs.set('sortBy', params.sortBy);
  if (params?.sortDir) qs.set('sortDir', params.sortDir);
  if (params?.page) qs.set('page', String(params.page));
  if (params?.pageSize) qs.set('pageSize', String(params.pageSize));

  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const res = await apiFetch(`/api/portal/outstanding${suffix}`, {
    headers: { Authorization: `Bearer ${sessionToken}` },
  });
  const data = await parseApiJson<CustomerOutstandingResponse>(res, 'Customer Outstanding API');
  if (!res.ok) throw new Error(data.error || 'Unable to load customer outstanding statement.');
  return data;
}

export async function portalFetchInternalOutstandingOverview(
  idToken: string,
  versionId?: string
): Promise<OutstandingInternalOverview> {
  const suffix = versionId ? `?versionId=${encodeURIComponent(versionId)}` : '';
  const res = await apiFetch(`/api/portal/internal/outstanding/overview${suffix}`, {
    headers: { Authorization: `Bearer ${idToken}` },
  });
  const data = await parseApiJson<OutstandingInternalOverview>(res, 'Outstanding Admin API');
  if (!res.ok) throw new Error(data.error || 'Unable to load Outstanding Report Management.');
  return data;
}

export async function portalUploadOutstandingJson(
  idToken: string,
  payload: {
    fileName: string;
    schemaVersion: string;
    payload: unknown;
  }
) {
  const res = await apiFetch('/api/portal/internal/outstanding/upload', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify(payload),
  });
  const data = await parseApiJson<{
    ok: boolean;
    report: OutstandingReportVersionSummary;
    invoices: OutstandingInvoiceRecord[];
    issues: OutstandingImportIssueRecord[];
    canPublish: boolean;
  }>(res, 'Outstanding Upload API');
  if (!res.ok) throw new Error(data.error || 'Unable to validate and upload JSON Outstanding Report.');
  return data;
}

export async function portalSaveOutstandingMapping(
  idToken: string,
  payload: {
    sourceCustomerName: string;
    customerCode: string;
    notes?: string;
  }
) {
  const res = await apiFetch('/api/portal/internal/outstanding/mappings', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify(payload),
  });
  const data = await parseApiJson<{
    ok: boolean;
    mapping: OutstandingCustomerMappingRecord;
    revalidatedDraftIds: string[];
  }>(res, 'Outstanding Mapping API');
  if (!res.ok) throw new Error(data.error || 'Unable to save verified customer mapping.');
  return data;
}

export async function portalPublishOutstandingReport(idToken: string, versionId: string) {
  const res = await apiFetch(
    `/api/portal/internal/outstanding/versions/${encodeURIComponent(versionId)}/publish`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${idToken}` },
    }
  );
  const data = await parseApiJson<{ ok: boolean; report: OutstandingReportVersionSummary }>(
    res,
    'Outstanding Publish API'
  );
  if (!res.ok) throw new Error(data.error || 'Unable to publish Outstanding Report.');
  return data;
}

export async function portalWithdrawOutstandingReport(
  idToken: string,
  versionId: string,
  reason: string
) {
  const res = await apiFetch(
    `/api/portal/internal/outstanding/versions/${encodeURIComponent(versionId)}/withdraw`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({ reason }),
    }
  );
  const data = await parseApiJson<{ ok: boolean; report: OutstandingReportVersionSummary }>(
    res,
    'Outstanding Withdraw API'
  );
  if (!res.ok) throw new Error(data.error || 'Unable to withdraw Outstanding Report.');
  return data;
}

export async function portalCreateOutstandingSchemaVersion(
  idToken: string,
  payload: {
    schemaVersion: string;
    formatId: string;
    formatName: string;
    sourceTemplate?: string;
    sheetName?: string;
    schemaDefinition: Record<string, unknown>;
    compatibilityNotes?: OutstandingCompatibilityNote[];
  }
) {
  const res = await apiFetch('/api/portal/internal/outstanding/schemas', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify(payload),
  });
  const data = await parseApiJson<{ ok: boolean; schema: OutstandingSchemaVersionRecord }>(
    res,
    'Outstanding Schema API'
  );
  if (!res.ok) throw new Error(data.error || 'Unable to register JSON schema version.');
  return data;
}

export async function portalUpdateOutstandingSchemaStatus(
  idToken: string,
  schemaVersion: string,
  payload: { status: OutstandingSchemaStatus; setDefault?: boolean }
) {
  const res = await apiFetch(
    `/api/portal/internal/outstanding/schemas/${encodeURIComponent(schemaVersion)}`,
    {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify(payload),
    }
  );
  const data = await parseApiJson<{ ok: boolean; schema: OutstandingSchemaVersionRecord }>(
    res,
    'Outstanding Schema API'
  );
  if (!res.ok) throw new Error(data.error || 'Unable to update JSON schema status.');
  return data;
}
