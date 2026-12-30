import React, { useMemo, useState } from 'react';
import {
  deleteDoc,
  doc,
  serverTimestamp,
  updateDoc,
  writeBatch,
} from '../lib/awsDbClient';
import {
  Ban,
  CheckCircle2,
  Download,
  History,
  KeyRound,
  Layers,
  MapPin,
  Search,
  ShieldCheck,
  Trash2,
  UserCheck,
} from 'lucide-react';
import { apiFetch } from '../lib/apiUrl';
import { getActiveBearerToken } from '../lib/awsAuthClient';
import { recordAuditLog, recordAuditLogsBatch } from '../lib/audit';
import { db, handleDatabaseError, OperationType } from '../lib/dbClient';
import { AuthHistoryPanel } from './AuthHistoryPanel';
import {
  formatRoleLabel,
  getDefaultPermissionsForRole,
  resolveAuthorizedRegions,
  resolveConfiguredModulePermissions,
} from '../lib/permissions';
import { formatTimestamp } from '../lib/validation';
import {
  REGION_CODES,
  SUPER_ADMIN_EMAIL,
  type AccountStatus,
  type AuditAction,
  type AuditLogRecord,
  type RegionCode,
  type UserAccount,
  type UserRole,
} from '../types';

interface SuperUserConsoleProps {
  users: UserAccount[];
  usersLoading: boolean;
  usersTotalCount?: number | null;
  hasMoreUsers?: boolean;
  loadingMoreUsers?: boolean;
  onLoadMoreUsers?: () => void;
  onRefreshUsers?: () => void;
  currentUser: UserAccount;
  auditLogs: AuditLogRecord[];
}

type BulkModuleTarget = 'sales_order' | 'item_master' | 'customer_master' | 'stock_management';
type AssignableUserRole = 'master_user' | 'manager' | 'asm' | 'operator' | 'viewer';

const PERMISSION_AUDIT_ACTIONS = new Set<AuditAction>([
  'USER_ROLE_CHANGED',
  'SALES_ORDER_ACCESS_GRANTED',
  'SALES_ORDER_ACCESS_REVOKED',
  'ITEM_ACCESS_GRANTED',
  'ITEM_ACCESS_REVOKED',
  'CUSTOMER_ACCESS_GRANTED',
  'CUSTOMER_ACCESS_REVOKED',
  'STOCK_ACCESS_GRANTED',
  'STOCK_ACCESS_REVOKED',
  'ROLE_BULK_ACCESS_UPDATED',
  'REGION_ACCESS_UPDATED',
]);

const MODULE_LABELS: Record<BulkModuleTarget, string> = {
  sales_order: 'Sales Order',
  item_master: 'Item Master',
  customer_master: 'Customer Master',
  stock_management: 'Stock Management',
};

export const SuperUserConsole: React.FC<SuperUserConsoleProps> = ({
  users,
  usersLoading,
  usersTotalCount = null,
  hasMoreUsers = false,
  loadingMoreUsers = false,
  onLoadMoreUsers,
  onRefreshUsers,
  currentUser,
  auditLogs,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | AccountStatus>('all');
  const [roleFilter, setRoleFilter] = useState<'all' | UserRole>('all');
  const [busyUid, setBusyUid] = useState<string | null>(null);
  const [confirmDeleteUid, setConfirmDeleteUid] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const [bulkRole, setBulkRole] = useState<AssignableUserRole>('operator');
  const [bulkModule, setBulkModule] = useState<BulkModuleTarget>('sales_order');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [downloadingBackup, setDownloadingBackup] = useState(false);

  const isDesignatedSuperAdmin =
    currentUser.email.toLowerCase() === SUPER_ADMIN_EMAIL.toLowerCase();

  const handleDownloadFullBackupZip = async () => {
    if (!isDesignatedSuperAdmin) return;
    setDownloadingBackup(true);
    setError(null);
    setStatusMessage(null);
    try {
      const token = await getActiveBearerToken();
      if (!token) throw new Error('Authentication session required.');
      const res = await apiFetch('/api/admin/export-bundle.zip', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errJson.error || `Export failed (${res.status}).`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `uconnect-code-and-db-${new Date().toISOString().slice(0, 10)}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setStatusMessage('Downloaded complete web application code & database backup (.zip).');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to export backup archive.');
    } finally {
      setDownloadingBackup(false);
    }
  };

  const [regionDrafts, setRegionDrafts] = useState<
    Record<string, { primaryRegion: RegionCode | ''; authorizedRegions: RegionCode[] }>
  >({});

  const getRegionDraft = (user: UserAccount) => {
    if (regionDrafts[user.uid]) return regionDrafts[user.uid];
    const resolved = resolveAuthorizedRegions(user, false);
    const primary = (user.primaryRegion || resolved[0] || '') as RegionCode | '';
    return {
      primaryRegion: primary,
      authorizedRegions: resolved,
    };
  };

  const handleRegionPrimaryChange = (user: UserAccount, nextPrimary: RegionCode | '') => {
    const current = getRegionDraft(user);
    const nextAuthorized = nextPrimary
      ? Array.from(new Set<RegionCode>([nextPrimary, ...current.authorizedRegions]))
      : current.authorizedRegions;
    setRegionDrafts((prev) => ({
      ...prev,
      [user.uid]: { primaryRegion: nextPrimary, authorizedRegions: nextAuthorized },
    }));
  };

  const handleToggleAuthorizedRegion = (user: UserAccount, region: RegionCode) => {
    const current = getRegionDraft(user);
    const exists = current.authorizedRegions.includes(region);
    let nextAuthorized: RegionCode[];
    let nextPrimary = current.primaryRegion;
    if (exists) {
      nextAuthorized = current.authorizedRegions.filter((r) => r !== region);
      if (nextPrimary === region) {
        nextPrimary = nextAuthorized[0] || '';
      }
    } else {
      nextAuthorized = [...current.authorizedRegions, region].sort();
      if (!nextPrimary) nextPrimary = region;
    }
    setRegionDrafts((prev) => ({
      ...prev,
      [user.uid]: { primaryRegion: nextPrimary, authorizedRegions: nextAuthorized },
    }));
  };

  const handleSaveRegionAccess = async (target: UserAccount) => {
    if (target.email.toLowerCase() === SUPER_ADMIN_EMAIL.toLowerCase()) return;
    const draft = getRegionDraft(target);
    const normalizedRegions = Array.from(
      new Set<RegionCode>(
        draft.primaryRegion
          ? [draft.primaryRegion, ...draft.authorizedRegions]
          : draft.authorizedRegions
      )
    ).sort();
    const prevRegions = resolveAuthorizedRegions(target, false);
    const nowIso = new Date().toISOString();
    setBusyUid(target.uid);
    setError(null);
    setStatusMessage(null);
    try {
      await updateDoc(doc(db, 'users', target.uid), {
        primaryRegion: draft.primaryRegion,
        authorizedRegions: normalizedRegions,
        regionAccessUpdatedBy: currentUser.email,
        regionAccessUpdatedAt: nowIso,
        lastControlledBy: currentUser.email,
        updatedAt: serverTimestamp(),
      });
      await recordAuditLog({
        actorUid: currentUser.uid,
        actorEmail: currentUser.email,
        actorName: currentUser.displayName,
        action: 'REGION_ACCESS_UPDATED',
        targetType: 'user',
        targetId: target.uid,
        fieldModified: 'authorizedRegions',
        previousValue: prevRegions.length ? prevRegions.join(', ') : 'None',
        updatedValue: normalizedRegions.length ? normalizedRegions.join(', ') : 'None',
        summary: `Updated region access for ${target.displayName} (${target.email}): primary ${draft.primaryRegion || 'None'}, authorized [${normalizedRegions.join(', ') || 'None'}]`,
      });
      setRegionDrafts((prev) => {
        const next = { ...prev };
        delete next[target.uid];
        return next;
      });
      setStatusMessage(
        `Saved regional access (${normalizedRegions.join(', ') || 'None'}) for ${target.displayName}.`
      );
      onRefreshUsers?.();
    } catch (err) {
      try {
        handleDatabaseError(err, OperationType.UPDATE, `users/${target.uid}`);
      } catch (wrapped) {
        setError(wrapped instanceof Error ? wrapped.message : 'Unable to save region access.');
      }
    } finally {
      setBusyUid(null);
    }
  };

  const stats = useMemo(() => {
    let active = 0;
    let suspended = 0;
    let salesOrderEnabled = 0;
    let itemMasterEnabled = 0;
    let customerMasterEnabled = 0;

    for (const user of users) {
      if (user.accountStatus === 'active') active += 1;
      if (user.accountStatus === 'suspended') suspended += 1;
      const isTargetSuperAdmin =
        user.email.toLowerCase() === SUPER_ADMIN_EMAIL.toLowerCase();
      const configured = resolveConfiguredModulePermissions(user, isTargetSuperAdmin);
      if (configured.salesOrder) salesOrderEnabled += 1;
      if (configured.itemMaster) itemMasterEnabled += 1;
      if (configured.customerMaster) customerMasterEnabled += 1;
    }

    return {
      total: users.length,
      active,
      suspended,
      salesOrderEnabled,
      itemMasterEnabled,
      customerMasterEnabled,
    };
  }, [users]);

  const filteredUsers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return users.filter((u) => {
      if (statusFilter !== 'all' && u.accountStatus !== statusFilter) return false;
      if (roleFilter !== 'all' && u.role !== roleFilter) return false;
      if (!q) return true;
      return (
        (u.displayName || '').toLowerCase().includes(q) ||
        (u.email || '').toLowerCase().includes(q) ||
        (u.department || '').toLowerCase().includes(q)
      );
    });
  }, [users, searchQuery, statusFilter, roleFilter]);

  const bulkTargetUsers = useMemo(() => {
    return users.filter(
      (u) =>
        u.email.toLowerCase() !== SUPER_ADMIN_EMAIL.toLowerCase() &&
        u.uid !== currentUser.uid &&
        u.role === bulkRole
    );
  }, [users, bulkRole, currentUser.uid]);

  const recentPermissionAuditLogs = useMemo(() => {
    return auditLogs
      .filter((entry) => PERMISSION_AUDIT_ACTIONS.has(entry.action))
      .slice(0, 20);
  }, [auditLogs]);

  const handleChangeRole = async (target: UserAccount, nextRole: AssignableUserRole) => {
    if (target.email.toLowerCase() === SUPER_ADMIN_EMAIL.toLowerCase()) return;
    if (target.role === nextRole) return;
    const defaults = getDefaultPermissionsForRole(nextRole);
    const nowIso = new Date().toISOString();
    setBusyUid(target.uid);
    setError(null);
    setStatusMessage(null);
    try {
      await updateDoc(doc(db, 'users', target.uid), {
        role: nextRole,
        canAccessSalesOrder: defaults.canAccessSalesOrder,
        salesOrderAccessUpdatedBy: currentUser.email,
        salesOrderAccessUpdatedAt: nowIso,
        canEditItemMaster: defaults.canEditItemMaster,
        itemMasterAccessUpdatedBy: currentUser.email,
        itemMasterAccessUpdatedAt: nowIso,
        canEditCustomerMaster: defaults.canEditCustomerMaster,
        customerMasterAccessUpdatedBy: currentUser.email,
        customerMasterAccessUpdatedAt: nowIso,
        canManageStock: defaults.canManageStock,
        stockAccessUpdatedBy: currentUser.email,
        stockAccessUpdatedAt: nowIso,
        lastControlledBy: currentUser.email,
        updatedAt: serverTimestamp(),
      });
      await recordAuditLog({
        actorUid: currentUser.uid,
        actorEmail: currentUser.email,
        actorName: currentUser.displayName,
        action: 'USER_ROLE_CHANGED',
        targetType: 'user',
        targetId: target.uid,
        fieldModified: 'role',
        previousValue: formatRoleLabel(target.role),
        updatedValue: formatRoleLabel(nextRole),
        summary: `Changed role for ${target.email} from ${formatRoleLabel(target.role)} to ${formatRoleLabel(nextRole)} (applied default module permissions)`,
      });
      setStatusMessage(
        `Updated role for ${target.displayName} to ${formatRoleLabel(nextRole)}.`
      );
      onRefreshUsers?.();
    } catch (err) {
      try {
        handleDatabaseError(err, OperationType.UPDATE, `users/${target.uid}`);
      } catch (wrapped) {
        setError(wrapped instanceof Error ? wrapped.message : 'Unable to update user role.');
      }
    } finally {
      setBusyUid(null);
    }
  };

  const handleToggleSalesOrderAccess = async (target: UserAccount) => {
    if (target.email.toLowerCase() === SUPER_ADMIN_EMAIL.toLowerCase()) return;
    const current = resolveConfiguredModulePermissions(target, false);
    const nextAccess = !current.salesOrder;
    const nowIso = new Date().toISOString();
    setBusyUid(target.uid);
    setError(null);
    setStatusMessage(null);
    try {
      await updateDoc(doc(db, 'users', target.uid), {
        canAccessSalesOrder: nextAccess,
        salesOrderAccessUpdatedBy: currentUser.email,
        salesOrderAccessUpdatedAt: nowIso,
        lastControlledBy: currentUser.email,
        updatedAt: serverTimestamp(),
      });
      await recordAuditLog({
        actorUid: currentUser.uid,
        actorEmail: currentUser.email,
        actorName: currentUser.displayName,
        action: nextAccess ? 'SALES_ORDER_ACCESS_GRANTED' : 'SALES_ORDER_ACCESS_REVOKED',
        targetType: 'user',
        targetId: target.uid,
        fieldModified: 'canAccessSalesOrder',
        previousValue: current.salesOrder ? 'Enabled' : 'Disabled',
        updatedValue: nextAccess ? 'Enabled' : 'Disabled',
        summary: `${nextAccess ? 'Enabled' : 'Disabled'} Sales Order access for ${target.displayName} (${target.email})`,
      });
      setStatusMessage(
        `${nextAccess ? 'Enabled' : 'Disabled'} Sales Order access for ${target.displayName}.`
      );
      onRefreshUsers?.();
    } catch (err) {
      try {
        handleDatabaseError(err, OperationType.UPDATE, `users/${target.uid}`);
      } catch (wrapped) {
        setError(
          wrapped instanceof Error
            ? wrapped.message
            : 'Unable to update Sales Order permission.'
        );
      }
    } finally {
      setBusyUid(null);
    }
  };

  const handleToggleItemMasterAccess = async (target: UserAccount) => {
    if (target.email.toLowerCase() === SUPER_ADMIN_EMAIL.toLowerCase()) return;
    const current = resolveConfiguredModulePermissions(target, false);
    const nextAccess = !current.itemMaster;
    const nowIso = new Date().toISOString();
    setBusyUid(target.uid);
    setError(null);
    setStatusMessage(null);
    try {
      await updateDoc(doc(db, 'users', target.uid), {
        canEditItemMaster: nextAccess,
        itemMasterAccessUpdatedBy: currentUser.email,
        itemMasterAccessUpdatedAt: nowIso,
        lastControlledBy: currentUser.email,
        updatedAt: serverTimestamp(),
      });
      await recordAuditLog({
        actorUid: currentUser.uid,
        actorEmail: currentUser.email,
        actorName: currentUser.displayName,
        action: nextAccess ? 'ITEM_ACCESS_GRANTED' : 'ITEM_ACCESS_REVOKED',
        targetType: 'user',
        targetId: target.uid,
        fieldModified: 'canEditItemMaster',
        previousValue: current.itemMaster ? 'Enabled' : 'Disabled',
        updatedValue: nextAccess ? 'Enabled' : 'Disabled',
        summary: `${nextAccess ? 'Enabled' : 'Disabled'} Item Master access for ${target.displayName} (${target.email})`,
      });
      setStatusMessage(
        `${nextAccess ? 'Enabled' : 'Disabled'} Item Master access for ${target.displayName}.`
      );
      onRefreshUsers?.();
    } catch (err) {
      try {
        handleDatabaseError(err, OperationType.UPDATE, `users/${target.uid}`);
      } catch (wrapped) {
        setError(
          wrapped instanceof Error
            ? wrapped.message
            : 'Unable to update Item Master permission.'
        );
      }
    } finally {
      setBusyUid(null);
    }
  };

  const handleToggleCustomerMasterAccess = async (target: UserAccount) => {
    if (target.email.toLowerCase() === SUPER_ADMIN_EMAIL.toLowerCase()) return;
    const current = resolveConfiguredModulePermissions(target, false);
    const nextAccess = !current.customerMaster;
    const nowIso = new Date().toISOString();
    setBusyUid(target.uid);
    setError(null);
    setStatusMessage(null);
    try {
      await updateDoc(doc(db, 'users', target.uid), {
        canEditCustomerMaster: nextAccess,
        customerMasterAccessUpdatedBy: currentUser.email,
        customerMasterAccessUpdatedAt: nowIso,
        lastControlledBy: currentUser.email,
        updatedAt: serverTimestamp(),
      });
      await recordAuditLog({
        actorUid: currentUser.uid,
        actorEmail: currentUser.email,
        actorName: currentUser.displayName,
        action: nextAccess ? 'CUSTOMER_ACCESS_GRANTED' : 'CUSTOMER_ACCESS_REVOKED',
        targetType: 'user',
        targetId: target.uid,
        fieldModified: 'canEditCustomerMaster',
        previousValue: current.customerMaster ? 'Enabled' : 'Disabled',
        updatedValue: nextAccess ? 'Enabled' : 'Disabled',
        summary: `${nextAccess ? 'Enabled' : 'Disabled'} Customer Master access for ${target.displayName} (${target.email})`,
      });
      setStatusMessage(
        `${nextAccess ? 'Enabled' : 'Disabled'} Customer Master access for ${target.displayName}.`
      );
      onRefreshUsers?.();
    } catch (err) {
      try {
        handleDatabaseError(err, OperationType.UPDATE, `users/${target.uid}`);
      } catch (wrapped) {
        setError(
          wrapped instanceof Error
            ? wrapped.message
            : 'Unable to update Customer Master permission.'
        );
      }
    } finally {
      setBusyUid(null);
    }
  };

  const handleToggleStockAccess = async (target: UserAccount) => {
    if (target.email.toLowerCase() === SUPER_ADMIN_EMAIL.toLowerCase()) return;
    const current = resolveConfiguredModulePermissions(target, false);
    const nextAccess = !current.stockManagement;
    const nowIso = new Date().toISOString();
    setBusyUid(target.uid);
    setError(null);
    setStatusMessage(null);
    try {
      await updateDoc(doc(db, 'users', target.uid), {
        canManageStock: nextAccess,
        stockAccessUpdatedBy: currentUser.email,
        stockAccessUpdatedAt: nowIso,
        lastControlledBy: currentUser.email,
        updatedAt: serverTimestamp(),
      });
      await recordAuditLog({
        actorUid: currentUser.uid,
        actorEmail: currentUser.email,
        actorName: currentUser.displayName,
        action: nextAccess ? 'STOCK_ACCESS_GRANTED' : 'STOCK_ACCESS_REVOKED',
        targetType: 'user',
        targetId: target.uid,
        fieldModified: 'canManageStock',
        previousValue: current.stockManagement ? 'Enabled' : 'Disabled',
        updatedValue: nextAccess ? 'Enabled' : 'Disabled',
        summary: `${nextAccess ? 'Enabled' : 'Disabled'} Stock Management access for ${target.displayName} (${target.email})`,
      });
      setStatusMessage(
        `${nextAccess ? 'Enabled' : 'Disabled'} Stock Management access for ${target.displayName}.`
      );
      onRefreshUsers?.();
    } catch (err) {
      try {
        handleDatabaseError(err, OperationType.UPDATE, `users/${target.uid}`);
      } catch (wrapped) {
        setError(
          wrapped instanceof Error
            ? wrapped.message
            : 'Unable to update Stock Management permission.'
        );
      }
    } finally {
      setBusyUid(null);
    }
  };

  const handleBulkRoleAccessUpdate = async (enable: boolean) => {
    if (bulkTargetUsers.length === 0) return;
    setBulkBusy(true);
    setError(null);
    setStatusMessage(null);
    const nowIso = new Date().toISOString();

    const fieldUpdate: Record<string, unknown> =
      bulkModule === 'sales_order'
        ? {
            canAccessSalesOrder: enable,
            salesOrderAccessUpdatedBy: currentUser.email,
            salesOrderAccessUpdatedAt: nowIso,
          }
        : bulkModule === 'item_master'
          ? {
              canEditItemMaster: enable,
              itemMasterAccessUpdatedBy: currentUser.email,
              itemMasterAccessUpdatedAt: nowIso,
            }
          : bulkModule === 'stock_management'
            ? {
                canManageStock: enable,
                stockAccessUpdatedBy: currentUser.email,
                stockAccessUpdatedAt: nowIso,
              }
            : {
                canEditCustomerMaster: enable,
                customerMasterAccessUpdatedBy: currentUser.email,
                customerMasterAccessUpdatedAt: nowIso,
              };

    const fieldKey =
      bulkModule === 'sales_order'
        ? 'canAccessSalesOrder'
        : bulkModule === 'item_master'
          ? 'canEditItemMaster'
          : bulkModule === 'stock_management'
            ? 'canManageStock'
            : 'canEditCustomerMaster';

    try {
      const CHUNK_SIZE = 400;
      for (let i = 0; i < bulkTargetUsers.length; i += CHUNK_SIZE) {
        const chunk = bulkTargetUsers.slice(i, i + CHUNK_SIZE);
        const batch = writeBatch(db);
        for (const target of chunk) {
          batch.update(doc(db, 'users', target.uid), {
            ...fieldUpdate,
            lastControlledBy: currentUser.email,
            updatedAt: serverTimestamp(),
          });
        }
        await batch.commit();
      }

      await recordAuditLogsBatch([
        {
          actorUid: currentUser.uid,
          actorEmail: currentUser.email,
          actorName: currentUser.displayName,
          action: 'ROLE_BULK_ACCESS_UPDATED',
          targetType: 'user',
          targetId: `role_${bulkRole}`,
          fieldModified: fieldKey,
          previousValue: `${formatRoleLabel(bulkRole)} (${bulkTargetUsers.length} users)`,
          updatedValue: enable ? 'Enabled' : 'Disabled',
          summary: `${enable ? 'Enabled' : 'Disabled'} ${MODULE_LABELS[bulkModule]} access for all ${bulkTargetUsers.length} ${formatRoleLabel(bulkRole)} accounts`,
        },
      ]);

      setStatusMessage(
        `${enable ? 'Enabled' : 'Disabled'} ${MODULE_LABELS[bulkModule]} access for ${bulkTargetUsers.length} ${formatRoleLabel(bulkRole)} account(s).`
      );
      onRefreshUsers?.();
    } catch (err) {
      try {
        handleDatabaseError(err, OperationType.UPDATE, `users/role_${bulkRole}`);
      } catch (wrapped) {
        setError(
          wrapped instanceof Error
            ? wrapped.message
            : 'Unable to apply role-wide access update.'
        );
      }
    } finally {
      setBulkBusy(false);
    }
  };

  const handleToggleSuspension = async (target: UserAccount) => {
    if (target.email.toLowerCase() === SUPER_ADMIN_EMAIL.toLowerCase()) return;
    const nextStatus: AccountStatus =
      target.accountStatus === 'suspended' ? 'active' : 'suspended';
    setBusyUid(target.uid);
    setError(null);
    setStatusMessage(null);
    try {
      await updateDoc(doc(db, 'users', target.uid), {
        accountStatus: nextStatus,
        lastControlledBy: currentUser.email,
        updatedAt: serverTimestamp(),
      });
      await recordAuditLog({
        actorUid: currentUser.uid,
        actorEmail: currentUser.email,
        actorName: currentUser.displayName,
        action: 'USER_STATUS_CHANGED',
        targetType: 'user',
        targetId: target.uid,
        fieldModified: 'accountStatus',
        previousValue: target.accountStatus,
        updatedValue: nextStatus,
        summary: `${nextStatus === 'suspended' ? 'Suspended' : 'Reactivated'} account for ${target.email}`,
      });
      onRefreshUsers?.();
    } catch (err) {
      try {
        handleDatabaseError(err, OperationType.UPDATE, `users/${target.uid}`);
      } catch (wrapped) {
        setError(wrapped instanceof Error ? wrapped.message : 'Unable to change account status.');
      }
    } finally {
      setBusyUid(null);
    }
  };

  const handleResetTwoFactor = async (target: UserAccount) => {
    if (target.uid === currentUser.uid) return;
    setBusyUid(target.uid);
    setError(null);
    setStatusMessage(null);
    try {
      await updateDoc(doc(db, 'users', target.uid), {
        twoFactorVerified: false,
        lastControlledBy: currentUser.email,
        updatedAt: serverTimestamp(),
      });
      await recordAuditLog({
        actorUid: currentUser.uid,
        actorEmail: currentUser.email,
        actorName: currentUser.displayName,
        action: 'USER_2FA_RESET',
        targetType: 'user',
        targetId: target.uid,
        summary: `Required 2-step re-verification for ${target.email}`,
      });
      onRefreshUsers?.();
    } catch (err) {
      try {
        handleDatabaseError(err, OperationType.UPDATE, `users/${target.uid}`);
      } catch (wrapped) {
        setError(wrapped instanceof Error ? wrapped.message : 'Unable to reset 2FA verification.');
      }
    } finally {
      setBusyUid(null);
    }
  };

  const handleDeleteUser = async (target: UserAccount) => {
    if (target.uid === currentUser.uid) return;
    setBusyUid(target.uid);
    setError(null);
    setStatusMessage(null);
    try {
      await deleteDoc(doc(db, 'users', target.uid));
      await recordAuditLog({
        actorUid: currentUser.uid,
        actorEmail: currentUser.email,
        actorName: currentUser.displayName,
        action: 'USER_DELETED',
        targetType: 'user',
        targetId: target.uid,
        summary: `Removed user account ${target.email}`,
      });
      setConfirmDeleteUid(null);
      onRefreshUsers?.();
    } catch (err) {
      try {
        handleDatabaseError(err, OperationType.DELETE, `users/${target.uid}`);
      } catch (wrapped) {
        setError(wrapped instanceof Error ? wrapped.message : 'Unable to delete user account.');
      }
    } finally {
      setBusyUid(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* Super User Summary Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="glass-card rounded-2xl p-5 space-y-1">
          <p className="text-xs font-medium text-slate-500">Registered Accounts</p>
          <p className="text-2xl font-bold text-slate-900 font-mono tabular-nums">
            {usersTotalCount ?? stats.total}
          </p>
          <p className="text-xs text-slate-500">
            {stats.active} active · {stats.suspended} suspended
          </p>
        </div>

        <div className="glass-card rounded-2xl p-5 space-y-1">
          <p className="text-xs font-medium text-slate-500">Sales Order Access</p>
          <p className="text-2xl font-bold text-blue-700 font-mono tabular-nums">
            {stats.salesOrderEnabled}
          </p>
          <p className="text-xs text-slate-500">Sales Executives & authorized users</p>
        </div>

        <div className="glass-card rounded-2xl p-5 space-y-1">
          <p className="text-xs font-medium text-slate-500">Item Master Access</p>
          <p className="text-2xl font-bold text-emerald-700 font-mono tabular-nums">
            {stats.itemMasterEnabled}
          </p>
          <p className="text-xs text-slate-500">Master Users & authorized accounts</p>
        </div>

        <div className="glass-card rounded-2xl p-5 space-y-1">
          <p className="text-xs font-medium text-slate-500">Customer Master Access</p>
          <p className="text-2xl font-bold text-slate-900 font-mono tabular-nums">
            {stats.customerMasterEnabled}
          </p>
          <p className="text-xs text-slate-500">Master Users & authorized accounts</p>
        </div>
      </div>

      {isDesignatedSuperAdmin && (
        <div className="glass-panel rounded-2xl p-4 sm:p-5 flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-0.5">
            <h2 className="text-sm font-semibold text-slate-900">
              Full Application Code & Database Backup (.zip)
            </h2>
            <p className="text-xs text-slate-500">
              Export the complete React + Express source code, Amazon RDS PostgreSQL schema, Customer Portal store, and live database tables in one ZIP archive.
            </p>
          </div>
          <button
            type="button"
            disabled={downloadingBackup}
            onClick={() => void handleDownloadFullBackupZip()}
            className="px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 disabled:opacity-60 text-white text-xs font-semibold inline-flex items-center gap-2 transition-colors whitespace-nowrap shrink-0"
          >
            <Download className="w-4 h-4" />
            <span>{downloadingBackup ? 'Preparing ZIP...' : 'Download Code & DB (.zip)'}</span>
          </button>
        </div>
      )}

      {error && (
        <div className="p-3.5 rounded-lg bg-red-50 border border-red-200 flex items-center justify-between gap-4 text-xs text-red-700">
          <span>{error}</span>
          <button
            type="button"
            onClick={() => setError(null)}
            className="font-medium hover:text-red-900 whitespace-nowrap"
          >
            Dismiss
          </button>
        </div>
      )}

      {statusMessage && (
        <div className="p-3.5 rounded-lg bg-emerald-50 border border-emerald-200 flex items-center justify-between gap-4 text-xs text-emerald-800">
          <span>{statusMessage}</span>
          <button
            type="button"
            onClick={() => setStatusMessage(null)}
            className="font-medium hover:text-emerald-950 whitespace-nowrap"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Role-Based Bulk Access Control */}
      <div className="glass-panel rounded-2xl p-4 sm:p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-0.5">
            <h2 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
              <Layers className="w-4 h-4 text-blue-700" />
              <span>Role-Based Bulk Access Control</span>
            </h2>
            <p className="text-xs text-slate-500">
              Enable or disable module access for every account assigned to a specific user role without altering their existing credentials or history.
            </p>
          </div>
          <span className="text-xs font-mono text-slate-600 tabular-nums">
            {bulkTargetUsers.length} matching account{bulkTargetUsers.length === 1 ? '' : 's'}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="flex flex-col gap-1 min-w-0 w-full sm:w-auto sm:min-w-[180px]">
            <label htmlFor="bulk-role-select" className="text-[11px] font-medium text-slate-600">
              Target User Role
            </label>
            <select
              id="bulk-role-select"
              value={bulkRole}
              onChange={(e) => setBulkRole(e.target.value as AssignableUserRole)}
              className="px-3 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              <option value="master_user">Master User</option>
              <option value="manager">Admin (Sales Admin)</option>
              <option value="asm">Area Sales Manager (ASM)</option>
              <option value="operator">Sales Executive</option>
              <option value="viewer">Other User (Viewer)</option>
            </select>
          </div>

          <div className="flex flex-col gap-1 min-w-0 w-full sm:w-auto sm:min-w-[180px]">
            <label htmlFor="bulk-module-select" className="text-[11px] font-medium text-slate-600">
              Target Module
            </label>
            <select
              id="bulk-module-select"
              value={bulkModule}
              onChange={(e) => setBulkModule(e.target.value as BulkModuleTarget)}
              className="px-3 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              <option value="sales_order">Sales Order</option>
              <option value="stock_management">Stock Management</option>
              <option value="item_master">Item Master</option>
              <option value="customer_master">Customer Master</option>
            </select>
          </div>

          <div className="flex items-end gap-2 pt-4">
            <button
              type="button"
              disabled={bulkBusy || bulkTargetUsers.length === 0}
              onClick={() => void handleBulkRoleAccessUpdate(true)}
              className="px-3.5 py-2 text-xs font-medium text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg hover:bg-emerald-100 disabled:opacity-40 transition-colors whitespace-nowrap"
            >
              {bulkBusy ? 'Applying...' : `Enable ${MODULE_LABELS[bulkModule]} for Role`}
            </button>

            <button
              type="button"
              disabled={bulkBusy || bulkTargetUsers.length === 0}
              onClick={() => void handleBulkRoleAccessUpdate(false)}
              className="px-3.5 py-2 text-xs font-medium text-red-700 bg-red-50 border border-red-200 rounded-lg hover:bg-red-100 disabled:opacity-40 transition-colors whitespace-nowrap"
            >
              {bulkBusy ? 'Applying...' : `Disable ${MODULE_LABELS[bulkModule]} for Role`}
            </button>
          </div>
        </div>
      </div>

      {/* Unified User Governance & Permission Matrix */}
      <div className="glass-panel rounded-2xl">
        <div className="p-4 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-3 flex-1">
            <div className="relative flex-1 min-w-0 w-full sm:min-w-[200px] sm:max-w-sm">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search user name, email, department..."
                className="w-full pl-9 pr-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <select
              aria-label="Filter by role"
              value={roleFilter}
              onChange={(e) => setRoleFilter(e.target.value as 'all' | UserRole)}
              className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              <option value="all">All Roles</option>
              <option value="super_admin">Super User</option>
              <option value="master_user">Master User</option>
              <option value="manager">Admin (Sales Admin)</option>
              <option value="asm">Area Sales Manager (ASM)</option>
              <option value="operator">Sales Executive</option>
              <option value="viewer">Other User (Viewer)</option>
            </select>
          </div>

          <div className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
            {(['all', 'active', 'suspended'] as const).map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => setStatusFilter(st)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                  statusFilter === st
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {st === 'all' ? 'All Users' : st === 'active' ? 'Active' : 'Suspended'}
              </button>
            ))}
          </div>
        </div>

        {usersLoading ? (
          <div className="p-6 space-y-3">
            {[1, 2, 3].map((i) => (
              <div key={i} className="h-12 bg-slate-100 rounded animate-pulse" />
            ))}
          </div>
        ) : filteredUsers.length === 0 ? (
          <div className="p-12 text-center space-y-2">
            <p className="text-sm font-medium text-slate-900">No matching user accounts</p>
            <p className="text-xs text-slate-500">
              New accounts appear here automatically once users complete two-step verification.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto lg:overflow-x-hidden">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                  <th className="py-2.5 px-2.5 whitespace-nowrap">User & Security</th>
                  <th className="py-2.5 px-2.5 whitespace-nowrap">Role Assignment</th>
                  <th className="py-2.5 px-2.5 whitespace-nowrap">Sales Order</th>
                  <th className="py-2.5 px-2.5 whitespace-nowrap">Stock</th>
                  <th className="py-2.5 px-2.5 whitespace-nowrap">Item Master</th>
                  <th className="py-2.5 px-2.5 whitespace-nowrap">Customer Master</th>
                  <th className="py-2.5 px-2.5 whitespace-nowrap">Status</th>
                  <th className="py-2.5 px-2.5 text-right whitespace-nowrap">Account Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 text-xs sm:text-sm">
                {filteredUsers.map((user) => {
                  const isTargetSuperAdmin =
                    user.email.toLowerCase() === SUPER_ADMIN_EMAIL.toLowerCase() ||
                    user.uid === currentUser.uid;
                  const configured = resolveConfiguredModulePermissions(
                    user,
                    isTargetSuperAdmin
                  );
                  const isBusy = busyUid === user.uid || bulkBusy;

                  return (
                    <tr key={user.id} className="hover:bg-slate-50/80 transition-colors">
                      <td className="py-2.5 px-2.5 max-w-[230px]">
                        <div className="font-medium text-slate-900 flex items-center gap-1.5">
                          <span className="truncate">{user.displayName}</span>
                          {isTargetSuperAdmin && (
                            <ShieldCheck className="w-3.5 h-3.5 text-blue-700 shrink-0" />
                          )}
                        </div>
                        <div className="text-xs font-mono text-slate-500 truncate" title={user.email}>
                          {user.email}
                        </div>
                        <div className="mt-1 flex items-center gap-1.5 text-[11px] text-slate-500">
                          <span className="truncate">{user.department}</span>
                          <span>·</span>
                          {user.twoFactorVerified ? (
                            <span className="inline-flex items-center gap-1 text-emerald-700 font-medium whitespace-nowrap">
                              <CheckCircle2 className="w-3 h-3" />
                              {user.twoFactorMethod === 'totp' ? 'TOTP' : 'Email OTP'}
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-amber-700 font-medium whitespace-nowrap">
                              <KeyRound className="w-3 h-3" />
                              2FA Pending
                            </span>
                          )}
                        </div>
                      </td>

                      <td className="py-2.5 px-2.5 whitespace-nowrap">
                        {isTargetSuperAdmin ? (
                          <span className="text-xs font-semibold text-blue-700">
                            Super User
                          </span>
                        ) : (
                          <select
                            aria-label={`Role for ${user.email}`}
                            disabled={isBusy}
                            value={user.role}
                            onChange={(e) =>
                              void handleChangeRole(
                                user,
                                e.target.value as AssignableUserRole
                              )
                            }
                            className="px-2 py-1 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600 disabled:opacity-50"
                          >
                            <option value="master_user">Master User</option>
                            <option value="manager">Admin (Sales Admin)</option>
                            <option value="asm">Area Sales Manager (ASM)</option>
                            <option value="operator">Sales Executive</option>
                            <option value="viewer">Other User (Viewer)</option>
                          </select>
                        )}
                      </td>

                      {/* Sales Order Toggle */}
                      <td className="py-2.5 px-2.5 whitespace-nowrap">
                        {isTargetSuperAdmin ? (
                          <span className="text-xs text-slate-400">Always Enabled</span>
                        ) : (
                          <div className="space-y-0.5">
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleToggleSalesOrderAccess(user)}
                              className={`px-2 py-1 text-xs font-medium rounded-md border transition-colors whitespace-nowrap disabled:opacity-40 ${
                                configured.salesOrder
                                  ? 'text-emerald-700 border-emerald-200 bg-emerald-50 hover:bg-emerald-100'
                                  : 'text-slate-600 border-slate-200 bg-slate-50 hover:bg-slate-100'
                              }`}
                            >
                              {configured.salesOrder ? 'Enabled' : 'Disabled'}
                            </button>
                            <div className="text-[10px] text-slate-400 max-w-[130px] truncate">
                              {user.salesOrderAccessUpdatedBy
                                ? `By ${user.salesOrderAccessUpdatedBy}`
                                : 'Role default'}
                            </div>
                          </div>
                        )}
                      </td>

                      {/* Stock Management Toggle */}
                      <td className="py-2.5 px-2.5 whitespace-nowrap">
                        {isTargetSuperAdmin ? (
                          <span className="text-xs text-slate-400">Always Enabled</span>
                        ) : (
                          <div className="space-y-0.5">
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleToggleStockAccess(user)}
                              className={`px-2 py-1 text-xs font-medium rounded-md border transition-colors whitespace-nowrap disabled:opacity-40 ${
                                configured.stockManagement
                                  ? 'text-emerald-700 border-emerald-200 bg-emerald-50 hover:bg-emerald-100'
                                  : 'text-slate-600 border-slate-200 bg-slate-50 hover:bg-slate-100'
                              }`}
                            >
                              {configured.stockManagement ? 'Enabled' : 'Disabled'}
                            </button>
                            <div className="text-[10px] text-slate-400 max-w-[130px] truncate">
                              {user.stockAccessUpdatedBy
                                ? `By ${user.stockAccessUpdatedBy}`
                                : 'Role default'}
                            </div>
                          </div>
                        )}
                      </td>

                      {/* Item Master Toggle */}
                      <td className="py-2.5 px-2.5 whitespace-nowrap">
                        {isTargetSuperAdmin ? (
                          <span className="text-xs text-slate-400">Always Enabled</span>
                        ) : (
                          <div className="space-y-0.5">
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleToggleItemMasterAccess(user)}
                              className={`px-2 py-1 text-xs font-medium rounded-md border transition-colors whitespace-nowrap disabled:opacity-40 ${
                                configured.itemMaster
                                  ? 'text-emerald-700 border-emerald-200 bg-emerald-50 hover:bg-emerald-100'
                                  : 'text-slate-600 border-slate-200 bg-slate-50 hover:bg-slate-100'
                              }`}
                            >
                              {configured.itemMaster ? 'Enabled' : 'Disabled'}
                            </button>
                            <div className="text-[10px] text-slate-400 max-w-[130px] truncate">
                              {user.itemMasterAccessUpdatedBy
                                ? `By ${user.itemMasterAccessUpdatedBy}`
                                : 'Role default'}
                            </div>
                          </div>
                        )}
                      </td>

                      {/* Customer Master Toggle */}
                      <td className="py-2.5 px-2.5 whitespace-nowrap">
                        {isTargetSuperAdmin ? (
                          <span className="text-xs text-slate-400">Always Enabled</span>
                        ) : (
                          <div className="space-y-0.5">
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleToggleCustomerMasterAccess(user)}
                              className={`px-2 py-1 text-xs font-medium rounded-md border transition-colors whitespace-nowrap disabled:opacity-40 ${
                                configured.customerMaster
                                  ? 'text-emerald-700 border-emerald-200 bg-emerald-50 hover:bg-emerald-100'
                                  : 'text-slate-600 border-slate-200 bg-slate-50 hover:bg-slate-100'
                              }`}
                            >
                              {configured.customerMaster ? 'Enabled' : 'Disabled'}
                            </button>
                            <div className="text-[10px] text-slate-400 max-w-[130px] truncate">
                              {user.customerMasterAccessUpdatedBy
                                ? `By ${user.customerMasterAccessUpdatedBy}`
                                : 'Role default'}
                            </div>
                          </div>
                        )}
                      </td>

                      <td className="py-2.5 px-2.5 whitespace-nowrap">
                        {user.accountStatus === 'active' ? (
                          <span className="text-xs font-medium text-emerald-700">Active</span>
                        ) : user.accountStatus === 'suspended' ? (
                          <span className="text-xs font-medium text-red-700">Suspended</span>
                        ) : (
                          <span className="text-xs font-medium text-amber-700">Pending</span>
                        )}
                      </td>

                      <td className="py-2.5 px-2.5 text-right whitespace-nowrap">
                        {isTargetSuperAdmin ? (
                          <span className="text-xs text-slate-400">Protected Root Account</span>
                        ) : (
                          <div className="inline-flex items-center justify-end gap-1">
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleToggleSuspension(user)}
                              className={`px-2 py-1 text-xs font-medium rounded-md border transition-colors inline-flex items-center gap-1 whitespace-nowrap ${
                                user.accountStatus === 'suspended'
                                  ? 'text-emerald-700 border-emerald-200 bg-emerald-50 hover:bg-emerald-100'
                                  : 'text-amber-800 border-amber-200 bg-amber-50 hover:bg-amber-100'
                              }`}
                            >
                              {user.accountStatus === 'suspended' ? (
                                <>
                                  <UserCheck className="w-3.5 h-3.5" />
                                  <span>Reactivate</span>
                                </>
                              ) : (
                                <>
                                  <Ban className="w-3.5 h-3.5" />
                                  <span>Suspend</span>
                                </>
                              )}
                            </button>

                            <button
                              type="button"
                              disabled={isBusy || !user.twoFactorVerified}
                              onClick={() => void handleResetTwoFactor(user)}
                              title="Force user to re-complete two-step verification"
                              className="px-2 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-100 disabled:opacity-40 transition-colors whitespace-nowrap"
                            >
                              Reset 2FA
                            </button>

                            {confirmDeleteUid === user.uid ? (
                              <div className="inline-flex items-center gap-1">
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => void handleDeleteUser(user)}
                                  className="px-2 py-1 text-xs font-medium text-white bg-red-600 rounded-md hover:bg-red-700"
                                >
                                  Delete
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteUid(null)}
                                  className="px-1.5 py-1 text-xs font-medium text-slate-600 hover:text-slate-900"
                                >
                                  Cancel
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => setConfirmDeleteUid(user.uid)}
                                title="Remove user account"
                                className="p-1 text-slate-400 hover:text-red-700 rounded-md transition-colors"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {hasMoreUsers && onLoadMoreUsers && (
          <div className="px-4 py-3 border-t border-slate-200 bg-slate-50/50 flex items-center justify-between gap-3 text-xs">
            <span className="text-slate-500 font-mono tabular-nums">
              Showing {users.length}
              {usersTotalCount != null ? ` of ${usersTotalCount}` : ''} accounts
            </span>
            <button
              type="button"
              disabled={loadingMoreUsers}
              onClick={onLoadMoreUsers}
              className="px-3.5 py-1.5 font-medium text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50"
            >
              {loadingMoreUsers ? 'Loading...' : 'Load More Users'}
            </button>
          </div>
        )}
      </div>

      {/* Seven-Region Access Management (R1–R7) */}
      <div className="glass-panel rounded-2xl overflow-hidden">
        <div className="p-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-0.5">
            <h2 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
              <MapPin className="w-4 h-4 text-blue-700" />
              <span>Seven-Region Access Management (R1–R7)</span>
            </h2>
            <p className="text-xs text-slate-500">
              Assign a primary region and one or more authorized regions (R1–R7) to each Sales Executive, ASM, or Admin. Every update is logged in the audit trail.
            </p>
          </div>
          <span className="text-xs font-mono text-slate-500">
            Super User retains access to all 7 regions
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 font-medium text-slate-500">
                <th className="py-2.5 px-3 whitespace-nowrap">User Name</th>
                <th className="py-2.5 px-3 whitespace-nowrap">User Role</th>
                <th className="py-2.5 px-3 whitespace-nowrap">Primary Region</th>
                <th className="py-2.5 px-3 whitespace-nowrap">Authorized Regions (R1–R7)</th>
                <th className="py-2.5 px-3 whitespace-nowrap">Status</th>
                <th className="py-2.5 px-3 whitespace-nowrap">Updated</th>
                <th className="py-2.5 px-3 text-right whitespace-nowrap">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {filteredUsers
                .filter(
                  (u) =>
                    u.email.toLowerCase() !== SUPER_ADMIN_EMAIL.toLowerCase() &&
                    u.uid !== currentUser.uid
                )
                .map((user) => {
                  const draft = getRegionDraft(user);
                  const isDirty = Boolean(regionDrafts[user.uid]);
                  const isBusy = busyUid === user.uid;
                  return (
                    <tr key={`reg-${user.uid}`} className="hover:bg-slate-50/70">
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <div className="font-medium text-slate-900">{user.displayName}</div>
                        <div className="font-mono text-[11px] text-slate-500">{user.email}</div>
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap text-slate-700">
                        {formatRoleLabel(user.role)}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <select
                          aria-label={`Primary region for ${user.email}`}
                          disabled={isBusy}
                          value={draft.primaryRegion}
                          onChange={(e) =>
                            handleRegionPrimaryChange(user, e.target.value as RegionCode | '')
                          }
                          className="px-2 py-1 text-xs font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                        >
                          <option value="">None</option>
                          {REGION_CODES.map((code) => (
                            <option key={code} value={code}>
                              {code}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className="py-2.5 px-3">
                        <div className="flex flex-wrap gap-1">
                          {REGION_CODES.map((code) => {
                            const selected = draft.authorizedRegions.includes(code);
                            return (
                              <button
                                key={code}
                                type="button"
                                disabled={isBusy}
                                onClick={() => handleToggleAuthorizedRegion(user, code)}
                                className={`px-2 py-0.5 text-[11px] font-mono font-semibold rounded border transition-colors ${
                                  selected
                                    ? 'bg-blue-700 text-white border-blue-700'
                                    : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-100'
                                }`}
                              >
                                {code}
                              </button>
                            );
                          })}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <span
                          className={`text-[11px] font-medium ${
                            user.accountStatus === 'active'
                              ? 'text-emerald-700'
                              : user.accountStatus === 'suspended'
                                ? 'text-red-700'
                                : 'text-amber-700'
                          }`}
                        >
                          {user.accountStatus === 'active'
                            ? 'Active'
                            : user.accountStatus === 'suspended'
                              ? 'Suspended'
                              : 'Pending'}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <div className="text-[11px] font-mono text-slate-600">
                          {user.regionAccessUpdatedAt
                            ? new Date(user.regionAccessUpdatedAt).toLocaleDateString()
                            : 'Not set'}
                        </div>
                        {user.regionAccessUpdatedBy && (
                          <div className="text-[10px] text-slate-400 max-w-[140px] truncate">
                            By {user.regionAccessUpdatedBy}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-right whitespace-nowrap">
                        <button
                          type="button"
                          disabled={isBusy || !isDirty}
                          onClick={() => void handleSaveRegionAccess(user)}
                          className="px-2.5 py-1 text-xs font-semibold text-white bg-blue-700 rounded-md hover:bg-blue-800 disabled:opacity-35 transition-colors"
                        >
                          {isBusy ? 'Saving...' : 'Save Regions'}
                        </button>
                      </td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Recent Permission Change Audit History */}
      <div className="glass-panel rounded-2xl">
        <div className="p-4 border-b border-slate-200 flex items-center justify-between gap-4">
          <div className="space-y-0.5">
            <h2 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
              <History className="w-4 h-4 text-slate-600" />
              <span>Permission & Role Change Audit Log</span>
            </h2>
            <p className="text-xs text-slate-500">
              Immutable trail of role updates, Sales Order, Item Master, and Customer Master permission changes.
            </p>
          </div>
          <span className="text-xs font-mono text-slate-500 tabular-nums">
            {recentPermissionAuditLogs.length} recent
          </span>
        </div>

        {recentPermissionAuditLogs.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500">
            No role or module permission changes recorded yet.
          </div>
        ) : (
          <div className="overflow-x-auto lg:overflow-x-hidden">
            <table className="w-full lg:table-fixed text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                  <th className="py-2.5 px-3 whitespace-nowrap">Timestamp</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Admin Actor</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Action</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Target</th>
                  <th className="py-2.5 px-3">Change Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 text-xs">
                {recentPermissionAuditLogs.map((entry) => (
                  <tr key={entry.id} className="hover:bg-slate-50/70">
                    <td className="py-2 px-3 text-slate-500 font-mono whitespace-nowrap tabular-nums">
                      {formatTimestamp(entry.createdAt)}
                    </td>
                    <td className="py-2 px-3 font-mono text-slate-700 whitespace-nowrap">
                      {entry.actorEmail}
                    </td>
                    <td className="py-2 px-3 whitespace-nowrap">
                      <span className="font-mono text-[11px] font-medium text-slate-800 bg-slate-100 px-2 py-0.5 rounded">
                        {entry.action}
                      </span>
                    </td>
                    <td className="py-2 px-3 font-mono text-slate-600 whitespace-nowrap">
                      {entry.targetId}
                    </td>
                    <td className="py-2 px-3 text-slate-700">{entry.summary}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Super User Authentication & Password Recovery History */}
      {isDesignatedSuperAdmin && <AuthHistoryPanel />}
    </div>
  );
};
