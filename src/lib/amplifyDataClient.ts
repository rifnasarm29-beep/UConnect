import { getAmplifyConfig } from './amplifyConfig.ts';

/**
 * In-memory JWT token holder for Amplify Gen 3 Better Auth sessions.
 * Never persisted in localStorage or sessionStorage.
 */
let activeJwtToken: string | null = null;

export function setAmplifySessionJwt(token: string | null): void {
  activeJwtToken = token && token.trim() ? token.trim() : null;
}

export function getAmplifySessionJwt(): string | null {
  return activeJwtToken;
}

export type PostgrestOp = 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'ilike' | 'is' | 'in';

export interface PostgrestFilter {
  column: string;
  op: PostgrestOp;
  value: string | number | boolean | null | Array<string | number>;
}

export interface PostgrestQueryOptions {
  select?: string;
  filters?: PostgrestFilter[];
  orderBy?: string;
  ascending?: boolean;
  limit?: number;
  offset?: number;
}

function assertAmplifyConfig() {
  const cfg = getAmplifyConfig();
  if (!cfg.configured) {
    throw new Error(
      'AWS Amplify Gen 3 backend is not configured. Set VITE_AMPLIFY_BACKEND_URL and VITE_AMPLIFY_PUBLISHABLE_KEY in your environment.'
    );
  }
  return cfg;
}

function buildHeaders(extra?: Record<string, string>, includeUserJwt = true): Record<string, string> {
  const cfg = assertAmplifyConfig();
  const headers: Record<string, string> = {
    apikey: cfg.publishableKey,
    'Content-Type': 'application/json',
    ...extra,
  };
  // Never pass the publishable key in Authorization (Amplify Gen 3 returns 401).
  if (includeUserJwt && activeJwtToken) {
    headers.Authorization = `Bearer ${activeJwtToken}`;
  }
  return headers;
}

function buildFilterSearchParams(opts?: PostgrestQueryOptions): URLSearchParams {
  const params = new URLSearchParams();
  if (opts?.select) params.set('select', opts.select);
  for (const f of opts?.filters || []) {
    if (f.op === 'in' && Array.isArray(f.value)) {
      const encoded = f.value.map((v) => String(v).replace(/,/g, '\\,')).join(',');
      params.append(f.column, `in.(${encoded})`);
    } else if (f.value === null) {
      params.append(f.column, `${f.op}.null`);
    } else {
      params.append(f.column, `${f.op}.${String(f.value)}`);
    }
  }
  if (opts?.orderBy) {
    params.set('order', `${opts.orderBy}.${opts.ascending === false ? 'desc' : 'asc'}`);
  }
  if (typeof opts?.limit === 'number' && opts.limit > 0) {
    params.set('limit', String(Math.floor(opts.limit)));
  }
  if (typeof opts?.offset === 'number' && opts.offset >= 0) {
    params.set('offset', String(Math.floor(opts.offset)));
  }
  return params;
}

async function parsePostgrestResponse<T>(res: Response, label: string): Promise<T> {
  if (res.status === 204) return undefined as T;
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (!contentType.includes('application/json')) {
    throw new Error(
      `Amplify Data API returned unexpected content-type (${contentType || 'none'}, HTTP ${res.status}) for ${label}.`
    );
  }
  const payload = (await res.json()) as T & { message?: string; error?: string; hint?: string };
  if (!res.ok) {
    throw new Error(payload.message || payload.error || payload.hint || `Data API request failed (${res.status}).`);
  }
  return payload;
}

/**
 * Queries a PostgreSQL table exposed by Amplify Gen 3 PostgREST at /rest/<table>.
 * Note: Amplify Gen 3 does NOT use /rest/v1/.
 */
export async function amplifySelect<T = Record<string, unknown>>(
  table: string,
  opts?: PostgrestQueryOptions,
  includeUserJwt = true
): Promise<T[]> {
  const cfg = assertAmplifyConfig();
  const safeTable = table.replace(/[^a-zA-Z0-9_]/g, '');
  const params = buildFilterSearchParams(opts);
  const qs = params.toString();
  const url = `${cfg.backendUrl}/rest/${safeTable}${qs ? `?${qs}` : ''}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: buildHeaders({}, includeUserJwt),
  });
  return parsePostgrestResponse<T[]>(res, `/rest/${safeTable}`);
}

export async function amplifyInsert<T = Record<string, unknown>>(
  table: string,
  rows: Record<string, unknown> | Record<string, unknown>[],
  upsert = false
): Promise<T[]> {
  const cfg = assertAmplifyConfig();
  const safeTable = table.replace(/[^a-zA-Z0-9_]/g, '');
  const url = `${cfg.backendUrl}/rest/${safeTable}`;
  const prefer = upsert
    ? 'return=representation,resolution=merge-duplicates'
    : 'return=representation';
  const res = await fetch(url, {
    method: 'POST',
    headers: buildHeaders({ Prefer: prefer }),
    body: JSON.stringify(rows),
  });
  return parsePostgrestResponse<T[]>(res, `/rest/${safeTable}`);
}

export async function amplifyUpdate<T = Record<string, unknown>>(
  table: string,
  filters: PostgrestFilter[],
  patch: Record<string, unknown>
): Promise<T[]> {
  if (filters.length === 0) {
    throw new Error('Refusing to run an unfiltered update on PostgreSQL table.');
  }
  const cfg = assertAmplifyConfig();
  const safeTable = table.replace(/[^a-zA-Z0-9_]/g, '');
  const params = buildFilterSearchParams({ filters });
  const url = `${cfg.backendUrl}/rest/${safeTable}?${params.toString()}`;
  const res = await fetch(url, {
    method: 'PATCH',
    headers: buildHeaders({ Prefer: 'return=representation' }),
    body: JSON.stringify(patch),
  });
  return parsePostgrestResponse<T[]>(res, `/rest/${safeTable}`);
}

export async function amplifyDelete(
  table: string,
  filters: PostgrestFilter[]
): Promise<void> {
  if (filters.length === 0) {
    throw new Error('Refusing to run an unfiltered delete on PostgreSQL table.');
  }
  const cfg = assertAmplifyConfig();
  const safeTable = table.replace(/[^a-zA-Z0-9_]/g, '');
  const params = buildFilterSearchParams({ filters });
  const url = `${cfg.backendUrl}/rest/${safeTable}?${params.toString()}`;
  const res = await fetch(url, {
    method: 'DELETE',
    headers: buildHeaders(),
  });
  await parsePostgrestResponse<unknown>(res, `/rest/${safeTable}`);
}

/**
 * Calls a PostgreSQL RPC function exposed at /rest/rpc/<functionName>.
 */
export async function amplifyRpc<T = unknown>(
  functionName: string,
  args: Record<string, unknown> = {},
  includeUserJwt = true
): Promise<T> {
  const cfg = assertAmplifyConfig();
  const safeFn = functionName.replace(/[^a-zA-Z0-9_]/g, '');
  const url = `${cfg.backendUrl}/rest/rpc/${safeFn}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: buildHeaders({}, includeUserJwt),
    body: JSON.stringify(args),
  });
  return parsePostgrestResponse<T>(res, `/rest/rpc/${safeFn}`);
}

export interface CreateSalesOrderRpcParams {
  p_series_code: 'PR' | 'NB';
  p_customer_id: string;
  p_order_date: string;
  p_requested_delivery_date?: string | null;
  p_discount_percentage: number;
  p_priority?: 'standard' | 'express' | 'urgent';
  p_narration?: string;
  p_remarks?: string;
  p_lines: Array<{
    itemCode: string;
    itemName?: string;
    quantity: number;
    masterWeight?: number;
    sourceOtherItemCode?: string;
  }>;
  p_source_channel?: 'internal' | 'customer_portal';
}

export function createSalesOrderTransactional(params: CreateSalesOrderRpcParams) {
  return amplifyRpc<Record<string, unknown>>('create_sales_order', { ...params });
}

export interface AuthorizedDealerDirectoryRow {
  dealer_id: string;
  customer_name: string;
  business_name: string;
  region_code: string;
  preferred_verification_method: 'email_otp' | 'sms_otp';
}

export function fetchAuthorizedDealerDirectory(search = '') {
  return amplifyRpc<AuthorizedDealerDirectoryRow[]>(
    'get_authorized_customer_directory',
    { p_search: search },
    false
  );
}
