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
] as const;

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
  } = { tables: {}, portalStore: null };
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
        };
        this.localData = {
          tables: parsed.tables || {},
          portalStore: parsed.portalStore || null,
        };
      }
    } catch (err) {
      if (this.switchToTmpStorePathIfNeeded(err)) {
        this.loadLocalStore();
        return;
      }
      console.error('Failed to read local AWS store, starting clean:', err);
      this.localData = { tables: {}, portalStore: null };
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
      case 'users':
        await client.query(
          `INSERT INTO users (id, email, display_name, role, account_status, two_factor_verified, password_hash, data, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, NOW())
           ON CONFLICT (id) DO UPDATE SET
             email = EXCLUDED.email,
             display_name = EXCLUDED.display_name,
             role = EXCLUDED.role,
             account_status = EXCLUDED.account_status,
             two_factor_verified = EXCLUDED.two_factor_verified,
             password_hash = CASE WHEN EXCLUDED.password_hash <> '' THEN EXCLUDED.password_hash ELSE users.password_hash END,
             data = EXCLUDED.data,
             updated_at = NOW()`,
          [
            target.docId,
            String(data.email || '').toLowerCase(),
            String(data.displayName || ''),
            String(data.role || 'viewer'),
            String(data.accountStatus || 'active'),
            Boolean(data.twoFactorVerified),
            String(data.passwordHash || ''),
            payload,
          ]
        );
        return;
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

  async getUserPasswordRecordByEmail(
    email: string
  ): Promise<{ id: string; data: Record<string, unknown>; passwordHash: string } | null> {
    await this.init();
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail) return null;
    if (this.pool) {
      const res = await this.pool.query<{
        id: string;
        data: Record<string, unknown>;
        password_hash: string;
      }>(
        `SELECT id, data, password_hash
         FROM users
         WHERE LOWER(email) = $1
         ORDER BY (COALESCE(password_hash, '') LIKE 'scrypt$%') DESC, updated_at DESC
         LIMIT 1`,
        [cleanEmail]
      );
      if (!res.rows[0]) return null;
      return {
        id: res.rows[0].id,
        data: res.rows[0].data,
        passwordHash: res.rows[0].password_hash || String(res.rows[0].data?.passwordHash || ''),
      };
    }
    const usersTable = this.localData.tables.users || {};
    let fallbackMatch: { id: string; data: Record<string, unknown>; passwordHash: string } | null = null;
    for (const [id, data] of Object.entries(usersTable)) {
      if (String(data.email || '').trim().toLowerCase() === cleanEmail) {
        const pwdHash = String(data.passwordHash || '');
        const candidate = { id, data: { ...data }, passwordHash: pwdHash };
        if (pwdHash.startsWith('scrypt$')) {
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
          twoFactorVerified: false,
          twoFactorMethod: 'totp',
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        await this.pool.query(
          `INSERT INTO users (id, email, display_name, role, account_status, two_factor_verified, password_hash, data, created_at, updated_at)
           VALUES ($1, $2, $3, 'viewer', 'active', FALSE, $4, $5::jsonb, NOW(), NOW())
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
      twoFactorVerified: false,
      twoFactorMethod: 'totp',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.localData.tables.users[uid] = { ...prev, passwordHash };
    this.saveLocalStore();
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
          return { id, data: safeData };
        }
        return { id, data };
      });
    }
    return out;
  }

  generateDocId(): string {
    return crypto.randomBytes(10).toString('hex');
  }
}
