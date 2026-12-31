import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import type { Pool, PoolClient } from 'pg';

const { Pool: PgPool } = pg;

export type WhereOp = '==' | '!=' | '<' | '<=' | '>' | '>=' | 'in' | 'array-contains';

export interface DbWhereFilter {
  field: string;
  op: WhereOp;
  value: unknown;
}

export interface DbOrderBy {
  field: string;
  direction: 'asc' | 'desc';
}

export interface DbQueryParams {
  collectionPath: string;
  where?: DbWhereFilter[];
  orderBy?: DbOrderBy[];
  limit?: number;
  startAfterValues?: unknown[];
}

export interface DbWriteOp {
  type: 'set' | 'update' | 'delete';
  path: string;
  data?: Record<string, unknown>;
  merge?: boolean;
}

export interface StoredRecord {
  id: string;
  data: Record<string, unknown>;
}

interface ParsedCollectionTarget {
  table: string;
  parentOrderId?: string;
}

const COLLECTION_TABLE_MAP: Record<string, string> = {
  users: 'users',
  itemMaster: 'item_master',
  itemImportHistory: 'item_import_history',
  itemCodeConversions: 'item_code_conversions',
  itemConversionImportHistory: 'item_conversion_import_history',
  customerMaster: 'customer_master',
  customerImportHistory: 'customer_import_history',
  seriesCounters: 'series_counters',
  orders: 'orders',
  auditLogs: 'audit_logs',
  stockBalances: 'stock_balances',
  stockItems: 'stock_items',
  stockMovements: 'stock_movements',
  stockUploadHistory: 'stock_upload_history',
  test: 'health_checks',
};

const VALID_FIELD_RE = /^[a-zA-Z0-9_]+$/;
const VALID_DOC_ID_RE = /^[a-zA-Z0-9_.:@\-]+$/;

function isPlaceholderValue(raw: string): boolean {
  const lower = raw.trim().toLowerCase();
  if (!lower) return true;
  return (
    lower === 'my_database_url' ||
    lower === 'database_url' ||
    lower.includes('your-rds-endpoint') ||
    lower.includes('dbuser:dbpass@') ||
    lower.includes('<password>') ||
    lower.includes('<host>')
  );
}

function validatePostgresConnectionString(raw: string): { ok: true; url: string } | { ok: false; reason: string } {
  const trimmed = raw.trim();
  if (!trimmed || isPlaceholderValue(trimmed)) {
    return { ok: false, reason: 'DATABASE_URL is empty or still set to a placeholder value.' };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
      return { ok: false, reason: `Unsupported DATABASE_URL protocol "${parsed.protocol}" (expected postgresql://).` };
    }
    if (!parsed.hostname) {
      return { ok: false, reason: 'DATABASE_URL is missing a database hostname.' };
    }
    if (parsed.port && !/^\d+$/.test(parsed.port)) {
      return { ok: false, reason: `DATABASE_URL contains a non-numeric port "${parsed.port}".` };
    }
    return { ok: true, url: trimmed };
  } catch {
    return {
      ok: false,
      reason:
        'DATABASE_URL is not a valid postgresql:// URL (if your password contains special characters such as @, #, or /, URL-encode them).',
    };
  }
}

const REQUIRED_TABLES = [
  'users',
  'item_master',
  'item_import_history',
  'item_code_conversions',
  'item_conversion_import_history',
  'customer_master',
  'customer_import_history',
  'series_counters',
  'orders',
  'order_items',
  'stock_balances',
  'stock_items',
  'stock_movements',
  'stock_upload_history',
  'audit_logs',
  'health_checks',
  'portal_store',
  'user_security_status',
  'auth_otp_sessions',
  'auth_pending_signups',
  'auth_method_change_requests',
  'password_recovery_requests',
  'auth_audit_logs',
  'outstanding_schema_versions',
  'outstanding_report_versions',
  'outstanding_invoices',
  'outstanding_customer_mappings',
  'outstanding_import_issues',
  'outstanding_audit_logs',
] as const;

export interface UserSecurityStatusRecord {
  userId: string;
  failedLoginAttempts: number;
  lockedUntil: string | null;
  tokenVersion: number;
  sessionsInvalidatedAt: string | null;
  lastLoginAt: string | null;
  lastPasswordChangedAt: string | null;
  updatedAt: string;
}

export type OtpPurpose = 'login_2fa' | 'password_reset';

export interface AuthOtpSessionRecord {
  id: string;
  userId: string;
  email: string;
  purpose: OtpPurpose;
  otpHash: string;
  expiresAt: string;
  attempts: number;
  maxAttempts: number;
  resendAvailableAt: string;
  consumedAt: string | null;
  invalidatedAt: string | null;
  ipAddress: string;
  userAgent: string;
  createdAt: string;
}

export type PasswordRecoveryStatus = 'initiated' | 'otp_verified' | 'completed' | 'invalidated' | 'expired';

export interface PasswordRecoveryRequestRecord {
  id: string;
  userId: string | null;
  identifier: string;
  email: string;
  otpSessionId: string | null;
  resetProofHash: string | null;
  proofExpiresAt: string | null;
  verifiedAt: string | null;
  completedAt: string | null;
  invalidatedAt: string | null;
  status: PasswordRecoveryStatus;
  ipAddress: string;
  userAgent: string;
  createdAt: string;
  updatedAt: string;
}

export type PrimaryAuthMethod = 'EMAIL' | 'AUTHENTICATOR';

export interface UserAuthCredentialRecord {
  id: string;
  data: Record<string, unknown>;
  passwordHash: string;
  authMethod: PrimaryAuthMethod;
  totpSecretEnc: string | null;
  recoveryCodesHashes: string[];
  username: string;
}

export interface AuthPendingSignupRecord {
  id: string;
  email: string;
  username: string;
  displayName: string;
  department: string;
  phone: string;
  requestedRole: string;
  authMethod: PrimaryAuthMethod;
  passwordHash: string;
  otpHash: string;
  totpSecretEnc: string | null;
  expiresAt: string;
  attempts: number;
  maxAttempts: number;
  resendAvailableAt: string;
  consumedAt: string | null;
  invalidatedAt: string | null;
  ipAddress: string;
  userAgent: string;
  createdAt: string;
  updatedAt: string;
}

export interface AuthMethodChangeRequestRecord {
  id: string;
  userId: string;
  fromMethod: PrimaryAuthMethod;
  toMethod: PrimaryAuthMethod;
  newPasswordHash: string;
  newTotpSecretEnc: string | null;
  otpHash: string;
  expiresAt: string;
  attempts: number;
  maxAttempts: number;
  resendAvailableAt: string;
  completedAt: string | null;
  invalidatedAt: string | null;
  ipAddress: string;
  userAgent: string;
  createdAt: string;
  updatedAt: string;
}

export interface AuthAuditLogRecord {
  id: string;
  userId: string;
  userName: string;
  email: string;
  authMethod?: string;
  activityType: string;
  activityStatus: 'Success' | 'Failed';
  occurredAt: string;
  ipAddress: string;
  deviceBrowser: string;
  remarks: string;
}

export interface AuthAuditQueryFilters {
  search?: string;
  activityType?: string;
  status?: 'Success' | 'Failed' | '';
  dateFrom?: string; // YYYY-MM-DD in Sri Lanka UTC+05:30
  dateTo?: string;   // YYYY-MM-DD in Sri Lanka UTC+05:30
  userId?: string;
  limit?: number;
  offset?: number;
}

export interface AuthAuditQueryResult {
  logs: AuthAuditLogRecord[];
  total: number;
  kpis: {
    totalSuccessfulLogins: number;
    totalFailedLogins: number;
    totalPasswordResets: number;
  };
}

function sanitizeAuditRemarks(raw: string): string {
  return String(raw || '')
    .replace(/\b(password|otp|code|token|hash|secret|key)\s*[:=]\s*\S+/gi, '$1=[REDACTED]')
    .replace(/scrypt\$[^\s]+/gi, '[REDACTED_HASH]')
    .trim()
    .slice(0, 500);
}

function sriLankaDayStartUtcIso(dateYmd: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateYmd)) return null;
  const d = new Date(`${dateYmd}T00:00:00+05:30`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function sriLankaDayEndUtcIso(dateYmd: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateYmd)) return null;
  const d = new Date(`${dateYmd}T23:59:59.999+05:30`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export const DEFAULT_AURORA_CLUSTER_ARN = 'arn:aws:rds:ap-south-1:767274018938:cluster:database-1';

export interface RdsClusterMetadata {
  clusterArn: string;
  clusterIdentifier: string;
  awsRegion: string;
  awsAccountId: string;
}

export interface DbHealthStatus {
  status: 'ok' | 'degraded';
  connected: boolean;
  database: 'aws-rds-postgresql' | 'local-preview-fallback';
  engine: 'aurora-postgresql' | 'local-preview';
  clusterIdentifier: string;
  awsRegion: string;
  awsAccountId: string;
  latencyMs: number;
  tableCount: number;
  schemaReady: boolean;
  sslEnabled: boolean;
  serverVersion?: string;
  error?: string;
}

export function parseRdsClusterArn(rawArn?: string): RdsClusterMetadata {
  const candidate = (rawArn || process.env.RDS_CLUSTER_ARN || DEFAULT_AURORA_CLUSTER_ARN).trim();
  const match = candidate.match(/^arn:aws[a-z-]*:rds:([^:]+):(\d{12}):cluster:(.+)$/i);
  if (match) {
    return {
      clusterArn: candidate,
      awsRegion: (process.env.AWS_REGION || match[1]).trim(),
      awsAccountId: (process.env.AWS_ACCOUNT_ID || match[2]).trim(),
      clusterIdentifier: (process.env.RDS_CLUSTER_ID || match[3]).trim(),
    };
  }
  return {
    clusterArn: candidate,
    awsRegion: (process.env.AWS_REGION || 'ap-south-1').trim(),
    awsAccountId: (process.env.AWS_ACCOUNT_ID || '767274018938').trim(),
    clusterIdentifier: (process.env.RDS_CLUSTER_ID || 'database-1').trim(),
  };
}

function isPreviewContainerRuntime(): boolean {
  return Boolean(
    process.env.CONTROL_PLANE_PORT ||
      process.env.NODE_ENV !== 'production' ||
      (process.env.APP_URL || '').includes('.run.app')
  );
}

export function isStrictRdsRequired(): boolean {
  const raw = (process.env.STRICT_RDS_REQUIRED || '').trim().toLowerCase();
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return process.env.NODE_ENV === 'production' && !isPreviewContainerRuntime();
}

export function isPostgresConfigured(): boolean {
  const dbUrl = (process.env.DATABASE_URL || '').trim();
  const pgHost = (process.env.PGHOST || '').trim();
  return Boolean((dbUrl && !isPlaceholderValue(dbUrl)) || (pgHost && !isPlaceholderValue(pgHost)));
}

function buildSslConfig(): { ssl: false | { rejectUnauthorized: boolean; ca?: string }; sslEnabled: boolean } {
  const mode = (process.env.PGSSLMODE || 'require').trim().toLowerCase();
  if (mode === 'disable') {
    return { ssl: false, sslEnabled: false };
  }
  const caPath = (process.env.PGSSL_CA_PATH || '').trim();
  let ca: string | undefined;
  if (caPath) {
    const resolvedCa = path.resolve(caPath);
    if (!fs.existsSync(resolvedCa)) {
      throw new Error(`Configured PGSSL_CA_PATH file was not found (${path.basename(resolvedCa)}).`);
    }
    ca = fs.readFileSync(resolvedCa, 'utf8');
  }
  const rejectUnauthorized =
    mode === 'verify-ca' ||
    mode === 'verify-full' ||
    process.env.PGSSL_REJECT_UNAUTHORIZED === 'true' ||
    Boolean(ca);
  return {
    ssl: ca ? { rejectUnauthorized, ca } : { rejectUnauthorized },
    sslEnabled: true,
  };
}

export function isDatabaseConnectionError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = String((err as { code?: unknown }).code || '').toUpperCase();
  const msg = String((err as { message?: unknown }).message || '').toLowerCase();
  const connCodes = new Set([
    'ECONNREFUSED',
    'ETIMEDOUT',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ECONNRESET',
    'EHOSTUNREACH',
    '57P01',
    '57P02',
    '57P03',
    '08000',
    '08001',
    '08003',
    '08004',
    '08006',
  ]);
  if (connCodes.has(code)) return true;
  return (
    msg.includes('connection terminated') ||
    msg.includes('connection timeout') ||
    msg.includes('timeout exceeded') ||
    msg.includes('aurora') ||
    msg.includes('database temporarily unavailable')
  );
}

export function classifyPostgresError(err: unknown, cluster: RdsClusterMetadata): string {
  const code = String((err as { code?: unknown } | undefined)?.code || '').toUpperCase();
  const rawMessage = err instanceof Error ? err.message : String(err || 'Unknown database error');
  const lower = rawMessage.toLowerCase();

  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return `Could not resolve Aurora writer endpoint host for cluster "${cluster.clusterIdentifier}" (${cluster.awsRegion}). Verify DATABASE_URL/PGHOST uses the cluster writer endpoint and App Runner VPC DNS resolution is enabled.`;
  }
  if (code === 'ETIMEDOUT' || code === 'EHOSTUNREACH' || lower.includes('timeout')) {
    return `Timed out reaching Aurora cluster "${cluster.clusterIdentifier}" on port 5432. Check that App Runner has a VPC Connector in the same VPC as the cluster and the database Security Group allows inbound TCP 5432 from the VPC Connector Security Group.`;
  }
  if (code === 'ECONNREFUSED') {
    return `Connection refused by Aurora cluster "${cluster.clusterIdentifier}" on port 5432. Confirm the cluster status is Available, port 5432 is open, and the writer endpoint is correct.`;
  }
  if (code === '28P01') {
    return `Authentication failed for Aurora cluster "${cluster.clusterIdentifier}". Verify the database username and password in DATABASE_URL (URL-encode special characters like @, #, /, or %).`;
  }
  if (code === '28000') {
    return `Database access policy rejected the connection to "${cluster.clusterIdentifier}". Check pg_hba/RDS SSL settings (PGSSLMODE=require) and user login privileges.`;
  }
  if (code === '3D000') {
    return `Target database name does not exist on Aurora cluster "${cluster.clusterIdentifier}". Check the database name in DATABASE_URL or PGDATABASE (often "postgres" on a new cluster).`;
  }
  if (code === '57P03' || lower.includes('resuming')) {
    return `Aurora cluster "${cluster.clusterIdentifier}" is currently starting or resuming from pause. Retry in a few seconds.`;
  }
  if (
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    lower.includes('certificate') ||
    lower.includes('ssl')
  ) {
    return `TLS/SSL verification failed connecting to Aurora cluster "${cluster.clusterIdentifier}". Mount the AWS RDS global CA bundle via PGSSL_CA_PATH or set PGSSLMODE=require with PGSSL_REJECT_UNAUTHORIZED=false for managed testing.`;
  }
  if (rawMessage.includes('DATABASE_URL is')) {
    return rawMessage;
  }
  return `Unable to connect to Aurora cluster "${cluster.clusterIdentifier}" (${code || 'DB_ERROR'}). Check App Runner VPC Connector, Security Group rules (TCP 5432), and server secret DATABASE_URL.`;
}

export function resolveCollectionTarget(collectionPath: string): ParsedCollectionTarget {
  const clean = collectionPath.replace(/^\/+|\/+$/g, '');
  const parts = clean.split('/');
  if (parts.length === 1) {
    const table = COLLECTION_TABLE_MAP[parts[0]];
    if (!table) {
      throw new Error(`Unsupported collection path: ${collectionPath}`);
    }
    return { table };
  }
  if (parts.length === 3 && parts[0] === 'orders' && parts[2] === 'items') {
    const orderId = parts[1];
    if (!orderId || !VALID_DOC_ID_RE.test(orderId)) {
      throw new Error('Invalid order ID in subcollection path.');
    }
    return { table: 'order_items', parentOrderId: orderId };
  }
  throw new Error(`Unsupported collection path: ${collectionPath}`);
}

export function resolveDocTarget(docPath: string): ParsedCollectionTarget & { docId: string } {
  const clean = docPath.replace(/^\/+|\/+$/g, '');
  const parts = clean.split('/');
  if (parts.length === 2) {
    const { table } = resolveCollectionTarget(parts[0]);
    const docId = parts[1];
    if (!docId || !VALID_DOC_ID_RE.test(docId)) {
      throw new Error(`Invalid document ID: ${docId}`);
    }
    return { table, docId };
  }
  if (parts.length === 4 && parts[0] === 'orders' && parts[2] === 'items') {
    const orderId = parts[1];
    const lineId = parts[3];
    if (!orderId || !VALID_DOC_ID_RE.test(orderId) || !lineId || !VALID_DOC_ID_RE.test(lineId)) {
      throw new Error('Invalid order line item document path.');
    }
    return { table: 'order_items', parentOrderId: orderId, docId: lineId };
  }
  throw new Error(`Unsupported document path: ${docPath}`);
}

function resolveTimestamps(value: unknown, nowIso: string): unknown {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((item) => resolveTimestamps(item, nowIso));
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (obj.__awsTimestamp === true) {
      return nowIso;
    }
    if (typeof obj.__awsIncrement === 'number' && Number.isFinite(obj.__awsIncrement)) {
      return obj;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v !== undefined) {
        out[k] = resolveTimestamps(v, nowIso);
      }
    }
    return out;
  }
  return value;
}

function applyIncrements(
  existing: Record<string, unknown> | null,
  incoming: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(incoming)) {
    if (
      v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      typeof (v as Record<string, unknown>).__awsIncrement === 'number'
    ) {
      const prevNum = Number(existing?.[k] ?? 0);
      out[k] = (Number.isFinite(prevNum) ? prevNum : 0) + Number((v as Record<string, unknown>).__awsIncrement);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function readComparableField(rec: StoredRecord, field: string): unknown {
  if (field === '__name__' || field === 'id') return rec.id;
  return rec.data[field];
}

function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === undefined || a === null) return -1;
  if (b === undefined || b === null) return 1;
  if (typeof a === 'number' && typeof b === 'number') {
    return a < b ? -1 : 1;
  }
  if (typeof a === 'boolean' && typeof b === 'boolean') {
    return a === b ? 0 : a ? 1 : -1;
  }
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function matchesFilter(rec: StoredRecord, filter: DbWhereFilter): boolean {
  if (!VALID_FIELD_RE.test(filter.field) && filter.field !== '__name__') {
    throw new Error(`Invalid filter field: ${filter.field}`);
  }
  const actual = readComparableField(rec, filter.field);
  switch (filter.op) {
    case '==':
      return actual === filter.value;
    case '!=':
      return actual !== filter.value;
    case '<':
      return actual !== undefined && actual !== null && compareValues(actual, filter.value) < 0;
    case '<=':
      return actual !== undefined && actual !== null && compareValues(actual, filter.value) <= 0;
    case '>':
      return actual !== undefined && actual !== null && compareValues(actual, filter.value) > 0;
    case '>=':
      return actual !== undefined && actual !== null && compareValues(actual, filter.value) >= 0;
    case 'in': {
      if (!Array.isArray(filter.value)) return false;
      return filter.value.includes(actual);
    }
    case 'array-contains': {
      if (!Array.isArray(actual)) return false;
      return actual.includes(filter.value);
    }
    default:
      throw new Error(`Unsupported filter operator: ${String(filter.op)}`);
  }
}

function sortAndPaginate(records: StoredRecord[], params: DbQueryParams): StoredRecord[] {
  let list = records;

  if (params.where && params.where.length > 0) {
    list = list.filter((rec) => params.where!.every((f) => matchesFilter(rec, f)));
  }

  const orderList = params.orderBy || [];
  for (const ord of orderList) {
    if (!VALID_FIELD_RE.test(ord.field) && ord.field !== '__name__') {
      throw new Error(`Invalid orderBy field: ${ord.field}`);
    }
  }

  if (orderList.length > 0) {
    list = [...list].sort((a, b) => {
      for (const ord of orderList) {
        const cmp = compareValues(
          readComparableField(a, ord.field),
          readComparableField(b, ord.field)
        );
        if (cmp !== 0) {
          return ord.direction === 'desc' ? -cmp : cmp;
        }
      }
      return compareValues(a.id, b.id);
    });
  } else {
    list = [...list].sort((a, b) => compareValues(a.id, b.id));
  }

  if (params.startAfterValues && params.startAfterValues.length > 0 && orderList.length > 0) {
    const cursorVals = params.startAfterValues;
    list = list.filter((rec) => {
      for (let i = 0; i < orderList.length && i < cursorVals.length; i += 1) {
        const ord = orderList[i];
        const cmp = compareValues(readComparableField(rec, ord.field), cursorVals[i]);
        if (cmp !== 0) {
          return ord.direction === 'desc' ? cmp < 0 : cmp > 0;
        }
      }
      return false;
    });
  }

  if (typeof params.limit === 'number' && params.limit > 0) {
    list = list.slice(0, Math.min(5000, Math.floor(params.limit)));
  }

  return list;
}

export class AwsDatabaseService {
  private pool: Pool | null = null;
  private mode: 'aws-rds-postgresql' | 'local-preview-fallback' = 'local-preview-fallback';
  private localStorePath: string;
  private localData: {
    tables: Record<string, Record<string, Record<string, unknown>>>;
    portalStore: Record<string, unknown> | null;
    authSecurity: {
      securityStatus: Record<string, UserSecurityStatusRecord>;
      otpSessions: Record<string, AuthOtpSessionRecord>;
      recoveryRequests: Record<string, PasswordRecoveryRequestRecord>;
      pendingSignups: Record<string, AuthPendingSignupRecord>;
      methodChanges: Record<string, AuthMethodChangeRequestRecord>;
      authAuditLogs: AuthAuditLogRecord[];
    };
    outstanding?: Record<string, unknown>;
  } = {
    tables: {},
    portalStore: null,
    authSecurity: {
      securityStatus: {},
      otpSessions: {},
      recoveryRequests: {},
      pendingSignups: {},
      methodChanges: {},
      authAuditLogs: [],
    },
    outstanding: undefined,
  };
  private initialized = false;
  private portalSaveChain: Promise<void> = Promise.resolve();
  private baseDir: string;
  private clusterMeta: RdsClusterMetadata;
  private sslEnabled = false;
  private schemaReady = false;
  private tableCount = 0;
  private serverVersion: string | undefined;
  private lastHealthCache: { at: number; value: DbHealthStatus } | null = null;

  constructor(baseDir: string) {
    this.baseDir = baseDir;
    this.clusterMeta = parseRdsClusterArn();
    const configuredDataDir = (process.env.AWS_LOCAL_DATA_DIR || '').trim();
    const dir = configuredDataDir
      ? path.resolve(configuredDataDir)
      : path.resolve(baseDir, '.aws-dev-data');
    this.localStorePath = path.join(dir, 'aws-store.json');
  }

  getMode(): 'aws-rds-postgresql' | 'local-preview-fallback' {
    return this.mode;
  }

  getClusterMetadata(): RdsClusterMetadata {
    return this.clusterMeta;
  }

  private resolveSchemaSql(): string {
    const candidateSchemaPaths = [
      path.resolve(this.baseDir, 'server', 'awsSchema.sql'),
      path.resolve(path.dirname(this.localStorePath), '..', 'server', 'awsSchema.sql'),
      path.resolve(process.cwd(), 'server', 'awsSchema.sql'),
    ];
    for (const candidatePath of candidateSchemaPaths) {
      if (fs.existsSync(candidatePath)) {
        return fs.readFileSync(candidatePath, 'utf8');
      }
    }
    throw new Error('Missing server/awsSchema.sql for Amazon Aurora PostgreSQL initialization.');
  }

  private async verifySchemaTables(client: PoolClient): Promise<{ tableCount: number; missing: string[] }> {
    const res = await client.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
      [REQUIRED_TABLES]
    );
    const present = new Set(res.rows.map((r) => r.table_name));
    const missing = REQUIRED_TABLES.filter((t) => !present.has(t));
    return { tableCount: present.size, missing };
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    const strictRequired = isStrictRdsRequired();

    if (isPostgresConfigured()) {
      const connectionString = (process.env.DATABASE_URL || '').trim();
      const pgHost = (process.env.PGHOST || '').trim();
      const maxAttempts = Math.min(8, Math.max(1, Number(process.env.DB_STARTUP_MAX_RETRIES || 4)));
      const baseDelayMs = Math.min(10_000, Math.max(250, Number(process.env.DB_STARTUP_RETRY_DELAY_MS || 1500)));

      let lastErr: unknown = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        let candidatePool: Pool | null = null;
        try {
          const { ssl, sslEnabled } = buildSslConfig();
          const poolMax = Math.min(50, Math.max(2, Number(process.env.PGPOOL_MAX || 15)));
          const connectTimeoutMs = Math.min(30_000, Math.max(2_000, Number(process.env.PGCONNECT_TIMEOUT_MS || 8_000)));

          if (connectionString) {
            const check = validatePostgresConnectionString(connectionString);
            if (!check.ok) {
              throw new Error(check.reason);
            }
            candidatePool = new PgPool({
              connectionString: check.url,
              max: poolMax,
              idleTimeoutMillis: 30_000,
              connectionTimeoutMillis: connectTimeoutMs,
              ssl,
            });
          } else {
            const portNum = Number(process.env.PGPORT || 5432);
            candidatePool = new PgPool({
              host: pgHost,
              port: Number.isFinite(portNum) && portNum > 0 ? portNum : 5432,
              database: process.env.PGDATABASE || 'uconnect',
              user: process.env.PGUSER,
              password: process.env.PGPASSWORD,
              max: poolMax,
              idleTimeoutMillis: 30_000,
              connectionTimeoutMillis: connectTimeoutMs,
              ssl,
            });
          }

          const schemaSql = this.resolveSchemaSql();
          const client = await candidatePool.connect();
          try {
            const verRes = await client.query<{ server_version: string }>('SHOW server_version');
            const versionStr = String(verRes.rows[0]?.server_version || '').trim();
            await client.query(schemaSql);
            const { tableCount, missing } = await this.verifySchemaTables(client);
            if (missing.length > 0) {
              throw new Error(`Schema verification incomplete — missing tables: ${missing.join(', ')}`);
            }
            this.serverVersion = versionStr || undefined;
            this.tableCount = tableCount;
            this.schemaReady = true;
          } finally {
            client.release();
          }

          this.pool = candidatePool;
          this.sslEnabled = sslEnabled;
          this.mode = 'aws-rds-postgresql';
          this.initialized = true;
          this.lastHealthCache = null;
          console.log(
            `[AWS DB] Connected to Aurora PostgreSQL cluster="${this.clusterMeta.clusterIdentifier}" region="${this.clusterMeta.awsRegion}" ssl=${sslEnabled ? 'on' : 'off'} tables=${this.tableCount}/${REQUIRED_TABLES.length}${this.serverVersion ? ` pg=${this.serverVersion}` : ''}.`
          );
          return;
        } catch (err) {
          lastErr = err;
          if (candidatePool) {
            await candidatePool.end().catch(() => undefined);
          }
          const isConfigError =
            err instanceof Error &&
            (err.message.includes('DATABASE_URL is') ||
              err.message.includes('PGSSL_CA_PATH') ||
              err.message.includes('Missing server/awsSchema.sql'));
          const code = String((err as { code?: unknown } | undefined)?.code || '').toUpperCase();
          const nonRetryableCode = code === '28P01' || code === '3D000';
          if (attempt < maxAttempts && !isConfigError && !nonRetryableCode) {
            const delay = Math.round(baseDelayMs * Math.pow(1.6, attempt - 1));
            console.warn(
              `[AWS DB] Startup connection attempt ${attempt}/${maxAttempts} to cluster="${this.clusterMeta.clusterIdentifier}" failed (${code || 'RETRYABLE'}). Retrying in ${delay}ms...`
            );
            await new Promise((r) => setTimeout(r, delay));
            continue;
          }
          break;
        }
      }

      const diagnosis = classifyPostgresError(lastErr, this.clusterMeta);
      this.pool = null;
      this.schemaReady = false;
      if (strictRequired) {
        throw new Error(diagnosis);
      }
      console.warn(`[AWS DB] ${diagnosis} Falling back to local preview storage.`);
    } else if (strictRequired) {
      throw new Error(
        `Aurora PostgreSQL credentials are not configured for cluster "${this.clusterMeta.clusterIdentifier}" (${this.clusterMeta.awsRegion}). Set DATABASE_URL (or PGHOST/PGPORT/PGDATABASE/PGUSER/PGPASSWORD) as a server-side secret environment variable in AWS App Runner before starting in production.`
      );
    }

    // Local preview persistence when DATABASE_URL is not configured or unreachable in preview
    this.loadLocalStore();
    this.mode = 'local-preview-fallback';
    this.schemaReady = true;
    this.tableCount = REQUIRED_TABLES.length;
    this.sslEnabled = false;
    this.initialized = true;
    console.log(
      `[AWS DB] DATABASE_URL not set — running local AWS-compatible preview storage at ${this.localStorePath}.`
    );
  }

  async checkHealth(forceFresh = false): Promise<DbHealthStatus> {
    if (!forceFresh && this.lastHealthCache && Date.now() - this.lastHealthCache.at < 5_000) {
      return this.lastHealthCache.value;
    }

    const baseMeta = {
      clusterIdentifier: this.clusterMeta.clusterIdentifier,
      awsRegion: this.clusterMeta.awsRegion,
      awsAccountId: this.clusterMeta.awsAccountId,
      sslEnabled: this.sslEnabled,
      tableCount: this.tableCount,
      schemaReady: this.schemaReady,
      ...(this.serverVersion ? { serverVersion: this.serverVersion } : {}),
    };

    if (this.mode === 'aws-rds-postgresql') {
      if (!this.pool) {
        const value: DbHealthStatus = {
          status: 'degraded',
          connected: false,
          database: 'aws-rds-postgresql',
          engine: 'aurora-postgresql',
          latencyMs: 0,
          error: `Aurora cluster "${this.clusterMeta.clusterIdentifier}" connection pool is unavailable.`,
          ...baseMeta,
        };
        this.lastHealthCache = { at: Date.now(), value };
        return value;
      }

      const start = Date.now();
      try {
        await this.pool.query('SELECT 1');
        const value: DbHealthStatus = {
          status: 'ok',
          connected: true,
          database: 'aws-rds-postgresql',
          engine: 'aurora-postgresql',
          latencyMs: Date.now() - start,
          ...baseMeta,
        };
        this.lastHealthCache = { at: Date.now(), value };
        return value;
      } catch (err) {
        const value: DbHealthStatus = {
          status: 'degraded',
          connected: false,
          database: 'aws-rds-postgresql',
          engine: 'aurora-postgresql',
          latencyMs: Date.now() - start,
          error: classifyPostgresError(err, this.clusterMeta),
          ...baseMeta,
        };
        this.lastHealthCache = { at: Date.now(), value };
        return value;
      }
    }

    const value: DbHealthStatus = {
      status: 'ok',
      connected: true,
      database: 'local-preview-fallback',
      engine: 'local-preview',
      latencyMs: 0,
      ...baseMeta,
    };
    this.lastHealthCache = { at: Date.now(), value };
    return value;
  }

  async close(): Promise<void> {
    if (this.pool) {
      await this.pool.end().catch(() => undefined);
      this.pool = null;
    }
  }

  private switchToTmpStorePathIfNeeded(err: unknown): boolean {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'EACCES' && code !== 'EPERM' && code !== 'EROFS') return false;
    const fallbackPath = path.join(os.tmpdir(), 'uconnect-aws-data', 'aws-store.json');
    if (this.localStorePath === fallbackPath) return false;
    this.localStorePath = fallbackPath;
    return true;
  }

  private loadLocalStore() {
    try {
      const dir = path.dirname(this.localStorePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      if (fs.existsSync(this.localStorePath)) {
        const raw = fs.readFileSync(this.localStorePath, 'utf8');
        const parsed = JSON.parse(raw) as {
          tables?: Record<string, Record<string, Record<string, unknown>>>;
          portalStore?: Record<string, unknown> | null;
          authSecurity?: {
            securityStatus?: Record<string, UserSecurityStatusRecord>;
            otpSessions?: Record<string, AuthOtpSessionRecord>;
            recoveryRequests?: Record<string, PasswordRecoveryRequestRecord>;
            pendingSignups?: Record<string, AuthPendingSignupRecord>;
            methodChanges?: Record<string, AuthMethodChangeRequestRecord>;
            authAuditLogs?: AuthAuditLogRecord[];
          };
          outstanding?: Record<string, unknown>;
        };
        this.localData = {
          tables: parsed.tables || {},
          portalStore: parsed.portalStore || null,
          authSecurity: {
            securityStatus: parsed.authSecurity?.securityStatus || {},
            otpSessions: parsed.authSecurity?.otpSessions || {},
            recoveryRequests: parsed.authSecurity?.recoveryRequests || {},
            pendingSignups: parsed.authSecurity?.pendingSignups || {},
            methodChanges: parsed.authSecurity?.methodChanges || {},
            authAuditLogs: Array.isArray(parsed.authSecurity?.authAuditLogs)
              ? parsed.authSecurity.authAuditLogs
              : [],
          },
          outstanding: parsed.outstanding || undefined,
        };
      }
    } catch (err) {
      if (this.switchToTmpStorePathIfNeeded(err)) {
        this.loadLocalStore();
        return;
      }
      console.error('Failed to read local AWS store, starting clean:', err);
      this.localData = {
        tables: {},
        portalStore: null,
        authSecurity: {
          securityStatus: {},
          otpSessions: {},
          recoveryRequests: {},
          pendingSignups: {},
          methodChanges: {},
          authAuditLogs: [],
        },
        outstanding: undefined,
      };
    }
  }

  private saveLocalStore() {
    try {
      const dir = path.dirname(this.localStorePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const tmpPath = `${this.localStorePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(this.localData, null, 2), 'utf8');
      fs.renameSync(tmpPath, this.localStorePath);
    } catch (err) {
      if (this.switchToTmpStorePathIfNeeded(err)) {
        this.saveLocalStore();
        return;
      }
      throw err;
    }
  }

  private localBucketKey(target: ParsedCollectionTarget): string {
    return target.parentOrderId ? `${target.table}:${target.parentOrderId}` : target.table;
  }

  private async pgReadTableRows(
    client: Pool | PoolClient,
    target: ParsedCollectionTarget
  ): Promise<StoredRecord[]> {
    if (target.table === 'order_items') {
      const res = await client.query<{ id: string; data: Record<string, unknown> }>(
        'SELECT id, data FROM order_items WHERE order_id = $1',
        [target.parentOrderId]
      );
      return res.rows.map((r) => ({ id: r.id, data: r.data }));
    }
    const res = await client.query<{ id: string; data: Record<string, unknown> }>(
      `SELECT id, data FROM ${target.table}`
    );
    return res.rows.map((r) => ({ id: r.id, data: r.data }));
  }

  private async pgGetDoc(
    client: Pool | PoolClient,
    target: ParsedCollectionTarget & { docId: string },
    forUpdate = false
  ): Promise<StoredRecord | null> {
    const lockClause = forUpdate ? ' FOR UPDATE' : '';
    if (target.table === 'order_items') {
      const res = await client.query<{ id: string; data: Record<string, unknown> }>(
        `SELECT id, data FROM order_items WHERE order_id = $1 AND id = $2${lockClause}`,
        [target.parentOrderId, target.docId]
      );
      return res.rows[0] ? { id: res.rows[0].id, data: res.rows[0].data } : null;
    }
    const res = await client.query<{ id: string; data: Record<string, unknown> }>(
      `SELECT id, data FROM ${target.table} WHERE id = $1${lockClause}`,
      [target.docId]
    );
    return res.rows[0] ? { id: res.rows[0].id, data: res.rows[0].data } : null;
  }

  private async pgUpsertDoc(
    client: Pool | PoolClient,
    target: ParsedCollectionTarget & { docId: string },
    data: Record<string, unknown>
  ): Promise<void> {
    const payload = JSON.stringify(data);
    switch (target.table) {
      case 'users': {
        const requestedAuthMethod: PrimaryAuthMethod =
          data.authMethod === 'AUTHENTICATOR' ? 'AUTHENTICATOR' : 'EMAIL';
        const usernameVal = String(data.username || '').trim();
        await client.query(
          `INSERT INTO users (id, email, username, display_name, role, account_status, two_factor_verified, auth_method, password_hash, data, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, NOW())
           ON CONFLICT (id) DO UPDATE SET
             email = EXCLUDED.email,
             username = CASE WHEN EXCLUDED.username <> '' THEN EXCLUDED.username ELSE users.username END,
             display_name = EXCLUDED.display_name,
             role = EXCLUDED.role,
             account_status = EXCLUDED.account_status,
             two_factor_verified = EXCLUDED.two_factor_verified,
             password_hash = CASE WHEN EXCLUDED.password_hash <> '' THEN EXCLUDED.password_hash ELSE users.password_hash END,
             data = jsonb_set(EXCLUDED.data, '{authMethod}', to_jsonb(users.auth_method), true),
             updated_at = NOW()`,
          [
            target.docId,
            String(data.email || '').toLowerCase(),
            usernameVal,
            String(data.displayName || ''),
            String(data.role || 'viewer'),
            String(data.accountStatus || 'active'),
            Boolean(data.twoFactorVerified),
            requestedAuthMethod,
            String(data.passwordHash || ''),
            payload,
          ]
        );
        return;
      }
      case 'item_master':
        await client.query(
          `INSERT INTO item_master (id, item_code, item_series, is_active, data, updated_at)
           VALUES ($1, $2, $3, $4, $5::jsonb, NOW())
           ON CONFLICT (id) DO UPDATE SET
             item_code = EXCLUDED.item_code,
             item_series = EXCLUDED.item_series,
             is_active = EXCLUDED.is_active,
             data = EXCLUDED.data,
             updated_at = NOW()`,
          [
            target.docId,
            String(data.itemCode || target.docId),
            String(data.itemSeries || ''),
            data.isActive !== false,
            payload,
          ]
        );
        return;
      case 'item_code_conversions':
        await client.query(
          `INSERT INTO item_code_conversions (id, other_item_code, ultra_item_code, item_series, is_active, data, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, NOW())
           ON CONFLICT (id) DO UPDATE SET
             other_item_code = EXCLUDED.other_item_code,
             ultra_item_code = EXCLUDED.ultra_item_code,
             item_series = EXCLUDED.item_series,
             is_active = EXCLUDED.is_active,
             data = EXCLUDED.data,
             updated_at = NOW()`,
          [
            target.docId,
            String(data.otherItemCode || ''),
            String(data.ultraItemCode || ''),
            String(data.itemSeries || ''),
            data.isActive !== false,
            payload,
          ]
        );
        return;
      case 'customer_master':
        await client.query(
          `INSERT INTO customer_master (id, customer_code, region, created_by, is_active, data, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, NOW())
           ON CONFLICT (id) DO UPDATE SET
             customer_code = EXCLUDED.customer_code,
             region = EXCLUDED.region,
             created_by = EXCLUDED.created_by,
             is_active = EXCLUDED.is_active,
             data = EXCLUDED.data,
             updated_at = NOW()`,
          [
            target.docId,
            String(data.customerCode || target.docId),
            String(data.region || ''),
            String(data.createdBy || ''),
            data.isActive !== false,
            payload,
          ]
        );
        return;
      case 'series_counters':
        await client.query(
          `INSERT INTO series_counters (id, series_code, last_number, year, data, updated_at)
           VALUES ($1, $2, $3, $4, $5::jsonb, NOW())
           ON CONFLICT (id) DO UPDATE SET
             series_code = EXCLUDED.series_code,
             last_number = EXCLUDED.last_number,
             year = EXCLUDED.year,
             data = EXCLUDED.data,
             updated_at = NOW()`,
          [
            target.docId,
            String(data.seriesCode || target.docId),
            Number(data.lastNumber || 0),
            Number(data.year || new Date().getFullYear()),
            payload,
          ]
        );
        return;
      case 'orders':
        await client.query(
          `INSERT INTO orders (id, order_number, series, status, created_by, customer_code, data, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, NOW())
           ON CONFLICT (id) DO UPDATE SET
             order_number = EXCLUDED.order_number,
             series = EXCLUDED.series,
             status = EXCLUDED.status,
             created_by = EXCLUDED.created_by,
             customer_code = EXCLUDED.customer_code,
             data = EXCLUDED.data,
             updated_at = NOW()`,
          [
            target.docId,
            String(data.orderNumber || ''),
            String(data.series || ''),
            String(data.status || 'draft'),
            String(data.createdBy || ''),
            String(data.customerCode || ''),
            payload,
          ]
        );
        return;
      case 'order_items':
        await client.query(
          `INSERT INTO order_items (order_id, id, line_number, item_code, data, updated_at)
           VALUES ($1, $2, $3, $4, $5::jsonb, NOW())
           ON CONFLICT (order_id, id) DO UPDATE SET
             line_number = EXCLUDED.line_number,
             item_code = EXCLUDED.item_code,
             data = EXCLUDED.data,
             updated_at = NOW()`,
          [
            target.parentOrderId,
            target.docId,
            Number(data.lineNumber || 0),
            String(data.itemCode || ''),
            payload,
          ]
        );
        return;
      case 'stock_balances':
        await client.query(
          `INSERT INTO stock_balances (id, item_code, data, updated_at)
           VALUES ($1, $2, $3::jsonb, NOW())
           ON CONFLICT (id) DO UPDATE SET
             item_code = EXCLUDED.item_code,
             data = EXCLUDED.data,
             updated_at = NOW()`,
          [target.docId, String(data.itemCode || target.docId), payload]
        );
        return;
      case 'stock_items':
        await client.query(
          `INSERT INTO stock_items (id, grade, normalized_name, linked_item_code, data, updated_at)
           VALUES ($1, $2, $3, $4, $5::jsonb, NOW())
           ON CONFLICT (id) DO UPDATE SET
             grade = EXCLUDED.grade,
             normalized_name = EXCLUDED.normalized_name,
             linked_item_code = EXCLUDED.linked_item_code,
             data = EXCLUDED.data,
             updated_at = NOW()`,
          [
            target.docId,
            String(data.grade || ''),
            String(data.normalizedName || ''),
            String(data.linkedItemCode || ''),
            payload,
          ]
        );
        return;
      case 'stock_movements':
        await client.query(
          `INSERT INTO stock_movements (id, item_code, movement_type, data, updated_at)
           VALUES ($1, $2, $3, $4::jsonb, NOW())
           ON CONFLICT (id) DO UPDATE SET
             item_code = EXCLUDED.item_code,
             movement_type = EXCLUDED.movement_type,
             data = EXCLUDED.data,
             updated_at = NOW()`,
          [target.docId, String(data.itemCode || ''), String(data.movementType || ''), payload]
        );
        return;
      case 'stock_upload_history':
        await client.query(
          `INSERT INTO stock_upload_history (id, upload_ref_number, grade, data, updated_at)
           VALUES ($1, $2, $3, $4::jsonb, NOW())
           ON CONFLICT (id) DO UPDATE SET
             upload_ref_number = EXCLUDED.upload_ref_number,
             grade = EXCLUDED.grade,
             data = EXCLUDED.data,
             updated_at = NOW()`,
          [target.docId, String(data.uploadRefNumber || ''), String(data.grade || ''), payload]
        );
        return;
      case 'audit_logs':
        await client.query(
          `INSERT INTO audit_logs (id, actor_uid, action, target_type, target_id, data, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, NOW())
           ON CONFLICT (id) DO UPDATE SET
             actor_uid = EXCLUDED.actor_uid,
             action = EXCLUDED.action,
             target_type = EXCLUDED.target_type,
             target_id = EXCLUDED.target_id,
             data = EXCLUDED.data,
             updated_at = NOW()`,
          [
            target.docId,
            String(data.actorUid || ''),
            String(data.action || ''),
            String(data.targetType || ''),
            String(data.targetId || ''),
            payload,
          ]
        );
        return;
      case 'item_import_history':
      case 'item_conversion_import_history':
      case 'customer_import_history':
        await client.query(
          `INSERT INTO ${target.table} (id, import_ref_number, data, updated_at)
           VALUES ($1, $2, $3::jsonb, NOW())
           ON CONFLICT (id) DO UPDATE SET
             import_ref_number = EXCLUDED.import_ref_number,
             data = EXCLUDED.data,
             updated_at = NOW()`,
          [target.docId, String(data.importRefNumber || ''), payload]
        );
        return;
      case 'health_checks':
        await client.query(
          `INSERT INTO health_checks (id, data, updated_at)
           VALUES ($1, $2::jsonb, NOW())
           ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
          [target.docId, payload]
        );
        return;
      default:
        throw new Error(`Unsupported table upsert: ${target.table}`);
    }
  }

  private async pgDeleteDoc(
    client: Pool | PoolClient,
    target: ParsedCollectionTarget & { docId: string }
  ): Promise<void> {
    if (target.table === 'order_items') {
      await client.query('DELETE FROM order_items WHERE order_id = $1 AND id = $2', [
        target.parentOrderId,
        target.docId,
      ]);
      return;
    }
    await client.query(`DELETE FROM ${target.table} WHERE id = $1`, [target.docId]);
  }

  async getDoc(docPath: string): Promise<StoredRecord | null> {
    await this.init();
    const target = resolveDocTarget(docPath);
    if (this.pool) {
      return this.pgGetDoc(this.pool, target);
    }
    const bucket = this.localData.tables[this.localBucketKey(target)] || {};
    const existing = bucket[target.docId];
    return existing ? { id: target.docId, data: { ...existing } } : null;
  }

  private mapLocalUserCredential(id: string, rawData: Record<string, unknown>): UserAuthCredentialRecord {
    const authMethod: PrimaryAuthMethod =
      rawData.authMethod === 'AUTHENTICATOR' ? 'AUTHENTICATOR' : 'EMAIL';
    const hashes = Array.isArray(rawData.recoveryCodesHashes)
      ? rawData.recoveryCodesHashes.map((h) => String(h || '')).filter(Boolean)
      : [];
    return {
      id,
      data: { ...rawData, authMethod },
      passwordHash: String(rawData.passwordHash || ''),
      authMethod,
      totpSecretEnc: typeof rawData.totpSecretEnc === 'string' && rawData.totpSecretEnc ? rawData.totpSecretEnc : null,
      recoveryCodesHashes: hashes,
      username: String(rawData.username || ''),
    };
  }

  private mapPgUserCredential(row: {
    id: string;
    data: Record<string, unknown>;
    password_hash: string;
    auth_method?: string;
    totp_secret_enc?: string | null;
    recovery_codes_hashes?: unknown;
    username?: string;
  }): UserAuthCredentialRecord {
    const authMethod: PrimaryAuthMethod =
      row.auth_method === 'AUTHENTICATOR' || row.data?.authMethod === 'AUTHENTICATOR'
        ? 'AUTHENTICATOR'
        : 'EMAIL';
    const hashesRaw = Array.isArray(row.recovery_codes_hashes)
      ? row.recovery_codes_hashes
      : Array.isArray(row.data?.recoveryCodesHashes)
        ? row.data.recoveryCodesHashes
        : [];
    return {
      id: row.id,
      data: { ...row.data, authMethod },
      passwordHash: row.password_hash || String(row.data?.passwordHash || ''),
      authMethod,
      totpSecretEnc:
        row.totp_secret_enc ||
        (typeof row.data?.totpSecretEnc === 'string' && row.data.totpSecretEnc ? row.data.totpSecretEnc : null),
      recoveryCodesHashes: hashesRaw.map((h) => String(h || '')).filter(Boolean),
      username: row.username || String(row.data?.username || ''),
    };
  }

  async getUserCredentialById(uid: string): Promise<UserAuthCredentialRecord | null> {
    await this.init();
    const cleanUid = uid.trim();
    if (!cleanUid) return null;
    if (this.pool) {
      const res = await this.pool.query<{
        id: string;
        data: Record<string, unknown>;
        password_hash: string;
        auth_method: string;
        totp_secret_enc: string | null;
        recovery_codes_hashes: unknown;
        username: string;
      }>(
        `SELECT id, data, password_hash, auth_method, totp_secret_enc, recovery_codes_hashes, username
         FROM users
         WHERE id = $1
         LIMIT 1`,
        [cleanUid]
      );
      return res.rows[0] ? this.mapPgUserCredential(res.rows[0]) : null;
    }
    const existing = this.localData.tables.users?.[cleanUid];
    return existing ? this.mapLocalUserCredential(cleanUid, existing) : null;
  }

  async isUsernameTaken(username: string, excludeUid?: string): Promise<boolean> {
    await this.init();
    const clean = username.trim().toLowerCase();
    if (!clean) return false;
    if (this.pool) {
      const res = await this.pool.query<{ id: string }>(
        `SELECT id FROM users
         WHERE (LOWER(COALESCE(username, '')) = $1 OR LOWER(COALESCE(data->>'username', '')) = $1)
           AND ($2 = '' OR id <> $2)
         LIMIT 1`,
        [clean, excludeUid || '']
      );
      return (res.rowCount || 0) > 0;
    }
    const usersTable = this.localData.tables.users || {};
    for (const [id, data] of Object.entries(usersTable)) {
      if (excludeUid && id === excludeUid) continue;
      if (String(data.username || '').trim().toLowerCase() === clean) {
        return true;
      }
    }
    return false;
  }

  async getUserPasswordRecordByEmail(email: string): Promise<UserAuthCredentialRecord | null> {
    await this.init();
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail) return null;
    if (this.pool) {
      const res = await this.pool.query<{
        id: string;
        data: Record<string, unknown>;
        password_hash: string;
        auth_method: string;
        totp_secret_enc: string | null;
        recovery_codes_hashes: unknown;
        username: string;
      }>(
        `SELECT id, data, password_hash, auth_method, totp_secret_enc, recovery_codes_hashes, username
         FROM users
         WHERE LOWER(email) = $1
         ORDER BY
           (auth_method = 'AUTHENTICATOR' AND totp_secret_enc IS NOT NULL) DESC,
           (COALESCE(password_hash, '') LIKE 'scrypt$%') DESC,
           updated_at DESC
         LIMIT 1`,
        [cleanEmail]
      );
      return res.rows[0] ? this.mapPgUserCredential(res.rows[0]) : null;
    }
    const usersTable = this.localData.tables.users || {};
    let fallbackMatch: UserAuthCredentialRecord | null = null;
    for (const [id, data] of Object.entries(usersTable)) {
      if (String(data.email || '').trim().toLowerCase() === cleanEmail) {
        const candidate = this.mapLocalUserCredential(id, data);
        if (
          (candidate.authMethod === 'AUTHENTICATOR' && Boolean(candidate.totpSecretEnc)) ||
          candidate.passwordHash.startsWith('scrypt$')
        ) {
          return candidate;
        }
        if (!fallbackMatch) {
          fallbackMatch = candidate;
        }
      }
    }
    return fallbackMatch;
  }

  async setUserPasswordHash(uid: string, email: string, passwordHash: string, displayName?: string): Promise<void> {
    await this.init();
    const nowIso = new Date().toISOString();
    const existing = await this.getDoc(`users/${uid}`);
    if (this.pool) {
      if (existing) {
        await this.pool.query(
          'UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2',
          [passwordHash, uid]
        );
      } else {
        const initialProfile: Record<string, unknown> = {
          uid,
          email: email.toLowerCase(),
          displayName: displayName || email.split('@')[0],
          department: 'Management',
          phone: '',
          role: 'viewer',
          accountStatus: 'active',
          authMethod: 'EMAIL',
          twoFactorVerified: false,
          twoFactorMethod: 'email_otp',
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        await this.pool.query(
          `INSERT INTO users (id, email, username, display_name, role, account_status, two_factor_verified, auth_method, password_hash, data, created_at, updated_at)
           VALUES ($1, $2, '', $3, 'viewer', 'active', FALSE, 'EMAIL', $4, $5::jsonb, NOW(), NOW())
           ON CONFLICT (id) DO UPDATE SET password_hash = EXCLUDED.password_hash, updated_at = NOW()`,
          [uid, email.toLowerCase(), String(initialProfile.displayName), passwordHash, JSON.stringify(initialProfile)]
        );
      }
      return;
    }

    if (!this.localData.tables.users) this.localData.tables.users = {};
    const prev = this.localData.tables.users[uid] || {
      uid,
      email: email.toLowerCase(),
      displayName: displayName || email.split('@')[0],
      department: 'Management',
      phone: '',
      role: 'viewer',
      accountStatus: 'active',
      authMethod: 'EMAIL',
      twoFactorVerified: false,
      twoFactorMethod: 'email_otp',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.localData.tables.users[uid] = { ...prev, passwordHash };
    this.saveLocalStore();
  }

  async findUserByEmailOrUsername(identifier: string): Promise<UserAuthCredentialRecord | null> {
    await this.init();
    const clean = identifier.trim().toLowerCase();
    if (!clean) return null;

    if (clean.includes('@')) {
      return this.getUserPasswordRecordByEmail(clean);
    }

    if (this.pool) {
      const res = await this.pool.query<{
        id: string;
        data: Record<string, unknown>;
        password_hash: string;
        auth_method: string;
        totp_secret_enc: string | null;
        recovery_codes_hashes: unknown;
        username: string;
      }>(
        `SELECT id, data, password_hash, auth_method, totp_secret_enc, recovery_codes_hashes, username
         FROM users
         WHERE LOWER(COALESCE(username, '')) = $1
            OR LOWER(COALESCE(data->>'username', '')) = $1
            OR LOWER(COALESCE(data->>'employeeId', '')) = $1
            OR LOWER(display_name) = $1
            OR LOWER(SPLIT_PART(email, '@', 1)) = $1
         ORDER BY
           (auth_method = 'AUTHENTICATOR' AND totp_secret_enc IS NOT NULL) DESC,
           (COALESCE(password_hash, '') LIKE 'scrypt$%') DESC,
           updated_at DESC
         LIMIT 1`,
        [clean]
      );
      return res.rows[0] ? this.mapPgUserCredential(res.rows[0]) : null;
    }

    const usersTable = this.localData.tables.users || {};
    let fallback: UserAuthCredentialRecord | null = null;
    for (const [id, data] of Object.entries(usersTable)) {
      const emailLocal = String(data.email || '').trim().toLowerCase().split('@')[0] || '';
      const username = String(data.username || '').trim().toLowerCase();
      const employeeId = String(data.employeeId || '').trim().toLowerCase();
      const displayName = String(data.displayName || '').trim().toLowerCase();
      if (username === clean || employeeId === clean || displayName === clean || emailLocal === clean) {
        const candidate = this.mapLocalUserCredential(id, data);
        if (
          (candidate.authMethod === 'AUTHENTICATOR' && Boolean(candidate.totpSecretEnc)) ||
          candidate.passwordHash.startsWith('scrypt$')
        ) {
          return candidate;
        }
        if (!fallback) fallback = candidate;
      }
    }
    return fallback;
  }

  async getUserSecurityStatus(userId: string): Promise<UserSecurityStatusRecord> {
    await this.init();
    const nowIso = new Date().toISOString();
    if (this.pool) {
      const res = await this.pool.query<{
        user_id: string;
        failed_login_attempts: number;
        locked_until: Date | string | null;
        token_version: number;
        sessions_invalidated_at: Date | string | null;
        last_login_at: Date | string | null;
        last_password_changed_at: Date | string | null;
        updated_at: Date | string;
      }>('SELECT * FROM user_security_status WHERE user_id = $1', [userId]);
      const row = res.rows[0];
      if (!row) {
        return {
          userId,
          failedLoginAttempts: 0,
          lockedUntil: null,
          tokenVersion: 1,
          sessionsInvalidatedAt: null,
          lastLoginAt: null,
          lastPasswordChangedAt: null,
          updatedAt: nowIso,
        };
      }
      const toIso = (v: Date | string | null) =>
        v ? (v instanceof Date ? v.toISOString() : new Date(v).toISOString()) : null;
      return {
        userId: row.user_id,
        failedLoginAttempts: Number(row.failed_login_attempts || 0),
        lockedUntil: toIso(row.locked_until),
        tokenVersion: Math.max(1, Number(row.token_version || 1)),
        sessionsInvalidatedAt: toIso(row.sessions_invalidated_at),
        lastLoginAt: toIso(row.last_login_at),
        lastPasswordChangedAt: toIso(row.last_password_changed_at),
        updatedAt: toIso(row.updated_at) || nowIso,
      };
    }

    const existing = this.localData.authSecurity.securityStatus[userId];
    if (existing) return { ...existing };
    return {
      userId,
      failedLoginAttempts: 0,
      lockedUntil: null,
      tokenVersion: 1,
      sessionsInvalidatedAt: null,
      lastLoginAt: null,
      lastPasswordChangedAt: null,
      updatedAt: nowIso,
    };
  }

  async upsertUserSecurityStatus(
    userId: string,
    patch: Partial<{
      failedLoginAttempts: number;
      lockedUntil: string | null;
      tokenVersion: number;
      sessionsInvalidatedAt: string | null;
      lastLoginAt: string | null;
      lastPasswordChangedAt: string | null;
    }>
  ): Promise<UserSecurityStatusRecord> {
    await this.init();
    const current = await this.getUserSecurityStatus(userId);
    const nowIso = new Date().toISOString();
    const next: UserSecurityStatusRecord = {
      userId,
      failedLoginAttempts:
        patch.failedLoginAttempts !== undefined ? Math.max(0, patch.failedLoginAttempts) : current.failedLoginAttempts,
      lockedUntil: patch.lockedUntil !== undefined ? patch.lockedUntil : current.lockedUntil,
      tokenVersion:
        patch.tokenVersion !== undefined ? Math.max(1, patch.tokenVersion) : current.tokenVersion,
      sessionsInvalidatedAt:
        patch.sessionsInvalidatedAt !== undefined ? patch.sessionsInvalidatedAt : current.sessionsInvalidatedAt,
      lastLoginAt: patch.lastLoginAt !== undefined ? patch.lastLoginAt : current.lastLoginAt,
      lastPasswordChangedAt:
        patch.lastPasswordChangedAt !== undefined ? patch.lastPasswordChangedAt : current.lastPasswordChangedAt,
      updatedAt: nowIso,
    };

    if (this.pool) {
      await this.pool.query(
        `INSERT INTO user_security_status
          (user_id, failed_login_attempts, locked_until, token_version, sessions_invalidated_at, last_login_at, last_password_changed_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
         ON CONFLICT (user_id) DO UPDATE SET
           failed_login_attempts = EXCLUDED.failed_login_attempts,
           locked_until = EXCLUDED.locked_until,
           token_version = EXCLUDED.token_version,
           sessions_invalidated_at = EXCLUDED.sessions_invalidated_at,
           last_login_at = EXCLUDED.last_login_at,
           last_password_changed_at = EXCLUDED.last_password_changed_at,
           updated_at = NOW()`,
        [
          next.userId,
          next.failedLoginAttempts,
          next.lockedUntil,
          next.tokenVersion,
          next.sessionsInvalidatedAt,
          next.lastLoginAt,
          next.lastPasswordChangedAt,
        ]
      );
      return next;
    }

    this.localData.authSecurity.securityStatus[userId] = next;
    this.saveLocalStore();
    return { ...next };
  }

  async incrementUserTokenVersion(userId: string): Promise<UserSecurityStatusRecord> {
    await this.init();
    const nowIso = new Date().toISOString();
    if (this.pool) {
      const res = await this.pool.query<{ token_version: number }>(
        `INSERT INTO user_security_status
          (user_id, failed_login_attempts, locked_until, token_version, sessions_invalidated_at, last_password_changed_at, updated_at)
         VALUES ($1, 0, NULL, 2, NOW(), NOW(), NOW())
         ON CONFLICT (user_id) DO UPDATE SET
           failed_login_attempts = 0,
           locked_until = NULL,
           token_version = user_security_status.token_version + 1,
           sessions_invalidated_at = NOW(),
           last_password_changed_at = NOW(),
           updated_at = NOW()
         RETURNING token_version`,
        [userId]
      );
      const current = await this.getUserSecurityStatus(userId);
      return { ...current, tokenVersion: Number(res.rows[0]?.token_version || current.tokenVersion) };
    }
    const current = await this.getUserSecurityStatus(userId);
    return this.upsertUserSecurityStatus(userId, {
      failedLoginAttempts: 0,
      lockedUntil: null,
      tokenVersion: current.tokenVersion + 1,
      sessionsInvalidatedAt: nowIso,
      lastPasswordChangedAt: nowIso,
    });
  }

  async invalidateActiveOtpSessions(userId: string, purpose: OtpPurpose): Promise<void> {
    await this.init();
    const nowIso = new Date().toISOString();
    if (this.pool) {
      await this.pool.query(
        `UPDATE auth_otp_sessions
         SET invalidated_at = NOW()
         WHERE user_id = $1 AND purpose = $2 AND consumed_at IS NULL AND invalidated_at IS NULL`,
        [userId, purpose]
      );
      return;
    }
    let changed = false;
    for (const sess of Object.values(this.localData.authSecurity.otpSessions)) {
      if (sess.userId === userId && sess.purpose === purpose && !sess.consumedAt && !sess.invalidatedAt) {
        sess.invalidatedAt = nowIso;
        changed = true;
      }
    }
    if (changed) this.saveLocalStore();
  }

  async createOtpSession(input: {
    id: string;
    userId: string;
    email: string;
    purpose: OtpPurpose;
    otpHash: string;
    expiresAt: string;
    maxAttempts: number;
    resendAvailableAt: string;
    ipAddress: string;
    userAgent: string;
  }): Promise<AuthOtpSessionRecord> {
    await this.init();
    const nowIso = new Date().toISOString();
    await this.invalidateActiveOtpSessions(input.userId, input.purpose);

    const record: AuthOtpSessionRecord = {
      id: input.id,
      userId: input.userId,
      email: input.email.toLowerCase(),
      purpose: input.purpose,
      otpHash: input.otpHash,
      expiresAt: input.expiresAt,
      attempts: 0,
      maxAttempts: input.maxAttempts,
      resendAvailableAt: input.resendAvailableAt,
      consumedAt: null,
      invalidatedAt: null,
      ipAddress: input.ipAddress.slice(0, 120),
      userAgent: input.userAgent.slice(0, 240),
      createdAt: nowIso,
    };

    if (this.pool) {
      await this.pool.query(
        `INSERT INTO auth_otp_sessions
          (id, user_id, email, purpose, otp_hash, expires_at, attempts, max_attempts, resend_available_at, ip_address, user_agent, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, 0, $7, $8, $9, $10, NOW())`,
        [
          record.id,
          record.userId,
          record.email,
          record.purpose,
          record.otpHash,
          record.expiresAt,
          record.maxAttempts,
          record.resendAvailableAt,
          record.ipAddress,
          record.userAgent,
        ]
      );
      return record;
    }

    this.localData.authSecurity.otpSessions[record.id] = record;
    this.saveLocalStore();
    return { ...record };
  }

  async getOtpSession(id: string): Promise<AuthOtpSessionRecord | null> {
    await this.init();
    if (!id) return null;
    if (this.pool) {
      const res = await this.pool.query<{
        id: string;
        user_id: string;
        email: string;
        purpose: OtpPurpose;
        otp_hash: string;
        expires_at: Date | string;
        attempts: number;
        max_attempts: number;
        resend_available_at: Date | string;
        consumed_at: Date | string | null;
        invalidated_at: Date | string | null;
        ip_address: string;
        user_agent: string;
        created_at: Date | string;
      }>('SELECT * FROM auth_otp_sessions WHERE id = $1', [id]);
      const r = res.rows[0];
      if (!r) return null;
      const toIso = (v: Date | string | null) =>
        v ? (v instanceof Date ? v.toISOString() : new Date(v).toISOString()) : null;
      return {
        id: r.id,
        userId: r.user_id,
        email: r.email,
        purpose: r.purpose,
        otpHash: r.otp_hash,
        expiresAt: toIso(r.expires_at) || '',
        attempts: Number(r.attempts || 0),
        maxAttempts: Number(r.max_attempts || 5),
        resendAvailableAt: toIso(r.resend_available_at) || '',
        consumedAt: toIso(r.consumed_at),
        invalidatedAt: toIso(r.invalidated_at),
        ipAddress: r.ip_address || '',
        userAgent: r.user_agent || '',
        createdAt: toIso(r.created_at) || '',
      };
    }
    const local = this.localData.authSecurity.otpSessions[id];
    return local ? { ...local } : null;
  }

  async incrementOtpAttempts(id: string): Promise<{ attempts: number; invalidated: boolean }> {
    await this.init();
    if (this.pool) {
      const res = await this.pool.query<{ attempts: number; max_attempts: number; invalidated_at: Date | null }>(
        `UPDATE auth_otp_sessions
         SET attempts = attempts + 1,
             invalidated_at = CASE WHEN attempts + 1 >= max_attempts THEN COALESCE(invalidated_at, NOW()) ELSE invalidated_at END
         WHERE id = $1
         RETURNING attempts, max_attempts, invalidated_at`,
        [id]
      );
      const row = res.rows[0];
      if (!row) return { attempts: 0, invalidated: true };
      return { attempts: Number(row.attempts), invalidated: Boolean(row.invalidated_at) };
    }
    const local = this.localData.authSecurity.otpSessions[id];
    if (!local) return { attempts: 0, invalidated: true };
    local.attempts += 1;
    let invalidated = Boolean(local.invalidatedAt);
    if (local.attempts >= local.maxAttempts && !local.invalidatedAt) {
      local.invalidatedAt = new Date().toISOString();
      invalidated = true;
    }
    this.saveLocalStore();
    return { attempts: local.attempts, invalidated };
  }

  async consumeOtpSession(id: string): Promise<boolean> {
    await this.init();
    if (this.pool) {
      const res = await this.pool.query(
        `UPDATE auth_otp_sessions
         SET consumed_at = NOW()
         WHERE id = $1
           AND consumed_at IS NULL
           AND invalidated_at IS NULL
           AND expires_at > NOW()
         RETURNING id`,
        [id]
      );
      return (res.rowCount || 0) > 0;
    }
    const local = this.localData.authSecurity.otpSessions[id];
    if (!local || local.consumedAt || local.invalidatedAt) return false;
    if (Date.now() > Date.parse(local.expiresAt)) return false;
    local.consumedAt = new Date().toISOString();
    this.saveLocalStore();
    return true;
  }

  async createPasswordRecoveryRequest(input: {
    id: string;
    userId: string | null;
    identifier: string;
    email: string;
    otpSessionId: string | null;
    ipAddress: string;
    userAgent: string;
  }): Promise<PasswordRecoveryRequestRecord> {
    await this.init();
    const nowIso = new Date().toISOString();
    const record: PasswordRecoveryRequestRecord = {
      id: input.id,
      userId: input.userId,
      identifier: input.identifier.slice(0, 160),
      email: input.email.toLowerCase().slice(0, 160),
      otpSessionId: input.otpSessionId,
      resetProofHash: null,
      proofExpiresAt: null,
      verifiedAt: null,
      completedAt: null,
      invalidatedAt: null,
      status: 'initiated',
      ipAddress: input.ipAddress.slice(0, 120),
      userAgent: input.userAgent.slice(0, 240),
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    if (this.pool) {
      await this.pool.query(
        `INSERT INTO password_recovery_requests
          (id, user_id, identifier, email, otp_session_id, status, ip_address, user_agent, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'initiated', $6, $7, NOW(), NOW())`,
        [
          record.id,
          record.userId,
          record.identifier,
          record.email,
          record.otpSessionId,
          record.ipAddress,
          record.userAgent,
        ]
      );
      return record;
    }

    this.localData.authSecurity.recoveryRequests[record.id] = record;
    this.saveLocalStore();
    return { ...record };
  }

  async getPasswordRecoveryRequest(id: string): Promise<PasswordRecoveryRequestRecord | null> {
    await this.init();
    if (!id) return null;
    if (this.pool) {
      const res = await this.pool.query<{
        id: string;
        user_id: string | null;
        identifier: string;
        email: string;
        otp_session_id: string | null;
        reset_proof_hash: string | null;
        proof_expires_at: Date | string | null;
        verified_at: Date | string | null;
        completed_at: Date | string | null;
        invalidated_at: Date | string | null;
        status: PasswordRecoveryStatus;
        ip_address: string;
        user_agent: string;
        created_at: Date | string;
        updated_at: Date | string;
      }>('SELECT * FROM password_recovery_requests WHERE id = $1', [id]);
      const r = res.rows[0];
      if (!r) return null;
      const toIso = (v: Date | string | null) =>
        v ? (v instanceof Date ? v.toISOString() : new Date(v).toISOString()) : null;
      return {
        id: r.id,
        userId: r.user_id,
        identifier: r.identifier,
        email: r.email,
        otpSessionId: r.otp_session_id,
        resetProofHash: r.reset_proof_hash,
        proofExpiresAt: toIso(r.proof_expires_at),
        verifiedAt: toIso(r.verified_at),
        completedAt: toIso(r.completed_at),
        invalidatedAt: toIso(r.invalidated_at),
        status: r.status,
        ipAddress: r.ip_address || '',
        userAgent: r.user_agent || '',
        createdAt: toIso(r.created_at) || '',
        updatedAt: toIso(r.updated_at) || '',
      };
    }
    const local = this.localData.authSecurity.recoveryRequests[id];
    return local ? { ...local } : null;
  }

  async updatePasswordRecoveryRequest(
    id: string,
    patch: Partial<{
      otpSessionId: string | null;
      resetProofHash: string | null;
      proofExpiresAt: string | null;
      verifiedAt: string | null;
      completedAt: string | null;
      invalidatedAt: string | null;
      status: PasswordRecoveryStatus;
    }>
  ): Promise<void> {
    await this.init();
    const current = await this.getPasswordRecoveryRequest(id);
    if (!current) return;
    const nowIso = new Date().toISOString();
    const next: PasswordRecoveryRequestRecord = {
      ...current,
      ...patch,
      updatedAt: nowIso,
    };

    if (this.pool) {
      await this.pool.query(
        `UPDATE password_recovery_requests
         SET otp_session_id = $2,
             reset_proof_hash = $3,
             proof_expires_at = $4,
             verified_at = $5,
             completed_at = $6,
             invalidated_at = $7,
             status = $8,
             updated_at = NOW()
         WHERE id = $1`,
        [
          id,
          next.otpSessionId,
          next.resetProofHash,
          next.proofExpiresAt,
          next.verifiedAt,
          next.completedAt,
          next.invalidatedAt,
          next.status,
        ]
      );
      return;
    }

    this.localData.authSecurity.recoveryRequests[id] = next;
    this.saveLocalStore();
  }

  async createPendingSignup(input: {
    id: string;
    email: string;
    username: string;
    displayName: string;
    department: string;
    phone: string;
    requestedRole: string;
    authMethod: PrimaryAuthMethod;
    passwordHash: string;
    otpHash: string;
    totpSecretEnc: string | null;
    expiresAt: string;
    maxAttempts: number;
    resendAvailableAt: string;
    ipAddress: string;
    userAgent: string;
  }): Promise<AuthPendingSignupRecord> {
    await this.init();
    const nowIso = new Date().toISOString();
    const cleanEmail = input.email.trim().toLowerCase();

    if (this.pool) {
      await this.pool.query(
        `UPDATE auth_pending_signups
         SET invalidated_at = NOW(), updated_at = NOW()
         WHERE LOWER(email) = $1 AND consumed_at IS NULL AND invalidated_at IS NULL`,
        [cleanEmail]
      );
      await this.pool.query(
        `INSERT INTO auth_pending_signups
          (id, email, username, display_name, department, phone, requested_role, auth_method, password_hash, otp_hash, totp_secret_enc, expires_at, attempts, max_attempts, resend_available_at, ip_address, user_agent, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 0, $13, $14, $15, $16, NOW(), NOW())`,
        [
          input.id,
          cleanEmail,
          input.username.trim(),
          input.displayName.trim(),
          input.department.trim() || 'Operations',
          input.phone.trim(),
          input.requestedRole,
          input.authMethod,
          input.passwordHash,
          input.otpHash,
          input.totpSecretEnc,
          input.expiresAt,
          input.maxAttempts,
          input.resendAvailableAt,
          input.ipAddress.slice(0, 120),
          input.userAgent.slice(0, 240),
        ]
      );
    } else {
      for (const existing of Object.values(this.localData.authSecurity.pendingSignups)) {
        if (existing.email.toLowerCase() === cleanEmail && !existing.consumedAt && !existing.invalidatedAt) {
          existing.invalidatedAt = nowIso;
          existing.updatedAt = nowIso;
        }
      }
      this.localData.authSecurity.pendingSignups[input.id] = {
        id: input.id,
        email: cleanEmail,
        username: input.username.trim(),
        displayName: input.displayName.trim(),
        department: input.department.trim() || 'Operations',
        phone: input.phone.trim(),
        requestedRole: input.requestedRole,
        authMethod: input.authMethod,
        passwordHash: input.passwordHash,
        otpHash: input.otpHash,
        totpSecretEnc: input.totpSecretEnc,
        expiresAt: input.expiresAt,
        attempts: 0,
        maxAttempts: input.maxAttempts,
        resendAvailableAt: input.resendAvailableAt,
        consumedAt: null,
        invalidatedAt: null,
        ipAddress: input.ipAddress.slice(0, 120),
        userAgent: input.userAgent.slice(0, 240),
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.saveLocalStore();
    }

    return (await this.getPendingSignup(input.id))!;
  }

  async getPendingSignup(id: string): Promise<AuthPendingSignupRecord | null> {
    await this.init();
    if (!id) return null;
    if (this.pool) {
      const res = await this.pool.query<{
        id: string;
        email: string;
        username: string;
        display_name: string;
        department: string;
        phone: string;
        requested_role: string;
        auth_method: PrimaryAuthMethod;
        password_hash: string;
        otp_hash: string;
        totp_secret_enc: string | null;
        expires_at: Date | string;
        attempts: number;
        max_attempts: number;
        resend_available_at: Date | string;
        consumed_at: Date | string | null;
        invalidated_at: Date | string | null;
        ip_address: string;
        user_agent: string;
        created_at: Date | string;
        updated_at: Date | string;
      }>('SELECT * FROM auth_pending_signups WHERE id = $1', [id]);
      const r = res.rows[0];
      if (!r) return null;
      const toIso = (v: Date | string | null) =>
        v ? (v instanceof Date ? v.toISOString() : new Date(v).toISOString()) : null;
      return {
        id: r.id,
        email: r.email,
        username: r.username || '',
        displayName: r.display_name || '',
        department: r.department || 'Operations',
        phone: r.phone || '',
        requestedRole: r.requested_role || 'viewer',
        authMethod: r.auth_method === 'AUTHENTICATOR' ? 'AUTHENTICATOR' : 'EMAIL',
        passwordHash: r.password_hash || '',
        otpHash: r.otp_hash || '',
        totpSecretEnc: r.totp_secret_enc || null,
        expiresAt: toIso(r.expires_at) || '',
        attempts: Number(r.attempts || 0),
        maxAttempts: Number(r.max_attempts || 5),
        resendAvailableAt: toIso(r.resend_available_at) || '',
        consumedAt: toIso(r.consumed_at),
        invalidatedAt: toIso(r.invalidated_at),
        ipAddress: r.ip_address || '',
        userAgent: r.user_agent || '',
        createdAt: toIso(r.created_at) || '',
        updatedAt: toIso(r.updated_at) || '',
      };
    }
    const local = this.localData.authSecurity.pendingSignups[id];
    return local ? { ...local } : null;
  }

  async refreshPendingSignupEmailOtp(
    id: string,
    otpHash: string,
    expiresAt: string,
    resendAvailableAt: string
  ): Promise<boolean> {
    await this.init();
    if (this.pool) {
      const res = await this.pool.query(
        `UPDATE auth_pending_signups
         SET otp_hash = $2, expires_at = $3, resend_available_at = $4, attempts = 0, updated_at = NOW()
         WHERE id = $1 AND consumed_at IS NULL AND invalidated_at IS NULL AND auth_method = 'EMAIL'`,
        [id, otpHash, expiresAt, resendAvailableAt]
      );
      return (res.rowCount || 0) > 0;
    }
    const local = this.localData.authSecurity.pendingSignups[id];
    if (!local || local.consumedAt || local.invalidatedAt || local.authMethod !== 'EMAIL') return false;
    local.otpHash = otpHash;
    local.expiresAt = expiresAt;
    local.resendAvailableAt = resendAvailableAt;
    local.attempts = 0;
    local.updatedAt = new Date().toISOString();
    this.saveLocalStore();
    return true;
  }

  async incrementPendingSignupAttempts(id: string): Promise<{ attempts: number; invalidated: boolean }> {
    await this.init();
    if (this.pool) {
      const res = await this.pool.query<{ attempts: number; invalidated_at: Date | null }>(
        `UPDATE auth_pending_signups
         SET attempts = attempts + 1,
             invalidated_at = CASE WHEN attempts + 1 >= max_attempts THEN COALESCE(invalidated_at, NOW()) ELSE invalidated_at END,
             updated_at = NOW()
         WHERE id = $1
         RETURNING attempts, invalidated_at`,
        [id]
      );
      const row = res.rows[0];
      if (!row) return { attempts: 0, invalidated: true };
      return { attempts: Number(row.attempts), invalidated: Boolean(row.invalidated_at) };
    }
    const local = this.localData.authSecurity.pendingSignups[id];
    if (!local) return { attempts: 0, invalidated: true };
    local.attempts += 1;
    let invalidated = Boolean(local.invalidatedAt);
    if (local.attempts >= local.maxAttempts && !local.invalidatedAt) {
      local.invalidatedAt = new Date().toISOString();
      invalidated = true;
    }
    local.updatedAt = new Date().toISOString();
    this.saveLocalStore();
    return { attempts: local.attempts, invalidated };
  }

  async consumePendingSignupAndCreateUser(input: {
    signupId: string;
    uid: string;
    userProfile: Record<string, unknown>;
    passwordHash: string;
    totpSecretEnc: string | null;
    recoveryCodesHashes: string[];
  }): Promise<{ ok: true } | { ok: false; reason: string }> {
    await this.init();
    const cleanEmail = String(input.userProfile.email || '').trim().toLowerCase();
    const cleanUsername = String(input.userProfile.username || '').trim();
    const authMethod: PrimaryAuthMethod =
      input.userProfile.authMethod === 'AUTHENTICATOR' ? 'AUTHENTICATOR' : 'EMAIL';
    const profileToStore: Record<string, unknown> = {
      ...input.userProfile,
      uid: input.uid,
      id: input.uid,
      email: cleanEmail,
      username: cleanUsername,
      authMethod,
      twoFactorVerified: true,
      twoFactorMethod: authMethod === 'AUTHENTICATOR' ? 'totp' : 'email_otp',
    };
    delete profileToStore.passwordHash;
    delete profileToStore.totpSecretEnc;
    delete profileToStore.recoveryCodesHashes;

    if (this.pool) {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        const pendingRes = await client.query<{
          id: string;
          consumed_at: Date | null;
          invalidated_at: Date | null;
          expires_at: Date | string;
        }>(
          `SELECT id, consumed_at, invalidated_at, expires_at
           FROM auth_pending_signups
           WHERE id = $1
           FOR UPDATE`,
          [input.signupId]
        );
        const row = pendingRes.rows[0];
        if (!row || row.consumed_at || row.invalidated_at || Date.now() > new Date(row.expires_at).getTime()) {
          await client.query('ROLLBACK');
          return { ok: false, reason: 'Signup verification session expired or already used.' };
        }

        const dupEmail = await client.query(
          `SELECT id FROM users WHERE LOWER(email) = $1 LIMIT 1`,
          [cleanEmail]
        );
        if ((dupEmail.rowCount || 0) > 0) {
          await client.query('ROLLBACK');
          return { ok: false, reason: 'An account with this email address already exists.' };
        }
        if (cleanUsername) {
          const dupUser = await client.query(
            `SELECT id FROM users WHERE LOWER(COALESCE(username, '')) = $1 OR LOWER(COALESCE(data->>'username', '')) = $1 LIMIT 1`,
            [cleanUsername.toLowerCase()]
          );
          if ((dupUser.rowCount || 0) > 0) {
            await client.query('ROLLBACK');
            return { ok: false, reason: 'This username is already taken.' };
          }
        }

        await client.query(
          `UPDATE auth_pending_signups SET consumed_at = NOW(), updated_at = NOW() WHERE id = $1`,
          [input.signupId]
        );

        await client.query(
          `INSERT INTO users
            (id, email, username, display_name, role, account_status, two_factor_verified, auth_method, password_hash, totp_secret_enc, recovery_codes_hashes, data, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, TRUE, $7, $8, $9, $10::jsonb, $11::jsonb, NOW(), NOW())`,
          [
            input.uid,
            cleanEmail,
            cleanUsername,
            String(profileToStore.displayName || cleanEmail.split('@')[0]),
            String(profileToStore.role || 'viewer'),
            String(profileToStore.accountStatus || 'active'),
            authMethod,
            authMethod === 'EMAIL' ? input.passwordHash : '',
            authMethod === 'AUTHENTICATOR' ? input.totpSecretEnc : null,
            JSON.stringify(authMethod === 'AUTHENTICATOR' ? input.recoveryCodesHashes : []),
            JSON.stringify(profileToStore),
          ]
        );

        await client.query(
          `INSERT INTO user_security_status
            (user_id, failed_login_attempts, locked_until, token_version, last_login_at, updated_at)
           VALUES ($1, 0, NULL, 1, NOW(), NOW())
           ON CONFLICT (user_id) DO UPDATE SET last_login_at = NOW(), updated_at = NOW()`,
          [input.uid]
        );

        await client.query('COMMIT');
        return { ok: true };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    }

    const pending = this.localData.authSecurity.pendingSignups[input.signupId];
    if (!pending || pending.consumedAt || pending.invalidatedAt || Date.now() > Date.parse(pending.expiresAt)) {
      return { ok: false, reason: 'Signup verification session expired or already used.' };
    }
    const usersTable = this.localData.tables.users || (this.localData.tables.users = {});
    for (const u of Object.values(usersTable)) {
      if (String(u.email || '').trim().toLowerCase() === cleanEmail) {
        return { ok: false, reason: 'An account with this email address already exists.' };
      }
      if (cleanUsername && String(u.username || '').trim().toLowerCase() === cleanUsername.toLowerCase()) {
        return { ok: false, reason: 'This username is already taken.' };
      }
    }

    const nowIso = new Date().toISOString();
    pending.consumedAt = nowIso;
    pending.updatedAt = nowIso;
    usersTable[input.uid] = {
      ...profileToStore,
      passwordHash: authMethod === 'EMAIL' ? input.passwordHash : '',
      totpSecretEnc: authMethod === 'AUTHENTICATOR' ? input.totpSecretEnc : null,
      recoveryCodesHashes: authMethod === 'AUTHENTICATOR' ? [...input.recoveryCodesHashes] : [],
    };
    this.localData.authSecurity.securityStatus[input.uid] = {
      userId: input.uid,
      failedLoginAttempts: 0,
      lockedUntil: null,
      tokenVersion: 1,
      sessionsInvalidatedAt: null,
      lastLoginAt: nowIso,
      lastPasswordChangedAt: null,
      updatedAt: nowIso,
    };
    this.saveLocalStore();
    return { ok: true };
  }

  async consumeSingleRecoveryCode(
    userId: string,
    codeHash: string
  ): Promise<{ ok: true; remainingCount: number } | { ok: false }> {
    await this.init();
    if (this.pool) {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        const res = await client.query<{ recovery_codes_hashes: unknown }>(
          `SELECT recovery_codes_hashes FROM users WHERE id = $1 FOR UPDATE`,
          [userId]
        );
        const list = Array.isArray(res.rows[0]?.recovery_codes_hashes)
          ? (res.rows[0].recovery_codes_hashes as string[]).map((h) => String(h || ''))
          : [];
        const idx = list.findIndex((h) => {
          const a = Buffer.from(h, 'utf8');
          const b = Buffer.from(codeHash, 'utf8');
          return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
        });
        if (idx === -1) {
          await client.query('ROLLBACK');
          return { ok: false };
        }
        const remaining = [...list.slice(0, idx), ...list.slice(idx + 1)];
        await client.query(
          `UPDATE users SET recovery_codes_hashes = $2::jsonb, updated_at = NOW() WHERE id = $1`,
          [userId, JSON.stringify(remaining)]
        );
        await client.query('COMMIT');
        return { ok: true, remainingCount: remaining.length };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    }

    const rec = this.localData.tables.users?.[userId];
    if (!rec) return { ok: false };
    const list = Array.isArray(rec.recoveryCodesHashes)
      ? (rec.recoveryCodesHashes as unknown[]).map((h) => String(h || ''))
      : [];
    const idx = list.findIndex((h) => {
      const a = Buffer.from(h, 'utf8');
      const b = Buffer.from(codeHash, 'utf8');
      return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
    });
    if (idx === -1) return { ok: false };
    const remaining = [...list.slice(0, idx), ...list.slice(idx + 1)];
    rec.recoveryCodesHashes = remaining;
    this.saveLocalStore();
    return { ok: true, remainingCount: remaining.length };
  }

  async rebindUserTotpAndRecoveryCodes(
    userId: string,
    totpSecretEnc: string,
    recoveryCodesHashes: string[]
  ): Promise<UserSecurityStatusRecord> {
    await this.init();
    if (this.pool) {
      await this.pool.query(
        `UPDATE users
         SET totp_secret_enc = $2,
             recovery_codes_hashes = $3::jsonb,
             two_factor_verified = TRUE,
             updated_at = NOW()
         WHERE id = $1 AND auth_method = 'AUTHENTICATOR'`,
        [userId, totpSecretEnc, JSON.stringify(recoveryCodesHashes)]
      );
    } else {
      const rec = this.localData.tables.users?.[userId];
      if (rec && rec.authMethod === 'AUTHENTICATOR') {
        rec.totpSecretEnc = totpSecretEnc;
        rec.recoveryCodesHashes = [...recoveryCodesHashes];
        rec.twoFactorVerified = true;
        rec.twoFactorMethod = 'totp';
        rec.updatedAt = new Date().toISOString();
        this.saveLocalStore();
      }
    }
    return this.incrementUserTokenVersion(userId);
  }

  async createMethodChangeRequest(input: {
    id: string;
    userId: string;
    fromMethod: PrimaryAuthMethod;
    toMethod: PrimaryAuthMethod;
    newPasswordHash: string;
    newTotpSecretEnc: string | null;
    otpHash: string;
    expiresAt: string;
    resendAvailableAt: string;
    ipAddress: string;
    userAgent: string;
  }): Promise<AuthMethodChangeRequestRecord> {
    await this.init();
    const nowIso = new Date().toISOString();
    if (this.pool) {
      await this.pool.query(
        `UPDATE auth_method_change_requests
         SET invalidated_at = NOW(), updated_at = NOW()
         WHERE user_id = $1 AND completed_at IS NULL AND invalidated_at IS NULL`,
        [input.userId]
      );
      await this.pool.query(
        `INSERT INTO auth_method_change_requests
          (id, user_id, from_method, to_method, new_password_hash, new_totp_secret_enc, otp_hash, expires_at, attempts, max_attempts, resend_available_at, ip_address, user_agent, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, 5, $9, $10, $11, NOW(), NOW())`,
        [
          input.id,
          input.userId,
          input.fromMethod,
          input.toMethod,
          input.newPasswordHash,
          input.newTotpSecretEnc,
          input.otpHash,
          input.expiresAt,
          input.resendAvailableAt,
          input.ipAddress.slice(0, 120),
          input.userAgent.slice(0, 240),
        ]
      );
    } else {
      for (const reqItem of Object.values(this.localData.authSecurity.methodChanges)) {
        if (reqItem.userId === input.userId && !reqItem.completedAt && !reqItem.invalidatedAt) {
          reqItem.invalidatedAt = nowIso;
          reqItem.updatedAt = nowIso;
        }
      }
      this.localData.authSecurity.methodChanges[input.id] = {
        id: input.id,
        userId: input.userId,
        fromMethod: input.fromMethod,
        toMethod: input.toMethod,
        newPasswordHash: input.newPasswordHash,
        newTotpSecretEnc: input.newTotpSecretEnc,
        otpHash: input.otpHash,
        expiresAt: input.expiresAt,
        attempts: 0,
        maxAttempts: 5,
        resendAvailableAt: input.resendAvailableAt,
        completedAt: null,
        invalidatedAt: null,
        ipAddress: input.ipAddress.slice(0, 120),
        userAgent: input.userAgent.slice(0, 240),
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.saveLocalStore();
    }
    return (await this.getMethodChangeRequest(input.id))!;
  }

  async getMethodChangeRequest(id: string): Promise<AuthMethodChangeRequestRecord | null> {
    await this.init();
    if (!id) return null;
    if (this.pool) {
      const res = await this.pool.query<{
        id: string;
        user_id: string;
        from_method: PrimaryAuthMethod;
        to_method: PrimaryAuthMethod;
        new_password_hash: string;
        new_totp_secret_enc: string | null;
        otp_hash: string;
        expires_at: Date | string;
        attempts: number;
        max_attempts: number;
        resend_available_at: Date | string;
        completed_at: Date | string | null;
        invalidated_at: Date | string | null;
        ip_address: string;
        user_agent: string;
        created_at: Date | string;
        updated_at: Date | string;
      }>('SELECT * FROM auth_method_change_requests WHERE id = $1', [id]);
      const r = res.rows[0];
      if (!r) return null;
      const toIso = (v: Date | string | null) =>
        v ? (v instanceof Date ? v.toISOString() : new Date(v).toISOString()) : null;
      return {
        id: r.id,
        userId: r.user_id,
        fromMethod: r.from_method,
        toMethod: r.to_method,
        newPasswordHash: r.new_password_hash || '',
        newTotpSecretEnc: r.new_totp_secret_enc || null,
        otpHash: r.otp_hash || '',
        expiresAt: toIso(r.expires_at) || '',
        attempts: Number(r.attempts || 0),
        maxAttempts: Number(r.max_attempts || 5),
        resendAvailableAt: toIso(r.resend_available_at) || '',
        completedAt: toIso(r.completed_at),
        invalidatedAt: toIso(r.invalidated_at),
        ipAddress: r.ip_address || '',
        userAgent: r.user_agent || '',
        createdAt: toIso(r.created_at) || '',
        updatedAt: toIso(r.updated_at) || '',
      };
    }
    const local = this.localData.authSecurity.methodChanges[id];
    return local ? { ...local } : null;
  }

  async incrementMethodChangeAttempts(id: string): Promise<{ attempts: number; invalidated: boolean }> {
    await this.init();
    if (this.pool) {
      const res = await this.pool.query<{ attempts: number; invalidated_at: Date | null }>(
        `UPDATE auth_method_change_requests
         SET attempts = attempts + 1,
             invalidated_at = CASE WHEN attempts + 1 >= max_attempts THEN COALESCE(invalidated_at, NOW()) ELSE invalidated_at END,
             updated_at = NOW()
         WHERE id = $1
         RETURNING attempts, invalidated_at`,
        [id]
      );
      const row = res.rows[0];
      if (!row) return { attempts: 0, invalidated: true };
      return { attempts: Number(row.attempts), invalidated: Boolean(row.invalidated_at) };
    }
    const local = this.localData.authSecurity.methodChanges[id];
    if (!local) return { attempts: 0, invalidated: true };
    local.attempts += 1;
    let invalidated = Boolean(local.invalidatedAt);
    if (local.attempts >= local.maxAttempts && !local.invalidatedAt) {
      local.invalidatedAt = new Date().toISOString();
      invalidated = true;
    }
    local.updatedAt = new Date().toISOString();
    this.saveLocalStore();
    return { attempts: local.attempts, invalidated };
  }

  async completeAuthMethodChange(input: {
    changeId: string;
    userId: string;
    toMethod: PrimaryAuthMethod;
    newPasswordHash: string;
    newTotpSecretEnc: string | null;
    recoveryCodesHashes: string[];
  }): Promise<{ ok: true; securityStatus: UserSecurityStatusRecord } | { ok: false; reason: string }> {
    await this.init();
    const nowIso = new Date().toISOString();
    const twoFactorMethod = input.toMethod === 'AUTHENTICATOR' ? 'totp' : 'email_otp';

    if (this.pool) {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SET LOCAL app.allow_auth_method_change = 'true'`);
        const reqRes = await client.query<{
          id: string;
          user_id: string;
          completed_at: Date | null;
          invalidated_at: Date | null;
          expires_at: Date | string;
        }>(
          `SELECT id, user_id, completed_at, invalidated_at, expires_at
           FROM auth_method_change_requests
           WHERE id = $1 AND user_id = $2
           FOR UPDATE`,
          [input.changeId, input.userId]
        );
        const reqRow = reqRes.rows[0];
        if (!reqRow || reqRow.completed_at || reqRow.invalidated_at || Date.now() > new Date(reqRow.expires_at).getTime()) {
          await client.query('ROLLBACK');
          return { ok: false, reason: 'Method change request is expired or already consumed.' };
        }

        await client.query(
          `UPDATE auth_method_change_requests SET completed_at = NOW(), updated_at = NOW() WHERE id = $1`,
          [input.changeId]
        );

        await client.query(
          `UPDATE users
           SET auth_method = $2,
               password_hash = $3,
               totp_secret_enc = $4,
               recovery_codes_hashes = $5::jsonb,
               auth_method_changed_at = NOW(),
               two_factor_verified = TRUE,
               data = data
                 || jsonb_build_object(
                      'authMethod', $2::text,
                      'twoFactorMethod', $6::text,
                      'authMethodChangedAt', $7::text,
                      'twoFactorVerified', true,
                      'updatedAt', $7::text
                    )
                 - 'passwordHash'
                 - 'totpSecretEnc'
                 - 'recoveryCodesHashes',
               updated_at = NOW()
           WHERE id = $1`,
          [
            input.userId,
            input.toMethod,
            input.toMethod === 'EMAIL' ? input.newPasswordHash : '',
            input.toMethod === 'AUTHENTICATOR' ? input.newTotpSecretEnc : null,
            JSON.stringify(input.toMethod === 'AUTHENTICATOR' ? input.recoveryCodesHashes : []),
            twoFactorMethod,
            nowIso,
          ]
        );

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
      const securityStatus = await this.incrementUserTokenVersion(input.userId);
      return { ok: true, securityStatus };
    }

    const reqLocal = this.localData.authSecurity.methodChanges[input.changeId];
    if (
      !reqLocal ||
      reqLocal.userId !== input.userId ||
      reqLocal.completedAt ||
      reqLocal.invalidatedAt ||
      Date.now() > Date.parse(reqLocal.expiresAt)
    ) {
      return { ok: false, reason: 'Method change request is expired or already consumed.' };
    }
    const userLocal = this.localData.tables.users?.[input.userId];
    if (!userLocal) {
      return { ok: false, reason: 'User account not found.' };
    }
    reqLocal.completedAt = nowIso;
    reqLocal.updatedAt = nowIso;
    userLocal.authMethod = input.toMethod;
    userLocal.twoFactorMethod = twoFactorMethod;
    userLocal.twoFactorVerified = true;
    userLocal.authMethodChangedAt = nowIso;
    userLocal.updatedAt = nowIso;
    if (input.toMethod === 'AUTHENTICATOR') {
      userLocal.passwordHash = '';
      userLocal.totpSecretEnc = input.newTotpSecretEnc;
      userLocal.recoveryCodesHashes = [...input.recoveryCodesHashes];
    } else {
      userLocal.passwordHash = input.newPasswordHash;
      userLocal.totpSecretEnc = null;
      userLocal.recoveryCodesHashes = [];
    }
    this.saveLocalStore();
    const securityStatus = await this.incrementUserTokenVersion(input.userId);
    return { ok: true, securityStatus };
  }

  async appendAuthAuditLog(entry: {
    userId?: string;
    userName?: string;
    email?: string;
    authMethod?: string;
    activityType: string;
    activityStatus: 'Success' | 'Failed';
    ipAddress?: string;
    deviceBrowser?: string;
    remarks?: string;
  }): Promise<AuthAuditLogRecord> {
    await this.init();
    const record: AuthAuditLogRecord = {
      id: `aal_${crypto.randomBytes(12).toString('hex')}`,
      userId: String(entry.userId || '').slice(0, 128),
      userName: String(entry.userName || '').slice(0, 160),
      email: String(entry.email || '').toLowerCase().slice(0, 160),
      authMethod: String(entry.authMethod || '').slice(0, 32),
      activityType: String(entry.activityType || '').slice(0, 80),
      activityStatus: entry.activityStatus === 'Success' ? 'Success' : 'Failed',
      occurredAt: new Date().toISOString(),
      ipAddress: String(entry.ipAddress || 'unknown').slice(0, 120),
      deviceBrowser: String(entry.deviceBrowser || 'Unknown device').slice(0, 200),
      remarks: sanitizeAuditRemarks(entry.remarks || ''),
    };

    if (this.pool) {
      await this.pool.query(
        `INSERT INTO auth_audit_logs
          (id, user_id, user_name, email, auth_method, activity_type, activity_status, occurred_at, ip_address, device_browser, remarks)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          record.id,
          record.userId,
          record.userName,
          record.email,
          record.authMethod || '',
          record.activityType,
          record.activityStatus,
          record.occurredAt,
          record.ipAddress,
          record.deviceBrowser,
          record.remarks,
        ]
      );
      return record;
    }

    this.localData.authSecurity.authAuditLogs.unshift(record);
    if (this.localData.authSecurity.authAuditLogs.length > 50_000) {
      this.localData.authSecurity.authAuditLogs.length = 50_000;
    }
    this.saveLocalStore();
    return { ...record };
  }

  async queryAuthAuditLogs(filters: AuthAuditQueryFilters = {}): Promise<AuthAuditQueryResult> {
    await this.init();
    const limitVal = Math.min(5000, Math.max(1, Number(filters.limit || 200)));
    const offsetVal = Math.max(0, Number(filters.offset || 0));
    const search = (filters.search || '').trim().toLowerCase();
    const activityType = (filters.activityType || '').trim();
    const status = filters.status === 'Success' || filters.status === 'Failed' ? filters.status : '';
    const userId = (filters.userId || '').trim();
    const fromUtc = filters.dateFrom ? sriLankaDayStartUtcIso(filters.dateFrom) : null;
    const toUtc = filters.dateTo ? sriLankaDayEndUtcIso(filters.dateTo) : null;

    if (this.pool) {
      const clauses: string[] = [];
      const params: unknown[] = [];
      const pushParam = (val: unknown) => {
        params.push(val);
        return `$${params.length}`;
      };

      if (search) {
        const p = pushParam(`%${search}%`);
        clauses.push(`(LOWER(user_name) LIKE ${p} OR LOWER(email) LIKE ${p} OR LOWER(user_id) LIKE ${p} OR LOWER(auth_method) LIKE ${p} OR LOWER(remarks) LIKE ${p})`);
      }
      if (activityType) {
        clauses.push(`activity_type = ${pushParam(activityType)}`);
      }
      if (status) {
        clauses.push(`activity_status = ${pushParam(status)}`);
      }
      if (userId) {
        clauses.push(`user_id = ${pushParam(userId)}`);
      }
      if (fromUtc) {
        clauses.push(`occurred_at >= ${pushParam(fromUtc)}`);
      }
      if (toUtc) {
        clauses.push(`occurred_at <= ${pushParam(toUtc)}`);
      }

      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const countRes = await this.pool.query<{
        total: string;
        ok_logins: string;
        failed_logins: string;
        pwd_resets: string;
      }>(
        `SELECT
           COUNT(*)::text AS total,
           COUNT(*) FILTER (WHERE activity_type = 'LOGIN_SUCCESS' AND activity_status = 'Success')::text AS ok_logins,
           COUNT(*) FILTER (WHERE activity_type IN ('LOGIN_FAILED', 'LOGIN_METHOD_MISMATCH'))::text AS failed_logins,
           COUNT(*) FILTER (WHERE activity_type IN ('FORGOT_PASSWORD_INITIATED', 'PASSWORD_RESET_COMPLETED', 'PASSWORD_RESET_FAILED', 'TOTP_RECOVERY_REBOUND'))::text AS pwd_resets
         FROM auth_audit_logs
         ${whereSql}`,
        params
      );

      const listParams = [...params, limitVal, offsetVal];
      const rowsRes = await this.pool.query<{
        id: string;
        user_id: string;
        user_name: string;
        email: string;
        auth_method: string;
        activity_type: string;
        activity_status: 'Success' | 'Failed';
        occurred_at: Date | string;
        ip_address: string;
        device_browser: string;
        remarks: string;
      }>(
        `SELECT id, user_id, user_name, email, COALESCE(auth_method, '') AS auth_method, activity_type, activity_status, occurred_at, ip_address, device_browser, remarks
         FROM auth_audit_logs
         ${whereSql}
         ORDER BY occurred_at DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        listParams
      );

      const kpiRow = countRes.rows[0];
      return {
        logs: rowsRes.rows.map((r) => ({
          id: r.id,
          userId: r.user_id,
          userName: r.user_name,
          email: r.email,
          authMethod: r.auth_method || '',
          activityType: r.activity_type,
          activityStatus: r.activity_status,
          occurredAt: r.occurred_at instanceof Date ? r.occurred_at.toISOString() : new Date(r.occurred_at).toISOString(),
          ipAddress: r.ip_address || '',
          deviceBrowser: r.device_browser || '',
          remarks: r.remarks || '',
        })),
        total: Number(kpiRow?.total || 0),
        kpis: {
          totalSuccessfulLogins: Number(kpiRow?.ok_logins || 0),
          totalFailedLogins: Number(kpiRow?.failed_logins || 0),
          totalPasswordResets: Number(kpiRow?.pwd_resets || 0),
        },
      };
    }

    const fromMs = fromUtc ? Date.parse(fromUtc) : null;
    const toMs = toUtc ? Date.parse(toUtc) : null;
    const filtered = this.localData.authSecurity.authAuditLogs
      .filter((item) => {
        if (activityType && item.activityType !== activityType) return false;
        if (status && item.activityStatus !== status) return false;
        if (userId && item.userId !== userId) return false;
        const ts = Date.parse(item.occurredAt);
        if (fromMs !== null && ts < fromMs) return false;
        if (toMs !== null && ts > toMs) return false;
        if (search) {
          const hay = `${item.userId} ${item.userName} ${item.email} ${item.authMethod || ''} ${item.remarks}`.toLowerCase();
          if (!hay.includes(search)) return false;
        }
        return true;
      })
      .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt));

    let totalSuccessfulLogins = 0;
    let totalFailedLogins = 0;
    let totalPasswordResets = 0;
    for (const row of filtered) {
      if (row.activityType === 'LOGIN_SUCCESS' && row.activityStatus === 'Success') {
        totalSuccessfulLogins += 1;
      }
      if (row.activityType === 'LOGIN_FAILED' || row.activityType === 'LOGIN_METHOD_MISMATCH') {
        totalFailedLogins += 1;
      }
      if (
        row.activityType === 'FORGOT_PASSWORD_INITIATED' ||
        row.activityType === 'PASSWORD_RESET_COMPLETED' ||
        row.activityType === 'PASSWORD_RESET_FAILED' ||
        row.activityType === 'TOTP_RECOVERY_REBOUND'
      ) {
        totalPasswordResets += 1;
      }
    }

    return {
      logs: filtered.slice(offsetVal, offsetVal + limitVal).map((r) => ({ ...r })),
      total: filtered.length,
      kpis: {
        totalSuccessfulLogins,
        totalFailedLogins,
        totalPasswordResets,
      },
    };
  }

  async queryCollection(params: DbQueryParams): Promise<StoredRecord[]> {
    await this.init();
    const target = resolveCollectionTarget(params.collectionPath);
    const rows = this.pool
      ? await this.pgReadTableRows(this.pool, target)
      : Object.entries(this.localData.tables[this.localBucketKey(target)] || {}).map(([id, data]) => ({
          id,
          data: { ...data },
        }));
    return sortAndPaginate(rows, params);
  }

  async countCollection(collectionPath: string, where?: DbWhereFilter[]): Promise<number> {
    const matched = await this.queryCollection({ collectionPath, where });
    return matched.length;
  }

  async setDoc(docPath: string, data: Record<string, unknown>, merge = false): Promise<void> {
    await this.applyBatch([{ type: 'set', path: docPath, data, merge }]);
  }

  async updateDoc(docPath: string, data: Record<string, unknown>): Promise<void> {
    await this.applyBatch([{ type: 'update', path: docPath, data }]);
  }

  async deleteDoc(docPath: string): Promise<void> {
    await this.applyBatch([{ type: 'delete', path: docPath }]);
  }

  async applyBatch(ops: DbWriteOp[]): Promise<void> {
    await this.init();
    const nowIso = new Date().toISOString();

    if (this.pool) {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        for (const op of ops) {
          const target = resolveDocTarget(op.path);
          if (op.type === 'delete') {
            await this.pgDeleteDoc(client, target);
            continue;
          }
          const resolvedData = resolveTimestamps(op.data || {}, nowIso) as Record<string, unknown>;
          if (op.type === 'update') {
            const existing = await this.pgGetDoc(client, target, true);
            if (!existing) {
              throw new Error(`Document does not exist for update: ${op.path}`);
            }
            const nextPayload = applyIncrements(existing.data, resolvedData);
            const merged = { ...existing.data, ...nextPayload };
            await this.pgUpsertDoc(client, target, merged);
          } else {
            const existing = op.merge ? await this.pgGetDoc(client, target, true) : null;
            const nextPayload = applyIncrements(existing?.data || null, resolvedData);
            const finalData = op.merge && existing ? { ...existing.data, ...nextPayload } : nextPayload;
            await this.pgUpsertDoc(client, target, finalData);
          }
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
      return;
    }

    // Local preview atomic staging
    const stagedTables = structuredClone(this.localData.tables);
    for (const op of ops) {
      const target = resolveDocTarget(op.path);
      const bucketKey = this.localBucketKey(target);
      if (!stagedTables[bucketKey]) stagedTables[bucketKey] = {};
      if (op.type === 'delete') {
        delete stagedTables[bucketKey][target.docId];
        continue;
      }
      const resolvedData = resolveTimestamps(op.data || {}, nowIso) as Record<string, unknown>;
      const existing = stagedTables[bucketKey][target.docId] || null;
      if (op.type === 'update') {
        if (!existing) {
          throw new Error(`Document does not exist for update: ${op.path}`);
        }
        const nextPayload = applyIncrements(existing, resolvedData);
        stagedTables[bucketKey][target.docId] = { ...existing, ...nextPayload };
      } else {
        const nextPayload = applyIncrements(op.merge ? existing : null, resolvedData);
        const mergedRecord =
          op.merge && existing ? { ...existing, ...nextPayload } : nextPayload;
        if (
          target.table === 'users' &&
          existing &&
          typeof existing.passwordHash === 'string' &&
          existing.passwordHash &&
          !mergedRecord.passwordHash
        ) {
          mergedRecord.passwordHash = existing.passwordHash;
        }
        stagedTables[bucketKey][target.docId] = mergedRecord;
      }
    }
    this.localData.tables = stagedTables;
    this.saveLocalStore();
  }

  async commitAtomicTransaction(
    reads: Array<{ path: string; existed: boolean; snapshotUpdatedAt?: unknown }>,
    writes: DbWriteOp[]
  ): Promise<void> {
    await this.init();
    const nowIso = new Date().toISOString();

    if (this.pool) {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
        for (const r of reads) {
          const target = resolveDocTarget(r.path);
          const current = await this.pgGetDoc(client, target, true);
          const nowExists = Boolean(current);
          if (nowExists !== r.existed) {
            throw new Error(`Transaction conflict on ${r.path}; please retry.`);
          }
          if (r.existed && r.snapshotUpdatedAt !== undefined && current?.data?.updatedAt !== r.snapshotUpdatedAt) {
            throw new Error(`Concurrent modification detected on ${r.path}; please retry.`);
          }
        }
        for (const op of writes) {
          const target = resolveDocTarget(op.path);
          if (op.type === 'delete') {
            await this.pgDeleteDoc(client, target);
            continue;
          }
          const resolvedData = resolveTimestamps(op.data || {}, nowIso) as Record<string, unknown>;
          if (op.type === 'update') {
            const existing = await this.pgGetDoc(client, target, true);
            if (!existing) throw new Error(`Document does not exist for update: ${op.path}`);
            const nextPayload = applyIncrements(existing.data, resolvedData);
            await this.pgUpsertDoc(client, target, { ...existing.data, ...nextPayload });
          } else {
            const existing = op.merge ? await this.pgGetDoc(client, target, true) : null;
            const nextPayload = applyIncrements(existing?.data || null, resolvedData);
            await this.pgUpsertDoc(
              client,
              target,
              op.merge && existing ? { ...existing.data, ...nextPayload } : nextPayload
            );
          }
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
      return;
    }

    await this.applyBatch(writes);
  }

  async loadPortalStoreFromDb(): Promise<Record<string, unknown> | null> {
    await this.init();
    if (this.pool) {
      const res = await this.pool.query<{ data: Record<string, unknown> }>(
        'SELECT data FROM portal_store WHERE state_key = $1',
        ['main']
      );
      return res.rows[0]?.data || null;
    }
    return this.localData.portalStore;
  }

  queueSavePortalStoreToDb(data: Record<string, unknown>): void {
    this.portalSaveChain = this.portalSaveChain
      .then(async () => {
        await this.init();
        if (this.pool) {
          await this.pool.query(
            `INSERT INTO portal_store (state_key, data, updated_at)
             VALUES ('main', $1::jsonb, NOW())
             ON CONFLICT (state_key) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
            [JSON.stringify(data)]
          );
          return;
        }
        this.localData.portalStore = data;
        this.saveLocalStore();
      })
      .catch((err) => {
        console.error('Failed to persist portal_store to AWS database:', err);
      });
  }

  async exportAllCollections(): Promise<Record<string, unknown>> {
    await this.init();
    const out: Record<string, unknown> = {};
    if (this.pool) {
      for (const [collectionName, tableName] of Object.entries(COLLECTION_TABLE_MAP)) {
        const res = await this.pool.query<{ id: string; data: Record<string, unknown> }>(
          `SELECT id, data FROM ${tableName}`
        );
        out[collectionName] = res.rows.map((r) => {
          if (tableName === 'users') {
            const safeData = { ...r.data };
            delete safeData.passwordHash;
            delete safeData.totpSecretEnc;
            delete safeData.recoveryCodesHashes;
            return { id: r.id, data: safeData };
          }
          return { id: r.id, data: r.data };
        });
      }
      const lineRes = await this.pool.query<{ order_id: string; id: string; data: Record<string, unknown> }>(
        'SELECT order_id, id, data FROM order_items'
      );
      out.orderItems = lineRes.rows.map((r) => ({
        orderId: r.order_id,
        id: r.id,
        data: r.data,
      }));
      return out;
    }

    for (const [bucketKey, docs] of Object.entries(this.localData.tables)) {
      out[bucketKey] = Object.entries(docs).map(([id, data]) => {
        if (bucketKey === 'users') {
          const safeData = { ...data };
          delete safeData.passwordHash;
          delete safeData.totpSecretEnc;
          delete safeData.recoveryCodesHashes;
          return { id, data: safeData };
        }
        return { id, data };
      });
    }
    return out;
  }

  async getPgPool(): Promise<Pool | null> {
    await this.init();
    return this.pool;
  }

  async loadLocalOutstandingStore<T>(): Promise<T | null> {
    await this.init();
    return (this.localData.outstanding as T | undefined) || null;
  }

  async saveLocalOutstandingStore<T extends Record<string, unknown>>(next: T): Promise<void> {
    await this.init();
    this.localData.outstanding = next;
    this.saveLocalStore();
  }

  generateDocId(): string {
    return crypto.randomBytes(10).toString('hex');
  }
}
