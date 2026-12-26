import { collection, doc, serverTimestamp, setDoc, writeBatch } from './awsDbClient';
import { db, handleFirestoreError, OperationType } from './firebase';
import { sanitizeString } from './validation';
import { FIELD_LIMITS, type AuditAction } from '../types';

export function createUniqueAuditLogId(): string {
  const ts = Date.now().toString(36);
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
      : `${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 10)}`;
  return `aud_${ts}_${rand}`;
}

export interface AuditLogInput {
  actorUid: string;
  actorEmail: string;
  actorName?: string;
  action: AuditAction;
  targetType: 'user' | 'order' | 'item' | 'customer' | 'conversion' | 'stock' | 'auth';
  targetId: string;
  summary: string;
  dealerId?: string;
  dealerName?: string;
  fieldModified?: string;
  previousValue?: string;
  updatedValue?: string;
}

export function buildAuditPayload(params: AuditLogInput): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    actorUid: params.actorUid,
    actorEmail: sanitizeString(params.actorEmail, FIELD_LIMITS.customerEmailMax),
    action: params.action,
    targetType: params.targetType,
    targetId: sanitizeString(params.targetId, 128),
    summary: sanitizeString(params.summary, FIELD_LIMITS.summaryMax),
    createdAt: serverTimestamp(),
  };
  if (params.actorName !== undefined) {
    payload.actorName = sanitizeString(params.actorName, FIELD_LIMITS.displayNameMax);
  }
  if (params.dealerId !== undefined) {
    payload.dealerId = sanitizeString(params.dealerId, FIELD_LIMITS.codeMax);
  }
  if (params.dealerName !== undefined) {
    payload.dealerName = sanitizeString(params.dealerName, FIELD_LIMITS.customerNameMax);
  }
  if (params.fieldModified !== undefined) {
    payload.fieldModified = sanitizeString(params.fieldModified, 60);
  }
  if (params.previousValue !== undefined) {
    payload.previousValue = sanitizeString(params.previousValue, 200);
  }
  if (params.updatedValue !== undefined) {
    payload.updatedValue = sanitizeString(params.updatedValue, 200);
  }
  return payload;
}

export async function recordAuditLog(params: AuditLogInput): Promise<void> {
  const payload = buildAuditPayload(params);

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const logRef = doc(collection(db, 'auditLogs'), createUniqueAuditLogId());
      await setDoc(logRef, payload);
      return;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (attempt === 0 && msg.includes('already exists')) {
        continue;
      }
      handleFirestoreError(error, OperationType.CREATE, 'auditLogs');
    }
  }
}

/**
 * Commits multiple audit log entries in Firestore batches (400 per batch)
 * to avoid slow sequential network round-trips during bulk imports.
 */
export async function recordAuditLogsBatch(entries: AuditLogInput[]): Promise<void> {
  if (entries.length === 0) return;
  const BATCH_LIMIT = 400;
  for (let i = 0; i < entries.length; i += BATCH_LIMIT) {
    const chunk = entries.slice(i, i + BATCH_LIMIT);
    const batch = writeBatch(db);
    for (const entry of chunk) {
      const logRef = doc(collection(db, 'auditLogs'), createUniqueAuditLogId());
      batch.set(logRef, buildAuditPayload(entry));
    }
    try {
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, 'auditLogs');
    }
  }
}
