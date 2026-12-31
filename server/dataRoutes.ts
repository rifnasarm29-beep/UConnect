import type { Express, Request, Response } from 'express';
import {
  resolveCollectionTarget,
  resolveDocTarget,
  type AwsDatabaseService,
  type DbOrderBy,
  type DbWhereFilter,
  type DbWriteOp,
  type StoredRecord,
} from './awsDb.ts';
import {
  verifyBearerStaffIdentity,
  type AwsAuthConfig,
  type StaffAuthIdentity,
} from './awsAuth.ts';

interface StaffContext {
  identity: StaffAuthIdentity;
  profile: Record<string, unknown> | null;
  isSuperAdmin: boolean;
  isActiveVerified: boolean;
  role: string;
}

function sanitizeRecordForClient(table: string, rec: StoredRecord): StoredRecord {
  if (table !== 'users') return rec;
  const copy = { ...rec.data };
  delete copy.passwordHash;
  delete copy.totpSecretEnc;
  delete copy.recoveryCodesHashes;
  return { id: rec.id, data: copy };
}

export function mountAwsDataRoutes(app: Express, authCfg: AwsAuthConfig, db: AwsDatabaseService) {
  async function loadStaffContext(req: Request): Promise<
    | { ok: true; ctx: StaffContext }
    | { ok: false; status: number; error: string }
  > {
    const authRes = await verifyBearerStaffIdentity(req, authCfg);
    if (!authRes.ok) return authRes;

    const { identity } = authRes;
    const userDoc = await db.getDoc(`users/${identity.uid}`);
    const profile = userDoc?.data || null;
    const role = String(profile?.role || 'viewer');
    const isSuperAdmin =
      identity.email.toLowerCase() === authCfg.salesAdminEmail.toLowerCase() ||
      role === 'super_admin';
    const isActiveVerified =
      Boolean(profile) &&
      profile?.accountStatus === 'active' &&
      profile?.twoFactorVerified === true;

    return {
      ok: true,
      ctx: {
        identity,
        profile,
        isSuperAdmin,
        isActiveVerified,
        role,
      },
    };
  }

  function hasSalesAccess(ctx: StaffContext): boolean {
    if (ctx.isSuperAdmin) return true;
    if (!ctx.isActiveVerified) return false;
    if (typeof ctx.profile?.canAccessSalesOrder === 'boolean') {
      return ctx.profile.canAccessSalesOrder;
    }
    return ctx.role === 'master_user' || ctx.role === 'manager' || ctx.role === 'asm' || ctx.role === 'operator';
  }

  function canReadCollection(ctx: StaffContext, table: string): boolean {
    if (table === 'health_checks') return true;
    if (ctx.isSuperAdmin) return true;
    if (!ctx.isActiveVerified) return false;
    switch (table) {
      case 'users':
        return ctx.role === 'master_user' || ctx.role === 'manager';
      case 'orders':
      case 'order_items':
      case 'series_counters':
        return hasSalesAccess(ctx);
      case 'item_master':
      case 'item_import_history':
      case 'item_code_conversions':
      case 'item_conversion_import_history':
      case 'customer_master':
      case 'customer_import_history':
      case 'stock_balances':
      case 'stock_items':
      case 'stock_movements':
      case 'stock_upload_history':
        return true;
      case 'audit_logs':
        return true;
      default:
        return false;
    }
  }

  function canReadDoc(ctx: StaffContext, table: string, docId: string): boolean {
    if (table === 'health_checks') return true;
    if (ctx.isSuperAdmin) return true;
    if (table === 'users' && docId === ctx.identity.uid) return true;
    return canReadCollection(ctx, table);
  }

  async function canWriteOp(ctx: StaffContext, op: DbWriteOp): Promise<{ ok: boolean; error?: string }> {
    const target = resolveDocTarget(op.path);
    const table = target.table;

    if (table === 'audit_logs') {
      if (op.type !== 'set') {
        return { ok: false, error: 'Audit logs are immutable and cannot be modified or deleted.' };
      }
      if (!ctx.isSuperAdmin && String(op.data?.actorUid || '') !== ctx.identity.uid) {
        return { ok: false, error: 'Audit log actorUid must match your signed-in account.' };
      }
      return { ok: true };
    }

    if (table === 'users') {
      if (op.data) {
        for (const forbiddenSecretKey of ['passwordHash', 'totpSecretEnc', 'recoveryCodesHashes']) {
          if (forbiddenSecretKey in op.data) {
            return {
              ok: false,
              error: `Direct modification of ${forbiddenSecretKey} is forbidden; use authentication endpoints.`,
            };
          }
        }
      }
      const existing = await db.getDoc(op.path);
      if (op.data && 'authMethod' in op.data) {
        const currentMethod = existing?.data?.authMethod || 'EMAIL';
        if (op.data.authMethod !== currentMethod) {
          return {
            ok: false,
            error: 'Authentication method cannot be altered directly; use the authenticated Change Authentication Method flow.',
          };
        }
      }
      if (ctx.isSuperAdmin) return { ok: true };
      if (target.docId !== ctx.identity.uid || op.type === 'delete') {
        return { ok: false, error: 'Only the Super User can modify or delete other staff accounts.' };
      }
      if (!existing) {
        const reqRole = String(op.data?.role || 'viewer');
        if (reqRole !== 'operator' && reqRole !== 'viewer') {
          return { ok: false, error: 'Self-onboarding role can only be operator or viewer.' };
        }
        return { ok: true };
      }
      // Prevent privilege escalation on self-update
      const protectedKeys = [
        'role',
        'accountStatus',
        'authMethod',
        'canAccessSalesOrder',
        'canEditCustomerMaster',
        'canEditItemMaster',
        'canManageStock',
        'authorizedRegions',
        'primaryRegion',
      ];
      for (const k of protectedKeys) {
        if (op.data && k in op.data && JSON.stringify(op.data[k]) !== JSON.stringify(existing.data[k])) {
          return { ok: false, error: `You do not have permission to change ${k}.` };
        }
      }
      return { ok: true };
    }

    if (ctx.isSuperAdmin) return { ok: true };
    if (!ctx.isActiveVerified) {
      return { ok: false, error: 'Account must be active and 2FA-verified before modifying records.' };
    }

    switch (table) {
      case 'orders': {
        if (!hasSalesAccess(ctx)) {
          return { ok: false, error: 'You do not have Sales Order permission.' };
        }
        if (op.type === 'delete') {
          const existing = await db.getDoc(op.path);
          if (!existing || (existing.data.createdBy !== ctx.identity.uid && ctx.role !== 'manager' && ctx.role !== 'master_user')) {
            return { ok: false, error: 'Only managers or the order creator can delete this order.' };
          }
        }
        return { ok: true };
      }
      case 'order_items':
      case 'series_counters':
        return hasSalesAccess(ctx)
          ? { ok: true }
          : { ok: false, error: 'Sales Order permission required.' };
      case 'item_master':
      case 'item_import_history':
      case 'item_code_conversions':
      case 'item_conversion_import_history':
        return ctx.role === 'master_user' || ctx.profile?.canEditItemMaster === true
          ? { ok: true }
          : { ok: false, error: 'Item Master edit permission required.' };
      case 'customer_master':
      case 'customer_import_history':
        return ctx.role === 'master_user' ||
          ctx.profile?.canEditCustomerMaster === true ||
          (ctx.role === 'operator' && op.type !== 'delete')
          ? { ok: true }
          : { ok: false, error: 'Customer Master edit permission required.' };
      case 'stock_balances':
      case 'stock_items':
      case 'stock_movements':
      case 'stock_upload_history':
        return ctx.role === 'master_user' ||
          ctx.role === 'manager' ||
          ctx.profile?.canManageStock === true ||
          hasSalesAccess(ctx)
          ? { ok: true }
          : { ok: false, error: 'Stock management permission required.' };
      default:
        return { ok: false, error: `Write operation not permitted on ${table}.` };
    }
  }

  // Health probe alias for client startup connection validation
  app.get('/api/db/ping', (_req: Request, res: Response) => {
    res.json({ ok: true, databaseMode: db.getMode() });
  });

  // Get single document
  app.post('/api/db/doc/get', async (req: Request, res: Response) => {
    const pathStr = typeof req.body?.path === 'string' ? req.body.path : '';
    if (!pathStr) {
      res.status(400).json({ error: 'Document path is required.' });
      return;
    }
    try {
      const target = resolveDocTarget(pathStr);
      if (target.table === 'health_checks') {
        res.json({ exists: true, id: target.docId, data: { ok: true, mode: db.getMode() } });
        return;
      }
      const ctxRes = await loadStaffContext(req);
      if (!ctxRes.ok) {
        res.status(ctxRes.status).json({ error: ctxRes.error });
        return;
      }
      if (!canReadDoc(ctxRes.ctx, target.table, target.docId)) {
        res.status(403).json({ error: 'Missing or insufficient permissions.' });
        return;
      }
      const rec = await db.getDoc(pathStr);
      if (!rec) {
        res.json({ exists: false, id: target.docId, data: null });
        return;
      }
      const clean = sanitizeRecordForClient(target.table, rec);
      res.json({ exists: true, id: clean.id, data: clean.data });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to fetch document.' });
    }
  });

  // Query collection
  app.post('/api/db/query', async (req: Request, res: Response) => {
    const ctxRes = await loadStaffContext(req);
    if (!ctxRes.ok) {
      res.status(ctxRes.status).json({ error: ctxRes.error });
      return;
    }
    const collectionPath = typeof req.body?.collectionPath === 'string' ? req.body.collectionPath : '';
    const where = Array.isArray(req.body?.where) ? (req.body.where as DbWhereFilter[]) : [];
    const orderBy = Array.isArray(req.body?.orderBy) ? (req.body.orderBy as DbOrderBy[]) : [];
    const limit = typeof req.body?.limit === 'number' ? req.body.limit : undefined;
    const startAfterValues = Array.isArray(req.body?.startAfterValues) ? req.body.startAfterValues : undefined;

    try {
      const target = resolveCollectionTarget(collectionPath);
      if (!canReadCollection(ctxRes.ctx, target.table)) {
        res.status(403).json({ error: 'Missing or insufficient permissions.' });
        return;
      }

      // Enforce row-level scoping for non-admin audit logs & operator orders
      const effectiveWhere = [...where];
      if (!ctxRes.ctx.isSuperAdmin) {
        if (target.table === 'audit_logs' && !effectiveWhere.some((f) => f.field === 'actorUid')) {
          effectiveWhere.push({ field: 'actorUid', op: '==', value: ctxRes.ctx.identity.uid });
        }
        if (
          target.table === 'orders' &&
          ctxRes.ctx.role === 'operator' &&
          !effectiveWhere.some((f) => f.field === 'createdBy')
        ) {
          effectiveWhere.push({ field: 'createdBy', op: '==', value: ctxRes.ctx.identity.uid });
        }
      }

      const docs = await db.queryCollection({
        collectionPath,
        where: effectiveWhere,
        orderBy,
        limit,
        startAfterValues,
      });

      res.json({
        docs: docs.map((d) => sanitizeRecordForClient(target.table, d)),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Query failed.' });
    }
  });

  // Count collection
  app.post('/api/db/count', async (req: Request, res: Response) => {
    const ctxRes = await loadStaffContext(req);
    if (!ctxRes.ok) {
      res.status(ctxRes.status).json({ error: ctxRes.error });
      return;
    }
    const collectionPath = typeof req.body?.collectionPath === 'string' ? req.body.collectionPath : '';
    const where = Array.isArray(req.body?.where) ? (req.body.where as DbWhereFilter[]) : [];
    try {
      const target = resolveCollectionTarget(collectionPath);
      if (!canReadCollection(ctxRes.ctx, target.table)) {
        res.status(403).json({ error: 'Missing or insufficient permissions.' });
        return;
      }
      const effectiveWhere = [...where];
      if (!ctxRes.ctx.isSuperAdmin && target.table === 'orders' && ctxRes.ctx.role === 'operator') {
        if (!effectiveWhere.some((f) => f.field === 'createdBy')) {
          effectiveWhere.push({ field: 'createdBy', op: '==', value: ctxRes.ctx.identity.uid });
        }
      }
      const count = await db.countCollection(collectionPath, effectiveWhere);
      res.json({ count });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Count query failed.' });
    }
  });

  // Set document
  app.post('/api/db/doc/set', async (req: Request, res: Response) => {
    const ctxRes = await loadStaffContext(req);
    if (!ctxRes.ok) {
      res.status(ctxRes.status).json({ error: ctxRes.error });
      return;
    }
    const docPath = typeof req.body?.path === 'string' ? req.body.path : '';
    const data = req.body?.data && typeof req.body.data === 'object' ? (req.body.data as Record<string, unknown>) : null;
    const merge = Boolean(req.body?.merge);
    if (!docPath || !data) {
      res.status(400).json({ error: 'Document path and data object are required.' });
      return;
    }
    try {
      const perm = await canWriteOp(ctxRes.ctx, { type: 'set', path: docPath, data, merge });
      if (!perm.ok) {
        res.status(403).json({ error: perm.error || 'Missing or insufficient permissions.' });
        return;
      }
      await db.setDoc(docPath, data, merge);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to save document.' });
    }
  });

  // Update document
  app.post('/api/db/doc/update', async (req: Request, res: Response) => {
    const ctxRes = await loadStaffContext(req);
    if (!ctxRes.ok) {
      res.status(ctxRes.status).json({ error: ctxRes.error });
      return;
    }
    const docPath = typeof req.body?.path === 'string' ? req.body.path : '';
    const data = req.body?.data && typeof req.body.data === 'object' ? (req.body.data as Record<string, unknown>) : null;
    if (!docPath || !data) {
      res.status(400).json({ error: 'Document path and data object are required.' });
      return;
    }
    try {
      const perm = await canWriteOp(ctxRes.ctx, { type: 'update', path: docPath, data });
      if (!perm.ok) {
        res.status(403).json({ error: perm.error || 'Missing or insufficient permissions.' });
        return;
      }
      await db.updateDoc(docPath, data);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to update document.' });
    }
  });

  // Delete document
  app.post('/api/db/doc/delete', async (req: Request, res: Response) => {
    const ctxRes = await loadStaffContext(req);
    if (!ctxRes.ok) {
      res.status(ctxRes.status).json({ error: ctxRes.error });
      return;
    }
    const docPath = typeof req.body?.path === 'string' ? req.body.path : '';
    if (!docPath) {
      res.status(400).json({ error: 'Document path is required.' });
      return;
    }
    try {
      const perm = await canWriteOp(ctxRes.ctx, { type: 'delete', path: docPath });
      if (!perm.ok) {
        res.status(403).json({ error: perm.error || 'Missing or insufficient permissions.' });
        return;
      }
      await db.deleteDoc(docPath);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to delete document.' });
    }
  });

  // Batch write
  app.post('/api/db/batch', async (req: Request, res: Response) => {
    const ctxRes = await loadStaffContext(req);
    if (!ctxRes.ok) {
      res.status(ctxRes.status).json({ error: ctxRes.error });
      return;
    }
    const ops = Array.isArray(req.body?.ops) ? (req.body.ops as DbWriteOp[]) : null;
    if (!ops || ops.length === 0 || ops.length > 600) {
      res.status(400).json({ error: 'Batch must contain between 1 and 600 operations.' });
      return;
    }
    try {
      for (const op of ops) {
        const perm = await canWriteOp(ctxRes.ctx, op);
        if (!perm.ok) {
          res.status(403).json({ error: perm.error || 'Missing or insufficient permissions.' });
          return;
        }
      }
      await db.applyBatch(ops);
      res.json({ ok: true, count: ops.length });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Batch commit failed.' });
    }
  });

  // Atomic ACID transaction commit
  app.post('/api/db/tx/commit', async (req: Request, res: Response) => {
    const ctxRes = await loadStaffContext(req);
    if (!ctxRes.ok) {
      res.status(ctxRes.status).json({ error: ctxRes.error });
      return;
    }
    const reads = Array.isArray(req.body?.reads)
      ? (req.body.reads as Array<{ path: string; existed: boolean; snapshotUpdatedAt?: unknown }>)
      : [];
    const writes = Array.isArray(req.body?.writes) ? (req.body.writes as DbWriteOp[]) : [];
    if (writes.length > 500) {
      res.status(400).json({ error: 'Transaction exceeds maximum operation limit.' });
      return;
    }
    try {
      for (const op of writes) {
        const perm = await canWriteOp(ctxRes.ctx, op);
        if (!perm.ok) {
          res.status(403).json({ error: perm.error || 'Missing or insufficient permissions.' });
          return;
        }
      }
      await db.commitAtomicTransaction(reads, writes);
      res.json({ ok: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Transaction failed.';
      const status = msg.includes('conflict') || msg.includes('Concurrent') ? 409 : 400;
      res.status(status).json({ error: msg });
    }
  });
}
