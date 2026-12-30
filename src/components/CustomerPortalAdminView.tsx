import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { User } from '../lib/awsAuthClient';
import { collection, doc, getDoc, getDocs, limit, orderBy, query, serverTimestamp, updateDoc, where } from '../lib/awsDbClient';
import {
  AlertTriangle,
  Bell,
  Check,
  CheckCircle2,
  ClipboardList,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  FileSpreadsheet,
  FlaskConical,
  Globe,
  KeyRound,
  Link2,
  Mail,
  MessageCircle,
  RefreshCw,
  Search,
  Settings2,
  Share2,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { db } from '../lib/dbClient';
import { recordAuditLog } from '../lib/audit';
import {
  canAccessCustomerMasterModule,
  canViewOutstandingModule,
  formatRoleLabel,
} from '../lib/permissions';
import { normalizeCustomerRecord } from '../lib/validation';
import {
  portalDeleteTestOrder,
  portalFetchInternalOverview,
  portalFetchTestOrders,
  portalGenerateActivationLink,
  portalMarkAllInternalNotifsRead,
  portalMarkInternalNotifRead,
  portalRevealCustomerPassword,
  portalRevealTempPassword,
  portalStartTestMode,
  portalSyncMasters,
  portalUpdateCustomerStatus,
  portalUpdateOrderStatus,
  portalUpdateSettings,
  type PortalInternalOverview,
  type TestModeCustomerOption,
} from '../lib/portalApi';
import { CustomerPortalProfilePanel } from './CustomerPortalProfilePanel';
import { OutstandingAdminPanel } from './OutstandingAdminPanel';
import type { CustomerSessionState } from './CustomerPortalWorkspace';
import {
  CUSTOMER_ORDER_STAGES,
  REGION_CODES,
  type CustomerMasterRecord,
  type CustomerOrderStatus,
  type CustomerPortalAccount,
  type CustomerPortalOrder,
  type ItemCodeConversionRecord,
  type ItemMasterRecord,
  type OrderSeries,
  type PortalSecuritySettings,
  type StockBalanceRecord,
  type UserAccount,
} from '../types';

interface CustomerPortalAdminViewProps {
  staffUser: User;
  userProfile: UserAccount;
  isSuperAdmin: boolean;
  onOpenSalesOrder: (series: OrderSeries) => void;
  stockBalances?: StockBalanceRecord[];
  onEnterTestMode?: (
    session: CustomerSessionState,
    testModeCustomers: TestModeCustomerOption[]
  ) => void;
}

type AdminSubTab = 'orders' | 'customers' | 'outstanding' | 'notifications' | 'test_orders' | 'security';

function isPreviewProxyUrl(url?: string): boolean {
  return /^https?:\/\/ais-(?:dev|pre)-/i.test((url || '').trim());
}

function formatDateTime(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function getStageLabel(status: CustomerOrderStatus): string {
  return CUSTOMER_ORDER_STAGES.find((s) => s.key === status)?.label || status;
}

function getStatusBadgeClasses(status: CustomerOrderStatus): string {
  if (status === 'completed') return 'bg-emerald-50 text-emerald-800 border-emerald-200';
  if (status === 'rejected' || status === 'cancelled') return 'bg-red-50 text-red-700 border-red-200';
  if (status === 'dispatched' || status === 'ready_for_delivery')
    return 'bg-sky-50 text-sky-800 border-sky-200';
  if (
    status === 'approved' ||
    status === 'payment_confirmed' ||
    status === 'processing' ||
    status === 'production_warehouse'
  ) {
    return 'bg-blue-50 text-blue-800 border-blue-200';
  }
  return 'bg-amber-50 text-amber-800 border-amber-200';
}

export const CustomerPortalAdminView: React.FC<CustomerPortalAdminViewProps> = ({
  staffUser,
  userProfile,
  isSuperAdmin,
  onOpenSalesOrder,
  stockBalances = [],
  onEnterTestMode,
}) => {
  const [subTab, setSubTab] = useState<AdminSubTab>('orders');
  const [overview, setOverview] = useState<PortalInternalOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  // Filters
  const [orderSearch, setOrderSearch] = useState('');
  const [orderSeriesFilter, setOrderSeriesFilter] = useState<'all' | OrderSeries>('all');
  const [orderStatusFilter, setOrderStatusFilter] = useState<'all' | CustomerOrderStatus>('all');
  const [regionFilter, setRegionFilter] = useState<string>('all');
  const [customerSearch, setCustomerSearch] = useState('');
  const [customerStatusFilter, setCustomerStatusFilter] = useState<'all' | 'pending_approval' | 'active' | 'suspended'>('all');

  // Review Order Modal
  const [selectedOrder, setSelectedOrder] = useState<CustomerPortalOrder | null>(null);
  const [nextStatus, setNextStatus] = useState<CustomerOrderStatus>('submitted');
  const [statusRemarks, setStatusRemarks] = useState('');
  const [linkedSoNumber, setLinkedSoNumber] = useState('');
  const [approvedQtyMap, setApprovedQtyMap] = useState<Record<number, number>>({});
  const [savingOrder, setSavingOrder] = useState(false);

  // Edit Customer Modal
  const [editingCustomer, setEditingCustomer] = useState<CustomerPortalAccount | null>(null);
  const [custNameDraft, setCustNameDraft] = useState('');
  const [custBizNameDraft, setCustBizNameDraft] = useState('');
  const [custEmailDraft, setCustEmailDraft] = useState('');
  const [custPhoneDraft, setCustPhoneDraft] = useState('');
  const [custAddressDraft, setCustAddressDraft] = useState('');
  const [custTaxIdDraft, setCustTaxIdDraft] = useState('');
  const [custEmailAuthDraft, setCustEmailAuthDraft] = useState(false);
  const [custPhoneAuthDraft, setCustPhoneAuthDraft] = useState(false);
  const [custLoginStatusDraft, setCustLoginStatusDraft] = useState<'active' | 'inactive'>('inactive');
  const [custRegionDraft, setCustRegionDraft] = useState('');
  const [custSeNameDraft, setCustSeNameDraft] = useState('');
  const [custSeEmailDraft, setCustSeEmailDraft] = useState('');
  const [custAsmNameDraft, setCustAsmNameDraft] = useState('');
  const [savingCustomer, setSavingCustomer] = useState(false);

  // Activation Link & OTP Generator Modal
  const [activationTarget, setActivationTarget] = useState<CustomerPortalAccount | null>(null);
  const [activationExpiryHours, setActivationExpiryHours] = useState(24);
  const [generatingActivation, setGeneratingActivation] = useState(false);
  const [generatedActivation, setGeneratedActivation] = useState<{
    activationUrl: string;
    otp: string;
    tempPassword?: string;
    expiresAt: string;
    expiresInHours: number;
  } | null>(null);
  const [showShareTempPwd, setShowShareTempPwd] = useState(false);
  const [loadingShareTempPwd, setLoadingShareTempPwd] = useState(false);
  const [copiedField, setCopiedField] = useState<'link' | 'otp' | 'tempPwd' | 'message' | null>(null);
  const [generatingRowId, setGeneratingRowId] = useState<string | null>(null);
  const [copiedRowId, setCopiedRowId] = useState<string | null>(null);

  // Super User password reveal state (cleared on Hide or component unmount)
  const [revealedPasswords, setRevealedPasswords] = useState<Record<string, string>>({});
  const [revealingPasswordIds, setRevealingPasswordIds] = useState<Record<string, boolean>>({});

  // Super User Test Mode & Isolated Test Orders
  const [selectedTestCustomerCode, setSelectedTestCustomerCode] = useState('');
  const [enteringTestMode, setEnteringTestMode] = useState(false);
  const [testOrders, setTestOrders] = useState<CustomerPortalOrder[]>([]);
  const [testOrdersLoading, setTestOrdersLoading] = useState(false);
  const [confirmDeleteTestRef, setConfirmDeleteTestRef] = useState<string | null>(null);
  const [deletingTestRef, setDeletingTestRef] = useState<string | null>(null);

  // Selected Customer Profile view inside Customer Login Management
  const [selectedCustomerProfileId, setSelectedCustomerProfileId] = useState<string | null>(null);

  // Security Settings & Published Portal URL Draft
  const [settingsDraft, setSettingsDraft] = useState<Partial<PortalSecuritySettings>>({});
  const [savingSettings, setSavingSettings] = useState(false);
  const [publicUrlDraft, setPublicUrlDraft] = useState('');
  const [savingPublicUrl, setSavingPublicUrl] = useState(false);

  const canManageCustomers =
    isSuperAdmin || userProfile.role === 'master_user' || userProfile.role === 'manager';
  const canManageAccountStatus = isSuperAdmin || userProfile.role === 'manager';
  const canEditMaster = canAccessCustomerMasterModule(userProfile, isSuperAdmin);
  const canViewSecurity = isSuperAdmin || userProfile.role === 'manager';
  const canViewOutstanding = canViewOutstandingModule(userProfile, isSuperAdmin);

  const loadTestOrders = useCallback(async () => {
    if (!isSuperAdmin) return;
    setTestOrdersLoading(true);
    try {
      const token = await staffUser.getIdToken();
      const list = await portalFetchTestOrders(token);
      setTestOrders(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load Super User test orders.');
    } finally {
      setTestOrdersLoading(false);
    }
  }, [staffUser, isSuperAdmin]);

  const loadOverview = useCallback(async (): Promise<PortalInternalOverview | null> => {
    setLoading(true);
    setError(null);
    try {
      const token = await staffUser.getIdToken();
      const data = await portalFetchInternalOverview(token);
      setOverview(data);
      setSettingsDraft(data.settings || {});
      setPublicUrlDraft(data.settings?.publicPortalUrl || '');
      if (data.testModeCustomers?.length) {
        setSelectedTestCustomerCode((prev) => prev || data.testModeCustomers![0].customerCode);
      }
      return data;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load Customer Portal overview.');
      return null;
    } finally {
      setLoading(false);
    }
  }, [staffUser]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  useEffect(() => {
    if (subTab === 'test_orders' && isSuperAdmin) {
      void loadTestOrders();
    }
  }, [subTab, isSuperAdmin, loadTestOrders]);

  const handleSyncMastersNow = async () => {
    setSyncing(true);
    setError(null);
    setStatusMessage(null);
    try {
      const token = await staffUser.getIdToken();
      const [custSnap, itemSnap, convSnap] = await Promise.all([
        getDocs(
          query(
            collection(db, 'customerMaster'),
            where('customerCode', '>=', ''),
            ...(isSuperAdmin ? [] : [where('createdBy', '==', userProfile.uid)]),
            orderBy('customerCode', 'asc'),
            limit(500)
          )
        ),
        getDocs(
          query(
            collection(db, 'itemMaster'),
            where('itemCode', '>=', ''),
            orderBy('itemCode', 'asc'),
            limit(500)
          )
        ),
        getDocs(
          query(
            collection(db, 'itemCodeConversions'),
            where('otherItemCode', '>=', ''),
            orderBy('otherItemCode', 'asc'),
            limit(500)
          )
        ),
      ]);
      const customers = custSnap.docs.map((d) =>
        normalizeCustomerRecord({ id: d.id, ...(d.data() as Partial<CustomerMasterRecord>) })
      );
      const items = itemSnap.docs.map((d) => ({
        id: d.id,
        ...(d.data() as Omit<ItemMasterRecord, 'id'>),
      }));
      const conversions = convSnap.docs.map((d) => ({
        id: d.id,
        ...(d.data() as Omit<ItemCodeConversionRecord, 'id'>),
      }));
      const res = await portalSyncMasters(token, {
        customers,
        items,
        conversions,
        stock: stockBalances.map((s) => ({
          itemCode: s.itemCode,
          availableStock: s.availableStock,
          stockDate: s.lastUpdatedDate,
        })),
      });
      setStatusMessage(
        `Synced ${res.syncedCustomerCount} customers, ${res.syncedItemCount} items, ${res.syncedConversionCount} aliases${res.syncedStockCount ? `, and ${res.syncedStockCount} stock items` : ''} to the Customer Portal.`
      );
      await loadOverview();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to sync masters.');
    } finally {
      setSyncing(false);
    }
  };

  const openActivationModal = (cust: CustomerPortalAccount) => {
    setActivationTarget(cust);
    setActivationExpiryHours(24);
    setShowShareTempPwd(false);
    setLoadingShareTempPwd(false);
    setGeneratedActivation(
      cust.activeInviteUrl
        ? {
            activationUrl: cust.activeInviteUrl,
            otp: '',
            tempPassword: '',
            expiresAt: cust.activationExpiresAt || '',
            expiresInHours: 24,
          }
        : null
    );
    setCopiedField(null);
    setError(null);

    if (cust.activeInviteUrl && cust.hasTempPassword) {
      setLoadingShareTempPwd(true);
      void (async () => {
        try {
          const token = await staffUser.getIdToken();
          const res = await portalRevealTempPassword(token, cust.customerAccountId);
          setGeneratedActivation((prev) =>
            prev ? { ...prev, tempPassword: res.tempPassword } : prev
          );
        } catch {
          // Staff can still generate a fresh link+temp password if needed.
        } finally {
          setLoadingShareTempPwd(false);
        }
      })();
    }
  };

  const handleGenerateActivationLink = async () => {
    if (!activationTarget) return;
    setGeneratingActivation(true);
    setError(null);
    try {
      const token = await staffUser.getIdToken();
      const baseUrl = typeof window !== 'undefined' ? window.location.origin : '';
      const res = await portalGenerateActivationLink(token, activationTarget.customerAccountId, {
        expiresInHours: activationExpiryHours,
        baseUrl,
      });
      setGeneratedActivation({
        activationUrl: res.activationUrl,
        otp: res.otp,
        tempPassword: res.tempPassword || '',
        expiresAt: res.expiresAt,
        expiresInHours: res.expiresInHours,
      });
      setShowShareTempPwd(true);
      setCopiedField(null);
      await loadOverview();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to generate one-time link.');
    } finally {
      setGeneratingActivation(false);
    }
  };

  const handleQuickCreateInviteLink = async (cust: CustomerPortalAccount) => {
    setGeneratingRowId(cust.customerAccountId);
    setError(null);
    setStatusMessage(null);
    try {
      const token = await staffUser.getIdToken();
      const baseUrl = typeof window !== 'undefined' ? window.location.origin : '';
      const res = await portalGenerateActivationLink(token, cust.customerAccountId, {
        expiresInHours: 24,
        baseUrl,
      });
      setStatusMessage(
        `One-time onboarding link created for ${cust.companyName || cust.customerName} (${cust.customerCode}). Copy and send it to the customer.`
      );
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              customers: prev.customers.map((item) =>
                item.customerAccountId === cust.customerAccountId
                  ? {
                      ...item,
                      ...res.customer,
                      activeInviteUrl: res.activationUrl,
                      activationExpiresAt: res.expiresAt,
                      kpis: item.kpis,
                    }
                  : item
              ),
            }
          : prev
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create one-time link.');
    } finally {
      setGeneratingRowId(null);
    }
  };

  const handleCopyRowLink = async (custId: string, url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedRowId(custId);
      window.setTimeout(() => setCopiedRowId((prev) => (prev === custId ? null : prev)), 2000);
    } catch {
      setError('Unable to copy automatically. Please copy the link manually.');
    }
  };

  const handleToggleRevealPassword = async (cust: CustomerPortalAccount) => {
    if (!isSuperAdmin) return;
    const id = cust.customerAccountId;
    if (revealedPasswords[id] !== undefined) {
      setRevealedPasswords((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      return;
    }
    setRevealingPasswordIds((prev) => ({ ...prev, [id]: true }));
    setError(null);
    try {
      const token = await staffUser.getIdToken();
      const res = await portalRevealCustomerPassword(token, id);
      setRevealedPasswords((prev) => ({ ...prev, [id]: res.password }));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to view customer password.');
    } finally {
      setRevealingPasswordIds((prev) => ({ ...prev, [id]: false }));
    }
  };

  const handleCopyText = async (
    value: string,
    field: 'link' | 'otp' | 'tempPwd' | 'message'
  ) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      window.setTimeout(() => setCopiedField((prev) => (prev === field ? null : prev)), 2000);
    } catch {
      setError('Unable to copy automatically. Please copy the text manually.');
    }
  };

  const handleEnterCustomerTestMode = async (customerCode: string) => {
    if (!isSuperAdmin || !onEnterTestMode || !customerCode) return;
    setEnteringTestMode(true);
    setError(null);
    try {
      const token = await staffUser.getIdToken();
      const session = await portalStartTestMode(token, customerCode);
      onEnterTestMode(session, overview?.testModeCustomers || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to enter Customer View / Test Mode.');
    } finally {
      setEnteringTestMode(false);
    }
  };

  const handleDeleteAdminTestOrder = async (orderRef: string) => {
    setDeletingTestRef(orderRef);
    setError(null);
    setStatusMessage(null);
    try {
      const token = await staffUser.getIdToken();
      await portalDeleteTestOrder(token, orderRef);
      setConfirmDeleteTestRef(null);
      setStatusMessage(`Deleted Super User Test Order ${orderRef}.`);
      await Promise.all([loadTestOrders(), loadOverview()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to delete test order.');
    } finally {
      setDeletingTestRef(null);
    }
  };

  const openOrderModal = (order: CustomerPortalOrder) => {
    setSelectedOrder(order);
    setNextStatus(order.currentStatus);
    setStatusRemarks(order.statusRemarks || '');
    setLinkedSoNumber(order.internalOrderNumber || '');
    const map: Record<number, number> = {};
    for (const l of order.lines) {
      map[l.lineNumber] = l.approvedQuantity > 0 ? l.approvedQuantity : l.orderedQuantity;
    }
    setApprovedQtyMap(map);
  };

  const handleSaveOrderUpdate = async () => {
    if (!selectedOrder) return;
    setSavingOrder(true);
    setError(null);
    setStatusMessage(null);
    try {
      const token = await staffUser.getIdToken();
      const approvedLines = selectedOrder.lines.map((l) => ({
        lineNumber: l.lineNumber,
        approvedQuantity: Number.isFinite(approvedQtyMap[l.lineNumber])
          ? Math.max(0, approvedQtyMap[l.lineNumber])
          : l.orderedQuantity,
      }));
      const res = await portalUpdateOrderStatus(token, selectedOrder.orderRef, {
        status: nextStatus,
        remarks: statusRemarks.trim(),
        approvedLines,
        internalOrderNumber: linkedSoNumber.trim() || undefined,
      });
      await recordAuditLog({
        actorUid: userProfile.uid,
        actorEmail: userProfile.email,
        actorName: userProfile.displayName,
        action: 'CUSTOMER_ORDER_STATUS_UPDATED',
        targetType: 'order',
        targetId: selectedOrder.orderRef,
        fieldModified: 'currentStatus',
        previousValue: selectedOrder.currentStatus,
        updatedValue: nextStatus,
        summary: `Updated customer order ${selectedOrder.orderRef} status to ${getStageLabel(nextStatus)}${linkedSoNumber.trim() ? ` (linked SO ${linkedSoNumber.trim()})` : ''}`,
      });
      setStatusMessage(`Updated ${res.order.orderRef} to ${getStageLabel(res.order.currentStatus)}.`);
      setSelectedOrder(null);
      await loadOverview();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update order status.');
    } finally {
      setSavingOrder(false);
    }
  };

  const openCustomerModal = (cust: CustomerPortalAccount) => {
    setEditingCustomer(cust);
    setCustNameDraft(cust.customerName || '');
    setCustBizNameDraft(cust.companyName || cust.customerName || '');
    setCustEmailDraft(cust.email || '');
    setCustPhoneDraft(cust.phone || '');
    setCustAddressDraft(cust.shippingAddress || '');
    setCustTaxIdDraft(cust.taxId || '');
    setCustEmailAuthDraft(Boolean(cust.emailAuthorized ?? cust.emailVerified));
    setCustPhoneAuthDraft(Boolean(cust.phoneAuthorized ?? cust.phoneVerified));
    setCustLoginStatusDraft(
      cust.customerLoginStatus === 'inactive' || cust.accountStatus !== 'active'
        ? 'inactive'
        : 'active'
    );
    setCustRegionDraft(cust.region || '');
    setCustSeNameDraft(cust.assignedSalesExecName || '');
    setCustSeEmailDraft(cust.assignedSalesExecEmail || '');
    setCustAsmNameDraft(cust.assignedAsmName || '');
  };

  const handleSaveCustomerUpdate = async () => {
    if (!editingCustomer) return;
    const cleanEmail = custEmailDraft.trim().toLowerCase();
    const cleanPhone = custPhoneDraft.trim();
    const phoneDigits = cleanPhone.replace(/\D/g, '');
    if (custLoginStatusDraft === 'active') {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        setError('A valid Authorized Email Address is required before activating customer login.');
        return;
      }
      if (phoneDigits.length < 7) {
        setError('A valid Contact Number is required before activating customer login.');
        return;
      }
      if (!custEmailAuthDraft || !custPhoneAuthDraft) {
        setError('Verify/authorize both Email Address and Contact Number before activating customer login.');
        return;
      }
    }

    setSavingCustomer(true);
    setError(null);
    setStatusMessage(null);
    try {
      const token = await staffUser.getIdToken();
      const mappedAccountStatus: 'active' | 'suspended' =
        custLoginStatusDraft === 'active' ? 'active' : 'suspended';

      await portalUpdateCustomerStatus(token, editingCustomer.customerAccountId, {
        customerName: custNameDraft.trim() || undefined,
        businessName: custBizNameDraft.trim() || undefined,
        email: cleanEmail,
        phone: cleanPhone,
        address: custAddressDraft.trim(),
        taxId: custTaxIdDraft.trim(),
        emailAuthorized: custEmailAuthDraft,
        phoneAuthorized: custPhoneAuthDraft,
        customerLoginStatus: custLoginStatusDraft,
        accountStatus: mappedAccountStatus,
        region: custRegionDraft.trim() || undefined,
        assignedSalesExecName: custSeNameDraft.trim(),
        assignedSalesExecEmail: custSeEmailDraft.trim().toLowerCase(),
        assignedAsmName: custAsmNameDraft.trim(),
      });

      // Best-effort sync back to authoritative database customerMaster document
      if (canEditMaster) {
        try {
          const masterRef = doc(db, 'customerMaster', editingCustomer.customerCode.toUpperCase());
          const masterSnap = await getDoc(masterRef);
          if (masterSnap.exists()) {
            const existing = masterSnap.data() as Partial<CustomerMasterRecord>;
            await updateDoc(masterRef, {
              dealerName: custNameDraft.trim() || existing.dealerName || editingCustomer.customerName,
              customerName: custNameDraft.trim() || existing.customerName || editingCustomer.customerName,
              businessName: custBizNameDraft.trim() || custNameDraft.trim() || existing.businessName || editingCustomer.companyName,
              email: cleanEmail,
              phone: cleanPhone,
              address: custAddressDraft.trim(),
              taxId: custTaxIdDraft.trim(),
              emailAuthorized: custEmailAuthDraft,
              phoneAuthorized: custPhoneAuthDraft,
              customerLoginStatus: custLoginStatusDraft,
              region: custRegionDraft.trim() || existing.region || editingCustomer.region || 'Unassigned',
              assignedSalesExecName: custSeNameDraft.trim(),
              assignedSalesExecEmail: custSeEmailDraft.trim().toLowerCase(),
              asm: custAsmNameDraft.trim() || existing.asm || 'Unassigned',
              mc: existing.mc || 'Standard',
              cluster: existing.cluster || 'General',
              createdDate: existing.createdDate || new Date().toISOString().slice(0, 10),
              isActive: existing.isActive ?? true,
              updatedBy: userProfile.uid,
              updatedByEmail: userProfile.email,
              updatedAt: serverTimestamp(),
            });
          }
        } catch {
          // Non-fatal: portal store update already succeeded
        }
      }

      await recordAuditLog({
        actorUid: userProfile.uid,
        actorEmail: userProfile.email,
        actorName: userProfile.displayName,
        action: 'CUSTOMER_PORTAL_STATUS_CHANGED',
        targetType: 'customer',
        targetId: editingCustomer.customerCode,
        fieldModified: 'customerLoginStatus',
        previousValue: editingCustomer.customerLoginStatus || editingCustomer.accountStatus,
        updatedValue: custLoginStatusDraft,
        summary: `Updated customer login ${editingCustomer.customerCode} (${custBizNameDraft.trim() || editingCustomer.companyName}) — login ${custLoginStatusDraft}`,
      });
      setStatusMessage(`Updated customer login access for ${editingCustomer.customerCode}.`);
      setEditingCustomer(null);
      await loadOverview();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update customer account.');
    } finally {
      setSavingCustomer(false);
    }
  };

  const handleMarkNotifRead = async (id: string) => {
    try {
      const token = await staffUser.getIdToken();
      await portalMarkInternalNotifRead(token, id);
      setOverview((prev) =>
        prev
          ? { ...prev, notifications: prev.notifications.map((n) => (n.id === id ? { ...n, isRead: true } : n)) }
          : prev
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to mark notification read.');
    }
  };

  const handleMarkAllNotifsRead = async () => {
    try {
      const token = await staffUser.getIdToken();
      await portalMarkAllInternalNotifsRead(token);
      setOverview((prev) =>
        prev ? { ...prev, notifications: prev.notifications.map((n) => ({ ...n, isRead: true })) } : prev
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to mark notifications read.');
    }
  };

  const handleSaveSettings = async () => {
    setSavingSettings(true);
    setError(null);
    setStatusMessage(null);
    try {
      const token = await staffUser.getIdToken();
      const updated = await portalUpdateSettings(token, settingsDraft);
      setOverview((prev) => (prev ? { ...prev, settings: updated } : prev));
      setSettingsDraft(updated);
      setPublicUrlDraft(updated.publicPortalUrl || '');
      await loadOverview();
      setStatusMessage('Customer Portal security settings saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save security settings.');
    } finally {
      setSavingSettings(false);
    }
  };

  const handleSavePublicPortalUrl = async () => {
    if (!canManageCustomers) return;
    setSavingPublicUrl(true);
    setError(null);
    setStatusMessage(null);
    try {
      const token = await staffUser.getIdToken();
      const updated = await portalUpdateSettings(token, {
        publicPortalUrl: publicUrlDraft.trim(),
      });
      setPublicUrlDraft(updated.publicPortalUrl || '');
      const refreshed = await loadOverview();
      if (activationTarget && refreshed) {
        const refreshedCust = refreshed.customers.find(
          (item) => item.customerAccountId === activationTarget.customerAccountId
        );
        if (refreshedCust) {
          setActivationTarget(refreshedCust);
          if (refreshedCust.activeInviteUrl) {
            setGeneratedActivation((prev) =>
              prev
                ? {
                    ...prev,
                    activationUrl: refreshedCust.activeInviteUrl!,
                    expiresAt: refreshedCust.activationExpiresAt || prev.expiresAt,
                  }
                : null
            );
          }
        }
      }
      setStatusMessage(
        updated.publicPortalUrl
          ? `Published Customer Portal URL saved (${updated.publicPortalUrl}). Active customer links updated.`
          : 'Published Customer Portal URL cleared.'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save Published Portal URL.');
    } finally {
      setSavingPublicUrl(false);
    }
  };

  const filteredOrders = useMemo(() => {
    const list = overview?.orders || [];
    const q = orderSearch.trim().toLowerCase();
    return list.filter((ord) => {
      if (orderSeriesFilter !== 'all' && ord.series !== orderSeriesFilter) return false;
      if (orderStatusFilter !== 'all' && ord.currentStatus !== orderStatusFilter) return false;
      if (regionFilter !== 'all' && ord.region !== regionFilter) return false;
      if (!q) return true;
      return (
        ord.orderRef.toLowerCase().includes(q) ||
        ord.customerCode.toLowerCase().includes(q) ||
        ord.companyName.toLowerCase().includes(q) ||
        (ord.internalOrderNumber || '').toLowerCase().includes(q)
      );
    });
  }, [overview?.orders, orderSearch, orderSeriesFilter, orderStatusFilter, regionFilter]);

  const filteredCustomers = useMemo(() => {
    const list = overview?.customers || [];
    const q = customerSearch.trim().toLowerCase();
    return list.filter((c) => {
      if (customerStatusFilter !== 'all' && c.accountStatus !== customerStatusFilter) return false;
      if (regionFilter !== 'all' && c.region !== regionFilter) return false;
      if (!q) return true;
      return (
        c.customerCode.toLowerCase().includes(q) ||
        c.companyName.toLowerCase().includes(q) ||
        c.customerName.toLowerCase().includes(q) ||
        c.email.toLowerCase().includes(q) ||
        c.phone.toLowerCase().includes(q)
      );
    });
  }, [overview?.customers, customerSearch, customerStatusFilter, regionFilter]);

  const selectedProfileCustomer = useMemo(
    () =>
      selectedCustomerProfileId
        ? (overview?.customers || []).find(
            (c) => c.customerAccountId === selectedCustomerProfileId
          ) || null
        : null,
    [overview?.customers, selectedCustomerProfileId]
  );

  const changeRequestedCount = useMemo(
    () => (overview?.customers || []).filter((c) => Boolean(c.changeRequested)).length,
    [overview?.customers]
  );

  const unreadNotifCount = useMemo(
    () => (overview?.notifications || []).filter((n) => !n.isRead).length,
    [overview?.notifications]
  );

  const pendingApprovalsCount = useMemo(
    () => (overview?.customers || []).filter((c) => c.accountStatus === 'pending_approval').length,
    [overview?.customers]
  );

  const pendingReviewOrdersCount = useMemo(
    () =>
      (overview?.orders || []).filter((o) =>
        ['submitted', 'pending_review', 'under_review'].includes(o.currentStatus)
      ).length,
    [overview?.orders]
  );

  return (
    <div className="space-y-5">
      {/* Scope Header Strip */}
      <div className="glass-panel rounded-2xl p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-bold text-slate-900">Customer Portal Administration</h2>
            <span className="text-[11px] font-semibold text-blue-800 bg-blue-50 border border-blue-200 px-2 py-0.5 rounded">
              {isSuperAdmin ? 'Super User' : formatRoleLabel(userProfile.role)}
            </span>
            <span className="text-[11px] font-mono text-slate-700 bg-slate-100 border border-slate-200 px-2 py-0.5 rounded">
              Scope:{' '}
              {overview?.caller.isSuperAdmin
                ? 'All Regions (R1–R7)'
                : overview?.caller.authorizedRegions?.length
                  ? overview.caller.authorizedRegions.join(', ')
                  : 'Assigned Accounts Only'}
            </span>
          </div>
          <p className="text-xs text-slate-500">
            Review customer-submitted PR & NB orders, update 13-stage tracking statuses, manage staff-controlled customer OTP login access, and review authentication logs.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={syncing}
            onClick={() => void handleSyncMastersNow()}
            className="px-3.5 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg inline-flex items-center gap-1.5 disabled:opacity-50 whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
            {syncing ? 'Syncing Masters...' : 'Sync Masters Now'}
          </button>
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadOverview()}
            className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 whitespace-nowrap"
          >
            Refresh
          </button>
        </div>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <div className="glass-card rounded-2xl p-4 space-y-1">
          <p className="text-xs font-medium text-slate-500">Portal Orders (In Scope)</p>
          <p className="text-2xl font-bold font-mono tabular-nums text-slate-900">
            {overview?.orders.length ?? 0}
          </p>
          <p className="text-[11px] text-amber-700 font-medium">
            {pendingReviewOrdersCount} awaiting review
          </p>
        </div>
        <div className="glass-card rounded-2xl p-4 space-y-1">
          <p className="text-xs font-medium text-slate-500">Customer Login Accounts</p>
          <p className="text-2xl font-bold font-mono tabular-nums text-blue-700">
            {overview?.customers.length ?? 0}
          </p>
          <p className="text-[11px] text-emerald-700 font-medium">
            {(overview?.customers || []).filter((c) => c.accountStatus === 'active' && c.customerLoginStatus !== 'inactive').length} active OTP login
          </p>
        </div>
        <div className="glass-card rounded-2xl p-4 space-y-1">
          <p className="text-xs font-medium text-slate-500">Synced Master Data</p>
          <p className="text-lg font-bold font-mono tabular-nums text-slate-900">
            {overview?.syncStatus.syncedCustomers ?? 0} / {overview?.syncStatus.syncedItems ?? 0}
          </p>
          <p className="text-[11px] text-slate-500">
            Customers / Items · {overview?.syncStatus.syncedConversions ?? 0} aliases
          </p>
        </div>
        <div className="glass-card rounded-2xl p-4 space-y-1">
          <p className="text-xs font-medium text-slate-500">Last Master Sync</p>
          <p className="text-xs font-mono font-semibold text-slate-800 pt-1">
            {overview?.syncStatus.lastMasterSyncAt
              ? formatDateTime(overview.syncStatus.lastMasterSyncAt)
              : 'Not synced yet'}
          </p>
          <p className="text-[11px] text-slate-500">Click Sync Masters to refresh</p>
        </div>
      </div>

      {error && (
        <div className="p-3.5 rounded-xl bg-red-50 border border-red-200 flex items-center justify-between gap-3 text-xs text-red-700">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} className="font-medium hover:text-red-900">
            Dismiss
          </button>
        </div>
      )}

      {statusMessage && (
        <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center justify-between gap-3 text-xs text-emerald-800">
          <span className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            {statusMessage}
          </span>
          <button type="button" onClick={() => setStatusMessage(null)} className="font-medium hover:text-emerald-950">
            Dismiss
          </button>
        </div>
      )}

      {/* Super User Customer View / Test Mode Launcher */}
      {isSuperAdmin && onEnterTestMode && (
        <div className="p-4 rounded-2xl bg-amber-50 border border-amber-300 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="space-y-0.5">
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-bold bg-slate-950 text-amber-300 px-2 py-0.5 rounded uppercase tracking-wide">
                <FlaskConical className="w-3.5 h-3.5" />
                Super User Only
              </span>
              <h3 className="text-sm font-bold text-slate-900">Customer View / Test Mode</h3>
            </div>
            <p className="text-xs text-amber-950">
              Preview the Customer Portal as any registered dealer without their credentials. Test orders are strictly isolated as <strong>SUPER USER TEST ORDER</strong>.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <select
              aria-label="Select customer for test mode"
              value={selectedTestCustomerCode}
              onChange={(e) => setSelectedTestCustomerCode(e.target.value)}
              className="px-3 py-2 text-xs border border-amber-400 rounded-lg bg-white text-slate-900 max-w-[260px]"
            >
              {(overview?.testModeCustomers || []).length === 0 ? (
                <option value="">Sync masters to load customers</option>
              ) : (
                (overview?.testModeCustomers || []).map((c) => (
                  <option key={c.customerCode} value={c.customerCode}>
                    {c.businessName || c.customerName} ({c.customerCode})
                  </option>
                ))
              )}
            </select>
            <button
              type="button"
              disabled={enteringTestMode || !selectedTestCustomerCode}
              onClick={() => void handleEnterCustomerTestMode(selectedTestCustomerCode)}
              className="px-4 py-2 text-xs font-bold text-white bg-slate-950 hover:bg-slate-800 rounded-lg disabled:opacity-50 inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <FlaskConical className="w-3.5 h-3.5 text-amber-300" />
              <span>{enteringTestMode ? 'Opening...' : 'Enter Customer View'}</span>
            </button>
          </div>
        </div>
      )}

      {/* Sub-Tabs */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-200 pb-0">
        {[
          { id: 'orders' as const, label: 'Customer Orders', icon: ClipboardList, badge: pendingReviewOrdersCount || undefined },
          { id: 'customers' as const, label: 'Customer Login Management', icon: Users, badge: (changeRequestedCount || pendingApprovalsCount) || undefined },
          ...(canViewOutstanding
            ? [{ id: 'outstanding' as const, label: 'Outstanding Reports', icon: FileSpreadsheet, badge: undefined }]
            : []),
          { id: 'notifications' as const, label: 'Notifications', icon: Bell, badge: unreadNotifCount || undefined },
          ...(isSuperAdmin
            ? [{ id: 'test_orders' as const, label: 'Test Orders', icon: FlaskConical, badge: overview?.testOrdersCount || undefined }]
            : []),
          ...(canViewSecurity
            ? [{ id: 'security' as const, label: 'Security & OTP Logs', icon: ShieldAlert, badge: undefined }]
            : []),
        ].map((tab) => {
          const Icon = tab.icon;
          const active = subTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setSubTab(tab.id);
                if (tab.id !== 'customers') setSelectedCustomerProfileId(null);
              }}
              className={`px-3.5 py-2.5 text-xs sm:text-sm font-medium inline-flex items-center gap-1.5 border-b-2 transition-colors whitespace-nowrap ${
                active
                  ? 'border-blue-600 text-blue-800 font-semibold'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              <Icon className="w-4 h-4" />
              <span>{tab.label}</span>
              {tab.badge ? (
                <span className="px-1.5 py-0.2 text-[10px] font-bold bg-amber-100 text-amber-800 rounded-full">
                  {tab.badge}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>

      {/* ==================== SUB-TAB: CUSTOMER ORDERS ==================== */}
      {subTab === 'orders' && (
        <div className="glass-panel rounded-2xl overflow-hidden">
          <div className="p-4 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="relative flex-1 max-w-sm">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={orderSearch}
                onChange={(e) => setOrderSearch(e.target.value)}
                placeholder="Search ref, customer code, company, SO..."
                className="w-full pl-9 pr-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Filter by region"
                value={regionFilter}
                onChange={(e) => setRegionFilter(e.target.value)}
                className="px-2.5 py-2 text-xs border border-slate-300 rounded-lg bg-white"
              >
                <option value="all">All Authorized Regions</option>
                {REGION_CODES.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>

              <select
                aria-label="Filter by category"
                value={orderSeriesFilter}
                onChange={(e) => setOrderSeriesFilter(e.target.value as 'all' | OrderSeries)}
                className="px-2.5 py-2 text-xs border border-slate-300 rounded-lg bg-white"
              >
                <option value="all">All Categories</option>
                <option value="PR">PR</option>
                <option value="NB">NB</option>
              </select>

              <select
                aria-label="Filter by status"
                value={orderStatusFilter}
                onChange={(e) => setOrderStatusFilter(e.target.value as 'all' | CustomerOrderStatus)}
                className="px-2.5 py-2 text-xs border border-slate-300 rounded-lg bg-white"
              >
                <option value="all">All Statuses</option>
                {CUSTOMER_ORDER_STAGES.map((st) => (
                  <option key={st.key} value={st.key}>
                    {st.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {loading ? (
            <div className="p-6 space-y-2.5">
              {[1, 2, 3].map((n) => (
                <div key={n} className="h-12 bg-slate-100 rounded animate-pulse" />
              ))}
            </div>
          ) : filteredOrders.length === 0 ? (
            <div className="p-10 text-center text-xs text-slate-500">
              No customer portal orders found in your authorized scope.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500 font-medium">
                    <th className="py-2.5 px-4 whitespace-nowrap">Order Ref</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Customer</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Region</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Cat</th>
                    <th className="py-2.5 px-3 whitespace-nowrap text-right">Ord / App Qty</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Status</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Updated</th>
                    <th className="py-2.5 px-4 text-right whitespace-nowrap">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {filteredOrders.map((ord) => (
                    <tr key={ord.orderRef} className="hover:bg-slate-50/80">
                      <td className="py-2.5 px-4 whitespace-nowrap">
                        <div className="font-mono font-semibold text-blue-800">{ord.orderRef}</div>
                        {ord.internalOrderNumber && (
                          <div className="text-[10px] font-mono text-emerald-700">SO: {ord.internalOrderNumber}</div>
                        )}
                      </td>
                      <td className="py-2.5 px-3">
                        <div className="font-medium text-slate-900">{ord.companyName || ord.customerName}</div>
                        <div className="text-[11px] font-mono text-slate-500">{ord.customerCode}</div>
                      </td>
                      <td className="py-2.5 px-3 font-mono font-medium text-slate-700 whitespace-nowrap">
                        {ord.region || '—'}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <span className="px-1.5 py-0.5 rounded font-semibold bg-slate-100 text-slate-800">
                          {ord.series}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                        {ord.totalOrderedQuantity} / <strong>{ord.totalApprovedQuantity}</strong>
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <span
                          className={`px-2 py-0.5 rounded border font-medium text-[11px] ${getStatusBadgeClasses(
                            ord.currentStatus
                          )}`}
                        >
                          {getStageLabel(ord.currentStatus)}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-slate-500 whitespace-nowrap">
                        {formatDateTime(ord.updatedAt)}
                      </td>
                      <td className="py-2.5 px-4 text-right whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => openOrderModal(ord)}
                          className="px-2.5 py-1 text-xs font-semibold text-blue-700 bg-blue-50 border border-blue-200 rounded-md hover:bg-blue-100"
                        >
                          Review
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* ==================== SUB-TAB: CUSTOMER LOGIN MANAGEMENT ==================== */}
      {subTab === 'customers' && selectedProfileCustomer && (
        <CustomerPortalProfilePanel
          staffUser={staffUser}
          userProfile={userProfile}
          isSuperAdmin={isSuperAdmin}
          customer={selectedProfileCustomer}
          publicPortalUrl={overview?.settings?.publicPortalUrl || ''}
          onPublicPortalUrlSaved={() => {
            void loadOverview();
          }}
          backLabel="Back to customer list"
          onBack={() => setSelectedCustomerProfileId(null)}
          onOpenShareModal={(cust) => openActivationModal(cust)}
          onStatusToast={(msg) => setStatusMessage(msg)}
          onErrorToast={(msg) => setError(msg)}
          onCustomerUpdated={(updated) =>
            setOverview((prev) =>
              prev
                ? {
                    ...prev,
                    customers: prev.customers.map((item) =>
                      item.customerAccountId === updated.customerAccountId
                        ? { ...item, ...updated, kpis: item.kpis }
                        : item
                    ),
                  }
                : prev
            )
          }
        />
      )}

      {subTab === 'customers' && !selectedProfileCustomer && (() => {
        const hasPreviewLinks =
          (overview?.customers || []).some((c) => isPreviewProxyUrl(c.activeInviteUrl)) ||
          (!overview?.settings?.publicPortalUrl &&
            typeof window !== 'undefined' &&
            isPreviewProxyUrl(window.location.origin));
        return (
          <div className="space-y-3">
            {canManageCustomers && hasPreviewLinks && (
              <div className="p-3.5 rounded-2xl bg-amber-50 border border-amber-300 text-amber-950 flex flex-col lg:flex-row lg:items-center justify-between gap-3 text-xs">
                <div className="flex items-start gap-2.5">
                  <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                  <div className="leading-relaxed">
                    <strong>WhatsApp / iOS Safari link fix:</strong> You are currently viewing the
                    AI Studio preview domain (<code>ais-dev-</code> / <code>ais-pre-</code>). Mobile
                    browsers block the preview cookie with{' '}
                    <em>&ldquo;Action required to load your app&rdquo;</em> or{' '}
                    <em>&ldquo;Failed to load app&rdquo;</em>. Publish the app and save your live
                    Published App URL here so all generated one-time links open directly for
                    customers.
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <input
                    type="url"
                    value={publicUrlDraft}
                    onChange={(e) => setPublicUrlDraft(e.target.value)}
                    placeholder="https://your-published-app-url.run.app"
                    aria-label="Published Customer Portal URL"
                    className="w-64 sm:w-72 px-3 py-1.5 text-xs font-mono bg-white border border-amber-300 rounded-lg text-slate-900"
                  />
                  <button
                    type="button"
                    disabled={savingPublicUrl}
                    onClick={() => void handleSavePublicPortalUrl()}
                    className="px-3 py-1.5 text-xs font-semibold text-white bg-amber-800 hover:bg-amber-900 rounded-lg disabled:opacity-50 whitespace-nowrap"
                  >
                    {savingPublicUrl ? 'Saving...' : 'Save Portal URL'}
                  </button>
                </div>
              </div>
            )}
            <div className="glass-panel rounded-2xl overflow-hidden">
          <div className="p-4 border-b border-slate-200 flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div className="relative flex-1 max-w-sm">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={customerSearch}
                onChange={(e) => setCustomerSearch(e.target.value)}
                placeholder="Search customer code, name, email, phone..."
                className="w-full pl-9 pr-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Filter customers by login status"
                value={customerStatusFilter}
                onChange={(e) =>
                  setCustomerStatusFilter(
                    e.target.value as 'all' | 'pending_approval' | 'active' | 'suspended'
                  )
                }
                className="px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
              >
                <option value="all">All Login Statuses</option>
                <option value="active">Login Active</option>
                <option value="suspended">Login Inactive / Suspended</option>
                <option value="pending_approval">Pending Verification</option>
              </select>

              {canViewSecurity && (
                <button
                  type="button"
                  onClick={() => setSubTab('security')}
                  className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 inline-flex items-center gap-1.5 whitespace-nowrap"
                >
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-700" />
                  <span>Login &amp; OTP Logs</span>
                </button>
              )}
            </div>
          </div>

          {filteredCustomers.length === 0 ? (
            <div className="p-10 text-center text-xs text-slate-500">
              No portal-enabled customers found in your authorized scope. Add or activate customers in Customer Master and sync masters.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500 font-medium">
                    <th className="py-2.5 px-4 whitespace-nowrap">ID / Name</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Contact number</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Email</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">2-step method</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Password</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Status</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Change request</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">One-time link</th>
                    <th className="py-2.5 px-4 text-right whitespace-nowrap">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {filteredCustomers.map((c) => {
                    const isLoginActive =
                      c.accountStatus === 'active' && c.customerLoginStatus !== 'inactive';
                    const onboarding =
                      c.onboardingStatus ||
                      (c.hasPassword
                        ? 'active'
                        : c.activeInviteUrl
                          ? 'invited'
                          : c.email || c.phone
                            ? 'invited'
                            : 'new');
                    const statusBadge =
                      onboarding === 'active'
                        ? { label: 'Active', cls: 'bg-emerald-50 text-emerald-800 border-emerald-200' }
                        : onboarding === 'verified'
                          ? { label: 'Password pending', cls: 'bg-blue-50 text-blue-800 border-blue-200' }
                          : onboarding === 'invited'
                            ? { label: 'Link sent', cls: 'bg-amber-50 text-amber-800 border-amber-300' }
                            : { label: 'No contact details', cls: 'bg-slate-100 text-slate-700 border-slate-300' };
                    const has2StepChoice =
                      Boolean(c.hasPassword) ||
                      onboarding === 'verified' ||
                      onboarding === 'active' ||
                      Boolean(c.emailVerified || c.phoneVerified);
                    const verifyLabel = has2StepChoice
                      ? c.preferredVerificationMethod === 'email_otp'
                        ? 'Email'
                        : 'Contact number'
                      : '—';
                    const revealed = revealedPasswords[c.customerAccountId];
                    const revealing = Boolean(revealingPasswordIds[c.customerAccountId]);
                    const isRowGenerating = generatingRowId === c.customerAccountId;

                    return (
                      <tr key={c.customerAccountId} className="hover:bg-slate-50/80">
                        <td className="py-2.5 px-4">
                          <div className="font-mono text-[11px] font-semibold text-blue-700">
                            {c.customerCode}
                          </div>
                          <div className="font-medium text-slate-900">
                            {c.companyName || c.customerName}
                          </div>
                          {c.region && (
                            <div className="text-[10px] text-slate-500">
                              Region {c.region}
                              {c.assignedSalesExecName ? ` · ${c.assignedSalesExecName}` : ''}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          {c.phone ? (
                            <span className="font-mono text-slate-800">{c.phone}</span>
                          ) : (
                            <span className="text-slate-400 italic">Missing</span>
                          )}
                        </td>
                        <td className="py-2.5 px-3">
                          {c.email ? (
                            <span className="text-slate-800 break-all">{c.email}</span>
                          ) : (
                            <span className="text-slate-400 italic">Missing</span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          {verifyLabel === '—' ? (
                            <span className="text-slate-400">—</span>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-100 border border-slate-200 text-slate-800 font-medium text-[11px]">
                              {verifyLabel === 'Email' ? (
                                <Mail className="w-3 h-3 text-emerald-700" />
                              ) : (
                                <Smartphone className="w-3 h-3 text-emerald-700" />
                              )}
                              {verifyLabel}
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          {!c.hasPassword ? (
                            <span className="text-slate-400">—</span>
                          ) : isSuperAdmin ? (
                            <div className="inline-flex items-center gap-1.5">
                              <span
                                className={`font-mono text-[11px] px-1.5 py-0.5 rounded ${
                                  revealed !== undefined
                                    ? 'bg-amber-50 border border-amber-300 text-slate-900 font-semibold'
                                    : 'text-slate-600'
                                }`}
                              >
                                {revealed !== undefined ? revealed : '••••••'}
                              </span>
                              <button
                                type="button"
                                disabled={revealing}
                                onClick={() => void handleToggleRevealPassword(c)}
                                className="px-2 py-0.5 text-[11px] font-semibold text-slate-700 bg-white border border-slate-300 rounded hover:bg-slate-100 inline-flex items-center gap-1 disabled:opacity-50"
                              >
                                {revealed !== undefined ? (
                                  <>
                                    <EyeOff className="w-3 h-3" />
                                    Hide
                                  </>
                                ) : (
                                  <>
                                    <Eye className="w-3 h-3" />
                                    {revealing ? '...' : 'View'}
                                  </>
                                )}
                              </button>
                            </div>
                          ) : (
                            <span className="text-[11px] font-medium text-emerald-700">Set</span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          <div className="flex flex-col gap-1 items-start">
                            <span
                              className={`px-2 py-0.5 rounded border font-semibold text-[10px] ${statusBadge.cls}`}
                            >
                              {statusBadge.label}
                            </span>
                            {onboarding === 'active' && !isLoginActive && (
                              <span className="px-1.5 py-0.5 rounded border font-medium text-[10px] bg-red-50 text-red-700 border-red-200">
                                Login paused
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          {c.changeRequested ? (
                            <span className="px-2 py-0.5 rounded-full border font-semibold text-[10px] bg-amber-100 text-amber-900 border-amber-300">
                              Requested
                            </span>
                          ) : (
                            <span className="text-slate-400">—</span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 min-w-[230px]">
                          {!canManageCustomers ? (
                            <span className="text-slate-400">—</span>
                          ) : c.activeInviteUrl ? (
                            <div className="space-y-1.5">
                              <div className="flex items-center gap-1">
                                <input
                                  type="text"
                                  readOnly
                                  aria-label={`One-time link for ${c.customerCode}`}
                                  value={c.activeInviteUrl}
                                  className="w-36 sm:w-44 px-2 py-1 text-[10px] font-mono bg-white border border-slate-300 rounded text-slate-700"
                                />
                                <button
                                  type="button"
                                  onClick={() =>
                                    void handleCopyRowLink(c.customerAccountId, c.activeInviteUrl!)
                                  }
                                  className="px-2 py-1 text-[10px] font-semibold bg-emerald-700 text-white rounded hover:bg-emerald-800 whitespace-nowrap"
                                >
                                  {copiedRowId === c.customerAccountId ? 'Copied' : 'Copy'}
                                </button>
                                <button
                                  type="button"
                                  title="Share link via WhatsApp / SMS / Email"
                                  onClick={() => openActivationModal(c)}
                                  className="p-1 text-slate-600 bg-white border border-slate-300 rounded hover:bg-slate-50"
                                >
                                  <Share2 className="w-3 h-3" />
                                </button>
                              </div>
                              <button
                                type="button"
                                disabled={isRowGenerating}
                                onClick={() => void handleQuickCreateInviteLink(c)}
                                className="text-[10px] font-medium text-blue-700 hover:underline disabled:opacity-50"
                              >
                                {isRowGenerating ? 'Creating...' : 'Create new link'}
                              </button>
                            </div>
                          ) : (
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                disabled={isRowGenerating}
                                onClick={() => void handleQuickCreateInviteLink(c)}
                                className={`px-2.5 py-1 text-[11px] font-semibold rounded-md inline-flex items-center gap-1 whitespace-nowrap disabled:opacity-50 ${
                                  onboarding === 'active'
                                    ? 'text-slate-700 bg-white border border-slate-300 hover:bg-slate-50'
                                    : 'text-white bg-emerald-700 hover:bg-emerald-800'
                                }`}
                              >
                                <Link2 className="w-3 h-3" />
                                {isRowGenerating
                                  ? 'Creating...'
                                  : onboarding === 'active'
                                    ? 'Create new link'
                                    : 'Send one-time link'}
                              </button>
                              <button
                                type="button"
                                title="Share options & expiry"
                                onClick={() => openActivationModal(c)}
                                className="p-1 text-slate-600 bg-white border border-slate-300 rounded hover:bg-slate-50"
                              >
                                <Share2 className="w-3 h-3" />
                              </button>
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 px-4 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5 justify-end">
                            {canManageCustomers && (
                              <button
                                type="button"
                                onClick={() => setSelectedCustomerProfileId(c.customerAccountId)}
                                className="px-2.5 py-1 text-[11px] font-semibold text-blue-700 bg-blue-50 border border-blue-200 rounded-md hover:bg-blue-100"
                              >
                                Open profile
                              </button>
                            )}
                            {canManageAccountStatus && (
                              <button
                                type="button"
                                onClick={() => openCustomerModal(c)}
                                className="px-2.5 py-1 text-[11px] font-semibold text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
                              >
                                Manage
                              </button>
                            )}
                            {isSuperAdmin && onEnterTestMode && (
                              <button
                                type="button"
                                disabled={enteringTestMode}
                                onClick={() => void handleEnterCustomerTestMode(c.customerCode)}
                                className="px-2.5 py-1 text-[11px] font-semibold text-amber-950 bg-amber-100 border border-amber-300 rounded-md hover:bg-amber-200 inline-flex items-center gap-1"
                              >
                                <FlaskConical className="w-3 h-3" />
                                Test View
                              </button>
                            )}
                            {!canManageCustomers && !isSuperAdmin && (
                              <span className="text-slate-400 text-[11px]">View only</span>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
            </div>
          </div>
        );
      })()}

      {/* ==================== SUB-TAB: NOTIFICATIONS ==================== */}
      {subTab === 'notifications' && (
        <div className="glass-panel rounded-2xl overflow-hidden">
          <div className="p-4 border-b border-slate-200 flex items-center justify-between gap-3">
            <h3 className="text-sm font-semibold text-slate-900">
              Internal Portal Alerts ({unreadNotifCount} unread)
            </h3>
            {unreadNotifCount > 0 && (
              <button
                type="button"
                onClick={() => void handleMarkAllNotifsRead()}
                className="px-3 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100"
              >
                Mark All Read
              </button>
            )}
          </div>
          {(overview?.notifications || []).length === 0 ? (
            <div className="p-10 text-center text-xs text-slate-500">No internal notifications yet.</div>
          ) : (
            <div className="divide-y divide-slate-200">
              {(overview?.notifications || []).map((n) => (
                <div
                  key={n.id}
                  className={`p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs ${
                    n.isRead ? 'bg-white/60' : 'bg-blue-50/40'
                  }`}
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      {!n.isRead && <span className="w-2 h-2 rounded-full bg-blue-600" />}
                      <span className="font-semibold text-slate-900">{n.title}</span>
                      {n.region && (
                        <span className="font-mono text-[10px] bg-slate-100 text-slate-700 px-1.5 py-0.5 rounded">
                          {n.region}
                        </span>
                      )}
                      {n.relatedRef && (
                        <span className="font-mono text-[10px] bg-blue-50 text-blue-700 border border-blue-200 px-1.5 py-0.5 rounded">
                          {n.relatedRef}
                        </span>
                      )}
                    </div>
                    <p className="text-slate-600">{n.message}</p>
                    <p className="text-[11px] text-slate-400">{formatDateTime(n.createdAt)}</p>
                  </div>
                  {!n.isRead && (
                    <button
                      type="button"
                      onClick={() => void handleMarkNotifRead(n.id)}
                      className="px-2.5 py-1 font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 self-start sm:self-center whitespace-nowrap"
                    >
                      Mark Read
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ==================== SUB-TAB: SUPER USER TEST ORDERS (ISOLATED) ==================== */}
      {subTab === 'test_orders' && isSuperAdmin && (
        <div className="glass-panel rounded-2xl overflow-hidden">
          <div className="p-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 bg-amber-50/70">
            <div className="space-y-0.5">
              <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                <FlaskConical className="w-4 h-4 text-amber-700" />
                Isolated Super User Test Orders ({testOrders.length})
              </h3>
              <p className="text-xs text-amber-950">
                These orders were created in Customer View / Test Mode. They are completely excluded from real sales orders, customer histories, KPIs, reports, warehouse, delivery, invoicing, and stock.
              </p>
            </div>
            <button
              type="button"
              disabled={testOrdersLoading}
              onClick={() => void loadTestOrders()}
              className="px-3 py-1.5 text-xs font-medium bg-white border border-amber-300 rounded-lg hover:bg-amber-100"
            >
              {testOrdersLoading ? 'Refreshing...' : 'Refresh'}
            </button>
          </div>

          {testOrdersLoading ? (
            <div className="p-6 text-center text-xs text-slate-500">Loading isolated test orders...</div>
          ) : testOrders.length === 0 ? (
            <div className="p-10 text-center text-xs text-slate-500">
              No Super User Test Orders recorded. Enter Customer View / Test Mode above to test placing an order safely.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500 font-medium">
                    <th className="py-2.5 px-4 whitespace-nowrap">Test Ref</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Tag</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Customer</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Cat</th>
                    <th className="py-2.5 px-3 whitespace-nowrap text-right">Qty</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Test Actor</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Created</th>
                    <th className="py-2.5 px-4 text-right whitespace-nowrap">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {testOrders.map((ord) => (
                    <tr key={ord.orderRef} className="bg-amber-50/20 hover:bg-amber-50/60">
                      <td className="py-2.5 px-4 font-mono font-semibold text-slate-900 whitespace-nowrap">
                        {ord.orderRef}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <span className="text-[10px] font-bold bg-amber-100 text-amber-950 border border-amber-400 px-2 py-0.5 rounded">
                          SUPER USER TEST ORDER
                        </span>
                      </td>
                      <td className="py-2.5 px-3">
                        <div className="font-medium text-slate-900">{ord.companyName || ord.customerName}</div>
                        <div className="text-[11px] font-mono text-slate-500">{ord.customerCode}</div>
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap font-semibold">{ord.series}</td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                        {ord.totalOrderedQuantity}
                      </td>
                      <td className="py-2.5 px-3 text-slate-700 whitespace-nowrap">
                        {ord.testActorEmail || ord.testActorName || 'Super User'}
                      </td>
                      <td className="py-2.5 px-3 text-slate-500 whitespace-nowrap">
                        {formatDateTime(ord.createdAt)}
                      </td>
                      <td className="py-2.5 px-4 text-right whitespace-nowrap">
                        {confirmDeleteTestRef === ord.orderRef ? (
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={deletingTestRef === ord.orderRef}
                              onClick={() => void handleDeleteAdminTestOrder(ord.orderRef)}
                              className="px-2 py-1 text-[11px] font-semibold bg-red-600 text-white rounded hover:bg-red-700"
                            >
                              {deletingTestRef === ord.orderRef ? 'Deleting...' : 'Confirm'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteTestRef(null)}
                              className="px-2 py-1 text-[11px] bg-white border border-slate-300 rounded hover:bg-slate-50"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteTestRef(ord.orderRef)}
                            className="px-2.5 py-1 text-[11px] font-medium text-red-700 bg-red-50 border border-red-200 rounded hover:bg-red-100 inline-flex items-center gap-1"
                          >
                            <Trash2 className="w-3 h-3" />
                            Delete
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* ==================== SUB-TAB: SECURITY & SETTINGS ==================== */}
      {subTab === 'security' && canViewSecurity && (
        <div className="space-y-5">
          {isSuperAdmin && (
            <div className="glass-panel rounded-2xl p-5 space-y-4">
              <div className="flex items-center gap-2">
                <Settings2 className="w-4 h-4 text-blue-700" />
                <h3 className="text-sm font-semibold text-slate-900">Portal Security Settings (Super User)</h3>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4 text-xs">
                <label className="flex items-center gap-2 p-3 rounded-lg bg-white border border-slate-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(settingsDraft.portalEnabled ?? true)}
                    onChange={(e) =>
                      setSettingsDraft((prev) => ({ ...prev, portalEnabled: e.target.checked }))
                    }
                    className="rounded border-slate-300"
                  />
                  <span className="font-medium text-slate-800">Portal Enabled</span>
                </label>

                <label className="flex items-center gap-2 p-3 rounded-lg bg-white border border-slate-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(settingsDraft.requireManualCustomerApproval ?? false)}
                    onChange={(e) =>
                      setSettingsDraft((prev) => ({
                        ...prev,
                        requireManualCustomerApproval: e.target.checked,
                      }))
                    }
                    className="rounded border-slate-300"
                  />
                  <span className="font-medium text-slate-800">Manual Account Approval</span>
                </label>

                <div className="space-y-1">
                  <label htmlFor="sec-idle" className="font-medium text-slate-600">
                    Idle Timeout (min)
                  </label>
                  <input
                    id="sec-idle"
                    type="number"
                    min={5}
                    max={240}
                    value={settingsDraft.idleTimeoutMinutes ?? 30}
                    onChange={(e) =>
                      setSettingsDraft((prev) => ({
                        ...prev,
                        idleTimeoutMinutes: Number(e.target.value) || 30,
                      }))
                    }
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white font-mono"
                  />
                </div>

                <div className="space-y-1">
                  <label htmlFor="sec-attempts" className="font-medium text-slate-600">
                    Max Login Attempts
                  </label>
                  <input
                    id="sec-attempts"
                    type="number"
                    min={3}
                    max={10}
                    value={settingsDraft.maxLoginAttempts ?? 5}
                    onChange={(e) =>
                      setSettingsDraft((prev) => ({
                        ...prev,
                        maxLoginAttempts: Number(e.target.value) || 5,
                      }))
                    }
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white font-mono"
                  />
                </div>

                <div className="space-y-1">
                  <label htmlFor="sec-otp" className="font-medium text-slate-600">
                    OTP Expiry (min)
                  </label>
                  <input
                    id="sec-otp"
                    type="number"
                    min={3}
                    max={30}
                    value={settingsDraft.otpExpiryMinutes ?? 10}
                    onChange={(e) =>
                      setSettingsDraft((prev) => ({
                        ...prev,
                        otpExpiryMinutes: Number(e.target.value) || 10,
                      }))
                    }
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white font-mono"
                  />
                </div>
              </div>

              <div className="pt-2 border-t border-slate-200 space-y-1.5 text-xs">
                <label htmlFor="sec-public-url" className="font-medium text-slate-700 flex items-center gap-1.5">
                  <Globe className="w-3.5 h-3.5 text-emerald-700" />
                  Published Customer Portal URL (Recommended for WhatsApp / Mobile Links)
                </label>
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    id="sec-public-url"
                    type="url"
                    value={settingsDraft.publicPortalUrl ?? ''}
                    onChange={(e) =>
                      setSettingsDraft((prev) => ({ ...prev, publicPortalUrl: e.target.value }))
                    }
                    placeholder="https://your-published-app-url.run.app"
                    className="flex-1 px-3 py-2 border border-slate-300 rounded-lg bg-white font-mono"
                  />
                </div>
                <p className="text-[11px] text-slate-500">
                  All generated and active customer onboarding links will automatically use this live URL instead of AI Studio preview hosts (<code>ais-dev-</code> / <code>ais-pre-</code>).
                </p>
              </div>

              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={savingSettings}
                  onClick={() => void handleSaveSettings()}
                  className="px-4 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg disabled:opacity-50"
                >
                  {savingSettings ? 'Saving Settings...' : 'Save Security Settings'}
                </button>
              </div>
            </div>
          )}

          {!isSuperAdmin && canManageCustomers && (
            <div className="glass-panel rounded-2xl p-5 space-y-3 text-xs">
              <div className="flex items-center gap-2">
                <Globe className="w-4 h-4 text-emerald-700" />
                <h3 className="text-sm font-semibold text-slate-900">Published Customer Portal URL</h3>
              </div>
              <p className="text-slate-600">
                Save your live published app URL so customer one-time links open directly in WhatsApp and iOS Safari without preview cookie blocks.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="url"
                  value={publicUrlDraft}
                  onChange={(e) => setPublicUrlDraft(e.target.value)}
                  placeholder="https://your-published-app-url.run.app"
                  aria-label="Published Customer Portal URL"
                  className="flex-1 min-w-[240px] px-3 py-2 border border-slate-300 rounded-lg bg-white font-mono"
                />
                <button
                  type="button"
                  disabled={savingPublicUrl}
                  onClick={() => void handleSavePublicPortalUrl()}
                  className="px-4 py-2 font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg disabled:opacity-50"
                >
                  {savingPublicUrl ? 'Saving...' : 'Save Portal URL'}
                </button>
              </div>
            </div>
          )}

          <div className="glass-panel rounded-2xl overflow-hidden">
            <div className="p-4 border-b border-slate-200 flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-emerald-700" />
              <h3 className="text-sm font-semibold text-slate-900">
                Security & Authentication Activity Logs
              </h3>
            </div>
            {(overview?.securityLogs || []).length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500">No security logs recorded yet.</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500 font-medium">
                      <th className="py-2.5 px-3 whitespace-nowrap">Timestamp</th>
                      <th className="py-2.5 px-3 whitespace-nowrap">Event</th>
                      <th className="py-2.5 px-3 whitespace-nowrap">Actor</th>
                      <th className="py-2.5 px-3 whitespace-nowrap">IP</th>
                      <th className="py-2.5 px-3">Summary</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {(overview?.securityLogs || []).slice(0, 120).map((log) => (
                      <tr key={log.id} className="hover:bg-slate-50/70">
                        <td className="py-2 px-3 font-mono text-slate-500 whitespace-nowrap">
                          {formatDateTime(log.timestamp)}
                        </td>
                        <td className="py-2 px-3 whitespace-nowrap">
                          <span
                            className={`font-mono text-[11px] px-1.5 py-0.5 rounded ${
                              log.eventType.includes('blocked') || log.eventType.includes('locked') || log.eventType.includes('failed')
                                ? 'bg-red-50 text-red-700'
                                : log.eventType === 'super_user_password_viewed'
                                  ? 'bg-purple-50 text-purple-800 border border-purple-200'
                                  : log.eventType.startsWith('super_user_test_')
                                    ? 'bg-amber-100 text-amber-900'
                                    : log.eventType.includes('activat') || log.eventType.includes('auth_method')
                                      ? 'bg-emerald-50 text-emerald-800'
                                      : 'bg-slate-100 text-slate-800'
                            }`}
                          >
                            {log.eventType}
                          </span>
                        </td>
                        <td className="py-2 px-3 text-slate-700 whitespace-nowrap">{log.actorLabel}</td>
                        <td className="py-2 px-3 font-mono text-slate-500 whitespace-nowrap">{log.ip}</td>
                        <td className="py-2 px-3 text-slate-700">{log.summary}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ==================== SUB-TAB: OUTSTANDING REPORT MANAGEMENT ==================== */}
      {subTab === 'outstanding' && canViewOutstanding && (
        <OutstandingAdminPanel staffUser={staffUser} />
      )}

      {/* ==================== ORDER REVIEW MODAL ==================== */}
      {selectedOrder && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5"
          onClick={() => setSelectedOrder(null)}
        >
          <div
            className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-3xl max-h-[90vh] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-4 sm:p-5 border-b border-slate-200 flex items-start justify-between gap-3 bg-slate-50/70">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="font-mono text-base font-bold text-slate-900">
                    {selectedOrder.orderRef}
                  </h3>
                  <span className="px-2 py-0.5 rounded text-[11px] font-semibold bg-slate-200 text-slate-800">
                    {selectedOrder.series}
                  </span>
                  <span className="text-xs text-slate-600">
                    {selectedOrder.companyName} ({selectedOrder.customerCode})
                  </span>
                </div>
                <p className="text-xs text-slate-500">
                  Region: <strong>{selectedOrder.region || '—'}</strong> · Sales Exec:{' '}
                  <strong>{selectedOrder.assignedSalesExecName || '—'}</strong>
                </p>
              </div>
              <button
                type="button"
                aria-label="Close review modal"
                onClick={() => setSelectedOrder(null)}
                className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg hover:bg-slate-200/70"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4 text-xs">
              <div className="overflow-x-auto border border-slate-200 rounded-xl">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                      <th className="py-2 px-3">Ultra Code</th>
                      <th className="py-2 px-3">Item Name</th>
                      <th className="py-2 px-3 text-right">Ordered Qty</th>
                      <th className="py-2 px-3 text-right">Approved Qty</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {selectedOrder.lines.map((line) => (
                      <tr key={line.lineNumber}>
                        <td className="py-2 px-3 font-mono font-semibold text-blue-800">
                          {line.itemCode}
                        </td>
                        <td className="py-2 px-3 text-slate-800">{line.itemName}</td>
                        <td className="py-2 px-3 text-right font-mono tabular-nums">
                          {line.orderedQuantity}
                        </td>
                        <td className="py-2 px-3 text-right">
                          <input
                            type="number"
                            min={0}
                            step="any"
                            aria-label={`Approved quantity for ${line.itemCode}`}
                            value={approvedQtyMap[line.lineNumber] ?? line.orderedQuantity}
                            onChange={(e) =>
                              setApprovedQtyMap((prev) => ({
                                ...prev,
                                [line.lineNumber]: Number(e.target.value),
                              }))
                            }
                            className="w-24 px-2 py-1 text-right font-mono border border-slate-300 rounded-md"
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {selectedOrder.remarks && (
                <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                  <span className="font-semibold text-slate-700">Customer Remarks: </span>
                  <span className="text-slate-600">{selectedOrder.remarks}</span>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label htmlFor="review-stage" className="font-medium text-slate-700">
                    Update Order Status (13 Stages)
                  </label>
                  <select
                    id="review-stage"
                    value={nextStatus}
                    onChange={(e) => setNextStatus(e.target.value as CustomerOrderStatus)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                  >
                    {CUSTOMER_ORDER_STAGES.map((st) => (
                      <option key={st.key} value={st.key}>
                        {st.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1">
                  <label htmlFor="review-so" className="font-medium text-slate-700">
                    Linked Official Sales Order # (Optional)
                  </label>
                  <input
                    id="review-so"
                    type="text"
                    value={linkedSoNumber}
                    onChange={(e) => setLinkedSoNumber(e.target.value)}
                    placeholder="e.g. PR-2026-0042"
                    className="w-full px-3 py-2 font-mono border border-slate-300 rounded-lg bg-white"
                  />
                </div>
              </div>

              <div className="space-y-1">
                <label htmlFor="review-remarks" className="font-medium text-slate-700">
                  Status Remarks (Visible to Customer)
                </label>
                <textarea
                  id="review-remarks"
                  rows={2}
                  value={statusRemarks}
                  onChange={(e) => setStatusRemarks(e.target.value)}
                  placeholder="Share verification notes, payment instructions, or dispatch updates..."
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                />
              </div>
            </div>

            <div className="p-4 border-t border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => {
                  const s = selectedOrder.series;
                  setSelectedOrder(null);
                  onOpenSalesOrder(s);
                }}
                className="px-3.5 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 inline-flex items-center gap-1.5"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                Open {selectedOrder.series} Sales Order Creator
              </button>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setSelectedOrder(null)}
                  className="px-3.5 py-2 text-xs font-medium text-slate-600 hover:text-slate-900"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={savingOrder}
                  onClick={() => void handleSaveOrderUpdate()}
                  className="px-4 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg disabled:opacity-50"
                >
                  {savingOrder ? 'Updating...' : 'Save Status Update'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ==================== MANAGE CUSTOMER LOGIN MODAL ==================== */}
      {editingCustomer && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5 overflow-y-auto"
          onClick={() => setEditingCustomer(null)}
        >
          <div
            className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-4 border-b border-slate-200 flex items-center justify-between bg-slate-50/70 shrink-0">
              <div>
                <h3 className="text-sm font-bold text-slate-900">
                  Manage Customer Login · {editingCustomer.customerCode}
                </h3>
                <p className="text-xs text-slate-500">
                  Staff-controlled registration &amp; authorized OTP login details
                </p>
              </div>
              <button
                type="button"
                aria-label="Close customer modal"
                onClick={() => setEditingCustomer(null)}
                className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 sm:p-5 overflow-y-auto space-y-4 text-xs flex-1">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div className="space-y-1">
                  <label htmlFor="cust-name" className="font-medium text-slate-700">
                    Customer Name
                  </label>
                  <input
                    id="cust-name"
                    type="text"
                    value={custNameDraft}
                    onChange={(e) => setCustNameDraft(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                  />
                </div>

                <div className="space-y-1">
                  <label htmlFor="cust-biz-name" className="font-medium text-slate-700">
                    Business / Company Name
                  </label>
                  <input
                    id="cust-biz-name"
                    type="text"
                    value={custBizNameDraft}
                    onChange={(e) => setCustBizNameDraft(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                  />
                </div>

                <div className="space-y-1">
                  <label htmlFor="cust-email" className="font-medium text-slate-700">
                    Authorized Email Address
                  </label>
                  <input
                    id="cust-email"
                    type="email"
                    value={custEmailDraft}
                    onChange={(e) => setCustEmailDraft(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                  />
                </div>

                <div className="space-y-1">
                  <label htmlFor="cust-phone" className="font-medium text-slate-700">
                    Contact Number
                  </label>
                  <input
                    id="cust-phone"
                    type="tel"
                    value={custPhoneDraft}
                    onChange={(e) => setCustPhoneDraft(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                  />
                </div>

                <div className="sm:col-span-2 space-y-1">
                  <label htmlFor="cust-address" className="font-medium text-slate-700">
                    Full Business Address
                  </label>
                  <input
                    id="cust-address"
                    type="text"
                    value={custAddressDraft}
                    onChange={(e) => setCustAddressDraft(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                  />
                </div>

                <div className="space-y-1">
                  <label htmlFor="cust-tin" className="font-medium text-slate-700">
                    Taxation Number (TIN) (Optional)
                  </label>
                  <input
                    id="cust-tin"
                    type="text"
                    value={custTaxIdDraft}
                    onChange={(e) => setCustTaxIdDraft(e.target.value)}
                    className="w-full px-3 py-2 font-mono border border-slate-300 rounded-lg bg-white"
                  />
                </div>

                <div className="space-y-1">
                  <label htmlFor="cust-region" className="font-medium text-slate-700">
                    Assigned Region
                  </label>
                  <select
                    id="cust-region"
                    value={custRegionDraft}
                    onChange={(e) => setCustRegionDraft(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                  >
                    <option value="">Unassigned</option>
                    {custRegionDraft &&
                      !(REGION_CODES as readonly string[]).includes(custRegionDraft) && (
                        <option value={custRegionDraft}>{custRegionDraft}</option>
                      )}
                    {REGION_CODES.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1">
                  <label htmlFor="cust-se-name" className="font-medium text-slate-700">
                    Assigned Sales Executive
                  </label>
                  <input
                    id="cust-se-name"
                    type="text"
                    value={custSeNameDraft}
                    onChange={(e) => setCustSeNameDraft(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                  />
                </div>

                <div className="space-y-1">
                  <label htmlFor="cust-se-email" className="font-medium text-slate-700">
                    Sales Executive Email
                  </label>
                  <input
                    id="cust-se-email"
                    type="email"
                    value={custSeEmailDraft}
                    onChange={(e) => setCustSeEmailDraft(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                  />
                </div>

                <div className="sm:col-span-2 space-y-1">
                  <label htmlFor="cust-asm-name" className="font-medium text-slate-700">
                    Assigned Area Sales Manager (ASM)
                  </label>
                  <input
                    id="cust-asm-name"
                    type="text"
                    value={custAsmNameDraft}
                    onChange={(e) => setCustAsmNameDraft(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                  />
                </div>
              </div>

              <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="font-semibold text-slate-900">Customer Login Status</p>
                    <p className="text-[11px] text-slate-500">
                      Changing the authorized email or setting Inactive revokes active customer sessions.
                    </p>
                  </div>
                  <select
                    id="cust-login-status"
                    aria-label="Customer Login Status"
                    value={custLoginStatusDraft}
                    onChange={(e) =>
                      setCustLoginStatusDraft(e.target.value === 'active' ? 'active' : 'inactive')
                    }
                    className="px-3 py-1.5 font-semibold border border-slate-300 rounded-lg bg-white"
                  >
                    <option value="active">Active (OTP Login Enabled)</option>
                    <option value="inactive">Inactive (Login Blocked)</option>
                  </select>
                </div>

                <div className="flex flex-wrap gap-4">
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={custEmailAuthDraft}
                      onChange={(e) => setCustEmailAuthDraft(e.target.checked)}
                      className="rounded border-slate-300 text-emerald-700"
                    />
                    <span className="font-medium text-slate-700">Email Verified / Authorized</span>
                  </label>
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={custPhoneAuthDraft}
                      onChange={(e) => setCustPhoneAuthDraft(e.target.checked)}
                      className="rounded border-slate-300 text-emerald-700"
                    />
                    <span className="font-medium text-slate-700">Contact Number Verified / Authorized</span>
                  </label>
                </div>
              </div>
            </div>

            <div className="p-4 border-t border-slate-200 flex justify-end gap-2 bg-slate-50/70 shrink-0">
              <button
                type="button"
                onClick={() => setEditingCustomer(null)}
                className="px-3 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={savingCustomer}
                onClick={() => void handleSaveCustomerUpdate()}
                className="px-4 py-1.5 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg disabled:opacity-50"
              >
                {savingCustomer ? 'Saving...' : 'Save Changes'}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* ==================== ONE-TIME ONBOARDING LINK SHARE MODAL ==================== */}
      {activationTarget && (() => {
        const cleanDigits = (activationTarget.phone || '').replace(/\D/g, '');
        const shareText = generatedActivation
          ? `Hello ${activationTarget.customerName || activationTarget.companyName},\n\nSet up your Ultra Aluminium Customer Portal account (${activationTarget.customerCode}).\n\nOne-Time Link:\n${generatedActivation.activationUrl}${generatedActivation.tempPassword ? `\n\nTemporary Password: ${generatedActivation.tempPassword}` : ''}\n\nOpen the link, enter the Temporary Password to view and confirm your verification details, complete two-step verification, and set your own password.${generatedActivation.expiresAt ? `\n\nValid until: ${formatDateTime(generatedActivation.expiresAt)} (one-time use only).` : ''}`
          : '';
        const whatsappHref = cleanDigits
          ? `https://wa.me/${cleanDigits}?text=${encodeURIComponent(shareText)}`
          : `https://wa.me/?text=${encodeURIComponent(shareText)}`;
        const smsHref = activationTarget.phone
          ? `sms:${activationTarget.phone}?body=${encodeURIComponent(shareText)}`
          : `sms:?body=${encodeURIComponent(shareText)}`;
        const mailtoHref = `mailto:${encodeURIComponent(activationTarget.email || '')}?subject=${encodeURIComponent(
          `Set Up Your Ultra Aluminium Customer Portal (${activationTarget.customerCode})`
        )}&body=${encodeURIComponent(shareText)}`;

        return (
          <div
            className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5 overflow-y-auto"
            onClick={() => setActivationTarget(null)}
          >
            <div
              className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-lg max-h-[90vh] flex flex-col overflow-hidden"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="p-4 border-b border-slate-200 flex items-start justify-between gap-3 bg-emerald-50/70 shrink-0">
                <div>
                  <h3 className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
                    <KeyRound className="w-4 h-4 text-emerald-700" />
                    One-Time Onboarding Link
                  </h3>
                  <p className="text-xs text-slate-600 mt-0.5">
                    {activationTarget.companyName || activationTarget.customerName} ({activationTarget.customerCode})
                  </p>
                </div>
                <button
                  type="button"
                  aria-label="Close activation modal"
                  onClick={() => setActivationTarget(null)}
                  className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="p-4 sm:p-5 space-y-4 text-xs overflow-y-auto">
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-950 leading-relaxed">
                  Opening this link asks the customer for their <strong>Temporary password</strong> first. Only after entering it can they view or update their <strong>verification source details</strong>, complete <strong>Two-step verification</strong>, and set their password.
                </div>

                <div className="flex flex-wrap items-end gap-3">
                  <div className="space-y-1 flex-1 min-w-[160px]">
                    <label htmlFor="act-expiry" className="font-medium text-slate-700">
                      Link Validity Period
                    </label>
                    <select
                      id="act-expiry"
                      value={activationExpiryHours}
                      onChange={(e) => setActivationExpiryHours(Number(e.target.value))}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                    >
                      <option value={1}>1 hour</option>
                      <option value={6}>6 hours</option>
                      <option value={12}>12 hours</option>
                      <option value={24}>24 hours (Recommended)</option>
                      <option value={48}>48 hours</option>
                      <option value={72}>72 hours</option>
                    </select>
                  </div>

                  <button
                    type="button"
                    disabled={generatingActivation}
                    onClick={() => void handleGenerateActivationLink()}
                    className="px-4 py-2 font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg disabled:opacity-50 whitespace-nowrap"
                  >
                    {generatingActivation
                      ? 'Creating...'
                      : generatedActivation
                        ? 'Create New Link'
                        : 'Send One-Time Link'}
                  </button>
                </div>

                {generatedActivation && (
                  <div className="space-y-3.5 pt-2 border-t border-slate-200">
                    <div className="p-3 rounded-xl bg-emerald-50/70 border border-emerald-200 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-emerald-950">Temporary Password (Required First)</span>
                        <div className="flex items-center gap-2">
                          {generatedActivation.tempPassword && (
                            <>
                              <button
                                type="button"
                                onClick={() => setShowShareTempPwd((v) => !v)}
                                className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-700 hover:text-slate-900"
                              >
                                {showShareTempPwd ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                                {showShareTempPwd ? 'Hide' : 'Show'}
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleCopyText(generatedActivation.tempPassword || '', 'tempPwd')}
                                className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 hover:text-emerald-900"
                              >
                                {copiedField === 'tempPwd' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                                {copiedField === 'tempPwd' ? 'Copied' : 'Copy Temp Password'}
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                      {loadingShareTempPwd ? (
                        <p className="text-[11px] text-slate-600">Loading temporary password...</p>
                      ) : generatedActivation.tempPassword ? (
                        <input
                          type={showShareTempPwd ? 'text' : 'password'}
                          readOnly
                          value={generatedActivation.tempPassword}
                          aria-label="Temporary password for customer onboarding"
                          className="w-full px-2.5 py-2 font-mono text-sm font-bold tracking-wide bg-white border border-emerald-300 rounded-lg text-slate-900"
                        />
                      ) : (
                        <p className="text-[11px] text-amber-800">
                          Click <strong>Create New Link</strong> above to issue a fresh Temporary Password with this link.
                        </p>
                      )}
                      <p className="text-[11px] text-emerald-900/80">
                        Share this Temporary Password with the customer — it unlocks their verification source details when they open the link.
                      </p>
                    </div>

                    <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-700">Unique Activation Link</span>
                        <button
                          type="button"
                          onClick={() => void handleCopyText(generatedActivation.activationUrl, 'link')}
                          className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 hover:text-emerald-900"
                        >
                          {copiedField === 'link' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                          {copiedField === 'link' ? 'Copied' : 'Copy Link'}
                        </button>
                      </div>
                      <input
                        type="text"
                        readOnly
                        value={generatedActivation.activationUrl}
                        aria-label="Generated activation URL"
                        className="w-full px-2.5 py-2 font-mono text-[11px] bg-white border border-slate-300 rounded-lg text-slate-800"
                      />
                      <p className="text-[11px] text-slate-500">
                        Expires: <strong>{formatDateTime(generatedActivation.expiresAt)}</strong> · One-time use only.
                      </p>
                      {isPreviewProxyUrl(generatedActivation.activationUrl) && (
                        <div className="p-3 rounded-lg bg-amber-50 border border-amber-300 text-amber-950 space-y-2 text-[11px]">
                          <div className="flex items-start gap-2">
                            <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                            <div className="leading-relaxed">
                              <strong>Do not share a preview link on WhatsApp:</strong> Links starting
                              with <code>ais-dev-</code> or <code>ais-pre-</code> show a browser
                              cookie or access error on iOS Safari / WhatsApp. Publish the app and
                              paste its live Published URL below first.
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <input
                              type="url"
                              value={publicUrlDraft}
                              onChange={(e) => setPublicUrlDraft(e.target.value)}
                              placeholder="https://your-published-app-url.run.app"
                              aria-label="Published Customer Portal URL"
                              className="flex-1 min-w-[200px] px-2.5 py-1.5 text-[11px] font-mono bg-white border border-amber-300 rounded-md text-slate-800"
                            />
                            <button
                              type="button"
                              disabled={savingPublicUrl}
                              onClick={() => void handleSavePublicPortalUrl()}
                              className="px-3 py-1.5 text-[11px] font-semibold text-white bg-amber-800 hover:bg-amber-900 rounded-md disabled:opacity-50 whitespace-nowrap"
                            >
                              {savingPublicUrl ? 'Saving...' : 'Save Portal URL'}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>

                    <div className="space-y-2">
                      <p className="font-semibold text-slate-700">Share with Customer</p>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                        <a
                          href={whatsappHref}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-semibold inline-flex items-center justify-center gap-1.5 text-[11px]"
                        >
                          <MessageCircle className="w-3.5 h-3.5" />
                          WhatsApp
                        </a>
                        <a
                          href={smsHref}
                          className="px-3 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-semibold inline-flex items-center justify-center gap-1.5 text-[11px]"
                        >
                          <Smartphone className="w-3.5 h-3.5" />
                          SMS
                        </a>
                        <a
                          href={mailtoHref}
                          className="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-900 text-white font-semibold inline-flex items-center justify-center gap-1.5 text-[11px]"
                        >
                          <Mail className="w-3.5 h-3.5" />
                          Email
                        </a>
                        <button
                          type="button"
                          onClick={() => void handleCopyText(shareText, 'message')}
                          className="px-3 py-2 rounded-lg bg-white border border-slate-300 hover:bg-slate-50 text-slate-800 font-semibold inline-flex items-center justify-center gap-1.5 text-[11px]"
                        >
                          {copiedField === 'message' ? <Check className="w-3.5 h-3.5 text-emerald-700" /> : <Copy className="w-3.5 h-3.5" />}
                          {copiedField === 'message' ? 'Copied' : 'Copy Msg'}
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              <div className="p-3.5 border-t border-slate-200 bg-slate-50/70 flex justify-end">
                <button
                  type="button"
                  onClick={() => setActivationTarget(null)}
                  className="px-4 py-1.5 text-xs font-semibold text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-100"
                >
                  Done
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
};
