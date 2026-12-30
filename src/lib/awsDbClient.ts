import {
  apiUrl,
  ApiBackendUnreachableError,
  createBackendUnreachableError,
  parseApiJson,
} from './apiUrl.ts';
import { getActiveBearerToken, invalidateLocalSession } from './awsAuthClient.ts';

export type DocumentData = Record<string, any>;

export interface AwsDbInstance {
  readonly kind: 'aws-postgresql';
}

const AWS_DB_INSTANCE: AwsDbInstance = { kind: 'aws-postgresql' };

export function getDatabaseClient(): AwsDbInstance {
  return AWS_DB_INSTANCE;
}

export class Timestamp {
  readonly seconds: number;
  readonly nanoseconds: number;
  private readonly iso: string;

  constructor(seconds: number, nanoseconds = 0) {
    this.seconds = seconds;
    this.nanoseconds = nanoseconds;
    this.iso = new Date(seconds * 1000 + Math.floor(nanoseconds / 1e6)).toISOString();
  }

  static now(): Timestamp {
    return Timestamp.fromDate(new Date());
  }

  static fromDate(date: Date): Timestamp {
    const ms = date.getTime();
    return new Timestamp(Math.floor(ms / 1000), (ms % 1000) * 1e6);
  }

  toDate(): Date {
    return new Date(this.iso);
  }

  toMillis(): number {
    return this.toDate().getTime();
  }

  toJSON(): string {
    return this.iso;
  }
}

export function serverTimestamp(): { __awsTimestamp: true } {
  return { __awsTimestamp: true };
}

export function documentId(): string {
  return '__name__';
}

export interface CollectionReference {
  kind: 'collection';
  path: string;
}

export interface DocumentReference {
  kind: 'document';
  id: string;
  path: string;
}

export type QueryConstraint =
  | { type: 'where'; field: string; op: '==' | '!=' | '<' | '<=' | '>' | '>=' | 'in' | 'array-contains'; value: unknown }
  | { type: 'orderBy'; field: string; direction: 'asc' | 'desc' }
  | { type: 'limit'; count: number }
  | { type: 'startAfter'; values: unknown[] };

export interface QueryRef {
  kind: 'query';
  path: string;
  constraints: QueryConstraint[];
}

export interface DocumentSnapshot<T = DocumentData> {
  id: string;
  ref: DocumentReference;
  exists: () => this is QueryDocumentSnapshot<T>;
  data: () => T | undefined;
}

export interface QueryDocumentSnapshot<T = DocumentData> extends DocumentSnapshot<T> {
  id: string;
  ref: DocumentReference;
  data: () => T;
}

export interface QuerySnapshot<T = DocumentData> {
  docs: QueryDocumentSnapshot<T>[];
  empty: boolean;
  size: number;
}

function generateAutoId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '').slice(0, 20);
  }
  return `doc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function normalizeRecordTimestamps(obj: unknown): unknown {
  if (obj === null || obj === undefined) return obj;
  if (Array.isArray(obj)) return obj.map(normalizeRecordTimestamps);
  if (typeof obj === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      out[k] = normalizeRecordTimestamps(v);
    }
    return out;
  }
  return obj;
}

export function collection(_db: AwsDbInstance, ...pathSegments: string[]): CollectionReference {
  return {
    kind: 'collection',
    path: pathSegments.map((s) => s.replace(/^\/+|\/+$/g, '')).join('/'),
  };
}

export function doc(
  dbOrCollection: AwsDbInstance | CollectionReference,
  ...pathSegments: string[]
): DocumentReference {
  if ('kind' in dbOrCollection && dbOrCollection.kind === 'collection') {
    const id = pathSegments[0] ? pathSegments[0].replace(/^\/+|\/+$/g, '') : generateAutoId();
    return {
      kind: 'document',
      id,
      path: `${dbOrCollection.path}/${id}`,
    };
  }
  const clean = pathSegments.map((s) => s.replace(/^\/+|\/+$/g, '')).join('/');
  const parts = clean.split('/');
  const id = parts[parts.length - 1] || '';
  return {
    kind: 'document',
    id,
    path: clean,
  };
}

export function where(
  field: string,
  op: '==' | '!=' | '<' | '<=' | '>' | '>=' | 'in' | 'array-contains',
  value: unknown
): QueryConstraint {
  return { type: 'where', field, op, value };
}

export function orderBy(field: string, direction: 'asc' | 'desc' = 'asc'): QueryConstraint {
  return { type: 'orderBy', field, direction };
}

export function limit(count: number): QueryConstraint {
  return { type: 'limit', count };
}

export function startAfter(...values: unknown[]): QueryConstraint {
  return { type: 'startAfter', values };
}

export function query(
  target: CollectionReference | QueryRef,
  ...constraints: QueryConstraint[]
): QueryRef {
  const existing = target.kind === 'query' ? target.constraints : [];
  return {
    kind: 'query',
    path: target.path,
    constraints: [...existing, ...constraints],
  };
}

const RETRYABLE_READ_ENDPOINTS = new Set([
  '/api/db/doc/get',
  '/api/db/query',
  '/api/db/count',
]);

async function dbPost<T>(endpoint: string, body: Record<string, unknown>): Promise<T> {
  const canRetry = RETRYABLE_READ_ENDPOINTS.has(endpoint);
  const maxAttempts = canRetry ? 3 : 1;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const token = await getActiveBearerToken();
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
      const res = await fetch(apiUrl(endpoint), {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      if ((res.status === 502 || res.status === 503 || res.status === 504) && attempt + 1 < maxAttempts) {
        await new Promise((r) => setTimeout(r, 450 * (attempt + 1)));
        continue;
      }
      const json = await parseApiJson<T>(res, endpoint);
      if (!res.ok) {
        if (res.status === 401 && token) {
          invalidateLocalSession(
            json.error || 'Your session has expired or been invalidated. Please sign in again.'
          );
        }
        throw new Error(json.error || `Database request failed (${res.status}).`);
      }
      return json;
    } catch (err) {
      if (err instanceof ApiBackendUnreachableError) {
        throw err;
      }
      if (err instanceof TypeError) {
        if (attempt + 1 < maxAttempts) {
          await new Promise((r) => setTimeout(r, 450 * (attempt + 1)));
          continue;
        }
        throw createBackendUnreachableError(apiUrl(endpoint), err.message);
      }
      throw err;
    }
  }
  throw createBackendUnreachableError(apiUrl(endpoint), 'Database request failed after retries');
}

const snapshotRefreshListeners = new Set<() => void>();
function emitDbMutated() {
  for (const fn of snapshotRefreshListeners) {
    try {
      fn();
    } catch {
      // Ignore subscriber error
    }
  }
}

function buildQueryBody(q: CollectionReference | QueryRef) {
  const constraints = q.kind === 'query' ? q.constraints : [];
  const whereList: Array<{ field: string; op: string; value: unknown }> = [];
  const orderByList: Array<{ field: string; direction: 'asc' | 'desc' }> = [];
  let limitVal: number | undefined;
  let startAfterRaw: unknown[] | undefined;

  for (const c of constraints) {
    if (c.type === 'where') {
      whereList.push({ field: c.field, op: c.op, value: c.value });
    } else if (c.type === 'orderBy') {
      orderByList.push({ field: c.field, direction: c.direction });
    } else if (c.type === 'limit') {
      limitVal = c.count;
    } else if (c.type === 'startAfter') {
      startAfterRaw = c.values;
    }
  }

  let startAfterValues: unknown[] | undefined;
  if (startAfterRaw && startAfterRaw.length > 0) {
    const first = startAfterRaw[0] as QueryDocumentSnapshot | undefined;
    if (first && typeof first === 'object' && typeof first.data === 'function' && 'id' in first) {
      const d = first.data();
      startAfterValues = orderByList.map((ord) =>
        ord.field === '__name__' || ord.field === 'id' ? first.id : d?.[ord.field]
      );
    } else {
      startAfterValues = startAfterRaw;
    }
  }

  return {
    collectionPath: q.path,
    where: whereList,
    orderBy: orderByList,
    limit: limitVal,
    startAfterValues,
  };
}

export async function getDoc<T = DocumentData>(ref: DocumentReference): Promise<DocumentSnapshot<T>> {
  const res = await dbPost<{ exists: boolean; id: string; data: T | null }>('/api/db/doc/get', {
    path: ref.path,
  });
  const existsFlag = Boolean(res.exists && res.data);
  const dataObj = existsFlag ? (normalizeRecordTimestamps(res.data) as T) : undefined;
  return {
    id: res.id || ref.id,
    ref,
    exists: (() => existsFlag) as DocumentSnapshot<T>['exists'],
    data: () => dataObj,
  };
}

export async function getDocFromServer<T = DocumentData>(ref: DocumentReference): Promise<DocumentSnapshot<T>> {
  return getDoc<T>(ref);
}

export async function getDocs<T = DocumentData>(target: CollectionReference | QueryRef): Promise<QuerySnapshot<T>> {
  const body = buildQueryBody(target);
  const res = await dbPost<{ docs: Array<{ id: string; data: T }> }>('/api/db/query', body);
  const docs: QueryDocumentSnapshot<T>[] = (res.docs || []).map((item) => {
    const docRef: DocumentReference = {
      kind: 'document',
      id: item.id,
      path: `${target.path}/${item.id}`,
    };
    const dataObj = normalizeRecordTimestamps(item.data) as T;
    const snap = {
      id: item.id,
      ref: docRef,
      exists: (() => true) as QueryDocumentSnapshot<T>['exists'],
      data: () => dataObj,
    };
    return snap;
  });
  return {
    docs,
    empty: docs.length === 0,
    size: docs.length,
  };
}

export async function getCountFromServer(target: CollectionReference | QueryRef): Promise<{ data: () => { count: number } }> {
  const body = buildQueryBody(target);
  const res = await dbPost<{ count: number }>('/api/db/count', {
    collectionPath: body.collectionPath,
    where: body.where,
  });
  const count = Number(res.count || 0);
  return {
    data: () => ({ count }),
  };
}

export async function setDoc(
  ref: DocumentReference,
  data: DocumentData,
  options?: { merge?: boolean }
): Promise<void> {
  await dbPost('/api/db/doc/set', {
    path: ref.path,
    data,
    merge: Boolean(options?.merge),
  });
  emitDbMutated();
}

export async function updateDoc(ref: DocumentReference, data: DocumentData): Promise<void> {
  await dbPost('/api/db/doc/update', {
    path: ref.path,
    data,
  });
  emitDbMutated();
}

export async function deleteDoc(ref: DocumentReference): Promise<void> {
  await dbPost('/api/db/doc/delete', {
    path: ref.path,
  });
  emitDbMutated();
}

export interface WriteBatch {
  set: (ref: DocumentReference, data: DocumentData, options?: { merge?: boolean }) => WriteBatch;
  update: (ref: DocumentReference, data: DocumentData) => WriteBatch;
  delete: (ref: DocumentReference) => WriteBatch;
  commit: () => Promise<void>;
}

export function writeBatch(_db: AwsDbInstance): WriteBatch {
  const ops: Array<{ type: 'set' | 'update' | 'delete'; path: string; data?: DocumentData; merge?: boolean }> = [];
  const batch: WriteBatch = {
    set(ref, data, options) {
      ops.push({ type: 'set', path: ref.path, data, merge: Boolean(options?.merge) });
      return batch;
    },
    update(ref, data) {
      ops.push({ type: 'update', path: ref.path, data });
      return batch;
    },
    delete(ref) {
      ops.push({ type: 'delete', path: ref.path });
      return batch;
    },
    async commit() {
      if (ops.length === 0) return;
      await dbPost('/api/db/batch', { ops });
      emitDbMutated();
    },
  };
  return batch;
}

export interface AwsTransaction {
  get: <T = DocumentData>(ref: DocumentReference) => Promise<DocumentSnapshot<T>>;
  set: (ref: DocumentReference, data: DocumentData, options?: { merge?: boolean }) => AwsTransaction;
  update: (ref: DocumentReference, data: DocumentData) => AwsTransaction;
  delete: (ref: DocumentReference) => AwsTransaction;
}

export async function runTransaction<T>(
  _db: AwsDbInstance,
  updateFunction: (tx: AwsTransaction) => Promise<T>
): Promise<T> {
  const reads: Array<{ path: string; existed: boolean; snapshotUpdatedAt?: unknown }> = [];
  const writes: Array<{ type: 'set' | 'update' | 'delete'; path: string; data?: DocumentData; merge?: boolean }> = [];

  const tx: AwsTransaction = {
    async get<D = DocumentData>(ref: DocumentReference) {
      const snap = await getDoc<D>(ref);
      reads.push({
        path: ref.path,
        existed: snap.exists(),
        snapshotUpdatedAt: (snap.data() as Record<string, unknown> | undefined)?.updatedAt,
      });
      return snap;
    },
    set(ref, data, options) {
      writes.push({ type: 'set', path: ref.path, data, merge: Boolean(options?.merge) });
      return tx;
    },
    update(ref, data) {
      writes.push({ type: 'update', path: ref.path, data });
      return tx;
    },
    delete(ref) {
      writes.push({ type: 'delete', path: ref.path });
      return tx;
    },
  };

  const result = await updateFunction(tx);
  if (writes.length > 0) {
    await dbPost('/api/db/tx/commit', { reads, writes });
    emitDbMutated();
  }
  return result;
}

export function onSnapshot<T = DocumentData>(
  ref: DocumentReference,
  onNext: (snapshot: DocumentSnapshot<T>) => void,
  onError?: (error: Error) => void
): () => void {
  let cancelled = false;
  const run = async () => {
    if (cancelled) return;
    try {
      const snap = await getDoc<T>(ref);
      if (!cancelled) onNext(snap);
    } catch (err) {
      if (!cancelled && onError) {
        onError(err instanceof Error ? err : new Error(String(err)));
      }
    }
  };
  void run();
  const refresh = () => {
    void run();
  };
  snapshotRefreshListeners.add(refresh);
  const interval = setInterval(() => {
    if (typeof document === 'undefined' || !document.hidden) {
      void run();
    }
  }, 15_000);
  return () => {
    cancelled = true;
    snapshotRefreshListeners.delete(refresh);
    clearInterval(interval);
  };
}
