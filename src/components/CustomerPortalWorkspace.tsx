import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  ClipboardList,
  Clock,
  CreditCard,
  FlaskConical,
  LayoutDashboard,
  LogOut,
  Mail,
  MapPin,
  Package,
  Phone,
  Plus,
  Search,
  Send,
  ShieldCheck,
  ShoppingCart,
  Smartphone,
  Trash2,
  UserCheck,
  X,
} from 'lucide-react';
import { CustomerOutstandingPanel } from './CustomerOutstandingPanel';
import { LogoMark } from './LogoMark';
import { SearchableCombobox, type ComboboxOption } from './SearchableCombobox';
import {
  computeLineItem,
  getCompetitorCodesForItem,
  isLineBlank,
  isLineCompleted,
  resolveItemCodeForOrder,
  todayIsoDate,
} from '../lib/validation';
import {
  portalConfirmAuthMethod,
  portalDeleteTestOrderFromPortal,
  portalFetchMe,
  portalFetchNotifications,
  portalFetchOrders,
  portalLogoutCustomer,
  portalMarkAllNotificationsRead,
  portalMarkNotificationRead,
  portalRequestVerificationChange,
  portalSearchItems,
  portalSendAuthMethodOtp,
  portalSubmitOrder,
  type CustomerKpis,
  type PortalConversionAlias,
  type PortalItemSummary,
  type PortalTestActor,
  type TestModeCustomerOption,
} from '../lib/portalApi';
import {
  COMPANY_NAME,
  CUSTOMER_ORDER_STAGES,
  FIELD_LIMITS,
  type CustomerOrderStatus,
  type CustomerPortalAccount,
  type CustomerPortalOrder,
  type ItemCodeConversionRecord,
  type ItemMasterRecord,
  type OrderLineItem,
  type OrderSeries,
  type PortalNotification,
  type WeightUnit,
} from '../types';

export interface CustomerSessionState {
  sessionToken: string;
  sessionType?: 'customer' | 'super_user_test';
  testActor?: PortalTestActor;
  expiresAt: number;
  idleTimeoutMinutes: number;
  customer: CustomerPortalAccount;
  kpis: CustomerKpis;
}

interface CustomerPortalWorkspaceProps {
  session: CustomerSessionState;
  onSessionUpdate: (next: CustomerSessionState | null) => void;
  testModeCustomers?: TestModeCustomerOption[];
  onSwitchTestCustomer?: (customerCode: string) => void | Promise<void>;
  onExitTestMode?: () => void | Promise<void>;
  switchingTestCustomer?: boolean;
}

type PortalTab = 'dashboard' | 'place_order' | 'orders' | 'outstanding' | 'notifications' | 'account';

const DEFAULT_VISIBLE_ROWS = 5;
const LINES_PER_PAGE = 25;

function createEmptyOrderLine(lineNumber: number): OrderLineItem {
  return {
    lineNumber,
    itemCode: '',
    itemName: '',
    quantity: 0,
    masterWeight: 0,
    totalWeight: 0,
  };
}

function createDefaultOrderLines(count = DEFAULT_VISIBLE_ROWS): OrderLineItem[] {
  return Array.from({ length: count }, (_, idx) => createEmptyOrderLine(idx + 1));
}

function normalizeWeightUnit(raw?: string): WeightUnit {
  if (raw === 'kg/bar' || raw === 'kg/m' || raw === 'kg/unit') return raw;
  return 'kg/unit';
}

function toItemMasterRecord(it: PortalItemSummary): ItemMasterRecord {
  return {
    id: it.itemCode,
    itemCode: it.itemCode,
    itemName: it.itemName || it.description || it.itemCode,
    description: it.description || it.itemName || '',
    category: 'Aluminium Extrusions',
    itemSeries: it.itemSeries,
    alumexCode: it.alumexCode || '',
    swisstekCode: it.swisstekCode || '',
    unitWeight: Number(it.unitWeight) || 0,
    weightUnit: normalizeWeightUnit(it.weightUnit),
    isActive: it.isActive,
    createdBy: 'portal_sync',
    createdByEmail: 'system',
    createdAt: null,
    updatedAt: null,
  };
}

function toConversionRecord(cv: PortalConversionAlias, idx: number): ItemCodeConversionRecord {
  return {
    id: `${cv.otherItemCode}-${idx}`,
    otherItemCode: cv.otherItemCode,
    otherItemDescription: '',
    ultraItemCode: cv.ultraItemCode,
    ultraItemName: '',
    itemSeries: cv.itemSeries,
    isActive: true,
    createdBy: 'portal_sync',
    createdByEmail: 'system',
    createdAt: null,
    updatedAt: null,
  };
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

function getStageMeta(status: CustomerOrderStatus) {
  return (
    CUSTOMER_ORDER_STAGES.find((s) => s.key === status) || {
      key: status,
      label: status,
      description: '',
      group: 'pending' as const,
    }
  );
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

const PROGRESS_FLOW: CustomerOrderStatus[] = [
  'submitted',
  'pending_review',
  'under_review',
  'approved',
  'pending_payment',
  'payment_confirmed',
  'processing',
  'production_warehouse',
  'ready_for_delivery',
  'dispatched',
  'completed',
];

export const CustomerPortalWorkspace: React.FC<CustomerPortalWorkspaceProps> = ({
  session,
  onSessionUpdate,
  testModeCustomers = [],
  onSwitchTestCustomer,
  onExitTestMode,
  switchingTestCustomer = false,
}) => {
  const isTestMode = session.sessionType === 'super_user_test';
  const [activeTab, setActiveTab] = useState<PortalTab>('dashboard');
  const [customer, setCustomer] = useState<CustomerPortalAccount>(session.customer);
  const [kpis, setKpis] = useState<CustomerKpis>(session.kpis);
  const [orders, setOrders] = useState<CustomerPortalOrder[]>([]);
  const [ordersLoading, setOrdersLoading] = useState(true);
  const [notifications, setNotifications] = useState<PortalNotification[]>([]);
  const [notifFilter, setNotifFilter] = useState<'all' | 'unread'>('all');
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [globalSuccess, setGlobalSuccess] = useState<string | null>(null);

  // Order list filters & detail view
  const [orderSearch, setOrderSearch] = useState('');
  const [orderSeriesFilter, setOrderSeriesFilter] = useState<'all' | OrderSeries>('all');
  const [orderStatusFilter, setOrderStatusFilter] = useState<'all' | CustomerOrderStatus>('all');
  const [selectedOrder, setSelectedOrder] = useState<CustomerPortalOrder | null>(null);
  const [confirmDeleteRef, setConfirmDeleteRef] = useState<string | null>(null);
  const [deletingOrderRef, setDeletingOrderRef] = useState<string | null>(null);

  // Place Order state (full staff SalesOrderModal parity)
  const [orderSeries, setOrderSeries] = useState<OrderSeries>('PR');
  const [orderDate, setOrderDate] = useState<string>(() => todayIsoDate());
  const [deliveryDate, setDeliveryDate] = useState<string>('');
  const [catalogItems, setCatalogItems] = useState<PortalItemSummary[]>([]);
  const [catalogConversions, setCatalogConversions] = useState<PortalConversionAlias[]>([]);
  const [loadingCatalog, setLoadingCatalog] = useState(false);
  const [orderLines, setOrderLines] = useState<OrderLineItem[]>(() => createDefaultOrderLines());
  const [orderPage, setOrderPage] = useState(1);
  const [lineFeedback, setLineFeedback] = useState<
    Record<number, { type: 'converted' | 'error'; message: string }>
  >({});
  const quantityRefs = useRef<Record<number, HTMLInputElement | null>>({});
  const [orderRemarks, setOrderRemarks] = useState('');
  const [reviewStep, setReviewStep] = useState(false);
  const [submittingOrder, setSubmittingOrder] = useState(false);
  const [lastSubmittedRef, setLastSubmittedRef] = useState<string | null>(null);

  // Auth Method Preference Switch (OTP verified)
  const [pendingAuthMethod, setPendingAuthMethod] = useState<'email_otp' | 'sms_otp' | null>(null);
  const [authMethodChallenge, setAuthMethodChallenge] = useState<string | null>(null);
  const [authMethodPreviewOtp, setAuthMethodPreviewOtp] = useState<string | null>(null);
  const [authMethodDeliveryMode, setAuthMethodDeliveryMode] = useState<string | null>(null);
  const [authMethodSimulated, setAuthMethodSimulated] = useState(false);
  const [authMethodOtpCode, setAuthMethodOtpCode] = useState('');
  const [authMethodBusy, setAuthMethodBusy] = useState(false);
  const [authMethodError, setAuthMethodError] = useState<string | null>(null);
  const [authMethodSuccess, setAuthMethodSuccess] = useState<string | null>(null);
  const [requestChangeBusy, setRequestChangeBusy] = useState(false);
  const [requestChangeError, setRequestChangeError] = useState<string | null>(null);

  // Idle timeout handling (only triggers state updates during the final 120s warning window)
  const lastActivityRef = useRef<number>(Date.now());
  const idleWarningActiveRef = useRef(false);
  const [idleSecondsRemaining, setIdleSecondsRemaining] = useState<number | null>(null);
  const sessionToken = session.sessionToken;

  // Keep latest parent callbacks in refs so inline parent handlers never re-trigger fetches or blink UI
  const onSessionUpdateRef = useRef(onSessionUpdate);
  onSessionUpdateRef.current = onSessionUpdate;
  const onExitTestModeRef = useRef(onExitTestMode);
  onExitTestModeRef.current = onExitTestMode;
  const lastSessionTokenRef = useRef<string | null>(null);
  const catalogCacheRef = useRef<
    Record<string, { items: PortalItemSummary[]; conversions: PortalConversionAlias[] }>
  >({});
  const loadedCatalogKeyRef = useRef<string | null>(null);

  useEffect(() => {
    setCustomer(session.customer);
    setKpis(session.kpis);
  }, [session.customer, session.kpis]);

  // Reset cart/view ONLY when switching session / test customer (sessionToken changes)
  useEffect(() => {
    if (lastSessionTokenRef.current === session.sessionToken) return;
    lastSessionTokenRef.current = session.sessionToken;
    catalogCacheRef.current = {};
    loadedCatalogKeyRef.current = null;
    setCatalogItems([]);
    setCatalogConversions([]);
    setOrderLines(createDefaultOrderLines());
    setOrderPage(1);
    setLineFeedback({});
    setOrderDate(todayIsoDate());
    setDeliveryDate('');
    setOrderRemarks('');
    setReviewStep(false);
    setSelectedOrder(null);
    setConfirmDeleteRef(null);
    setPendingAuthMethod(null);
    setAuthMethodChallenge(null);
    setAuthMethodPreviewOtp(null);
    setAuthMethodOtpCode('');
    setAuthMethodError(null);
    setAuthMethodSuccess(null);
    setLastSubmittedRef(null);
  }, [session.sessionToken]);

  const handleSignOut = useCallback(
    async (reason?: string) => {
      if (isTestMode && onExitTestModeRef.current) {
        await onExitTestModeRef.current();
        return;
      }
      await portalLogoutCustomer(sessionToken);
      if (reason && typeof window !== 'undefined') {
        window.location.hash = '#customer';
      }
      onSessionUpdateRef.current(null);
    },
    [isTestMode, sessionToken]
  );

  const handleApiError = useCallback(
    (err: unknown, fallback: string) => {
      const msg = err instanceof Error ? err.message : fallback;
      if (/session expired|invalid session|idle|revoked|unauthorized|sign in/i.test(msg)) {
        void handleSignOut('expired');
        return;
      }
      setGlobalError(msg);
    },
    [handleSignOut]
  );

  const refreshAllData = useCallback(async () => {
    setOrdersLoading(true);
    try {
      const [meData, ordersData, notifData] = await Promise.all([
        portalFetchMe(sessionToken),
        portalFetchOrders(sessionToken),
        portalFetchNotifications(sessionToken),
      ]);
      setCustomer(meData.customer);
      setKpis(ordersData.kpis || meData.kpis);
      setOrders(ordersData.orders || []);
      setNotifications(notifData || []);
    } catch (err) {
      handleApiError(err, 'Failed to refresh Customer Portal data.');
    } finally {
      setOrdersLoading(false);
    }
  }, [sessionToken, handleApiError]);

  useEffect(() => {
    void refreshAllData();
  }, [refreshAllData]);

  // Client-side idle activity tracker aligned with server-side idle timeout
  useEffect(() => {
    const resetActivity = () => {
      lastActivityRef.current = Date.now();
      if (idleWarningActiveRef.current) {
        idleWarningActiveRef.current = false;
        setIdleSecondsRemaining(null);
      }
    };
    const events: Array<keyof WindowEventMap> = ['mousemove', 'keydown', 'click', 'touchstart', 'scroll'];
    events.forEach((ev) => window.addEventListener(ev, resetActivity, { passive: true }));

    const timeoutMs = Math.max(5, session.idleTimeoutMinutes || 30) * 60 * 1000;
    const interval = window.setInterval(() => {
      const elapsed = Date.now() - lastActivityRef.current;
      const remainSec = Math.max(0, Math.ceil((timeoutMs - elapsed) / 1000));
      if (remainSec <= 120) {
        idleWarningActiveRef.current = true;
        setIdleSecondsRemaining(remainSec);
      } else if (idleWarningActiveRef.current) {
        idleWarningActiveRef.current = false;
        setIdleSecondsRemaining(null);
      }
      if (elapsed >= timeoutMs) {
        void handleSignOut('idle');
      }
    }, 1000);

    return () => {
      events.forEach((ev) => window.removeEventListener(ev, resetActivity));
      window.clearInterval(interval);
    };
  }, [session.idleTimeoutMinutes, handleSignOut]);

  // Load full active item catalog + conversion aliases for the selected series without blinking already-loaded tables
  useEffect(() => {
    if (activeTab !== 'place_order') return;
    const cacheKey = `${sessionToken}:${orderSeries}`;
    const cached = catalogCacheRef.current[cacheKey];
    if (cached && loadedCatalogKeyRef.current !== cacheKey) {
      loadedCatalogKeyRef.current = cacheKey;
      setCatalogItems(cached.items);
      setCatalogConversions(cached.conversions);
    }

    const needsInitialSpinner = loadedCatalogKeyRef.current !== cacheKey && !cached;
    let cancelled = false;
    if (needsInitialSpinner) {
      setLoadingCatalog(true);
    }

    void (async () => {
      try {
        const res = await portalSearchItems(sessionToken, orderSeries, '', true);
        if (cancelled) return;
        const nextItems = res.items || [];
        const nextConversions = res.conversions || [];
        catalogCacheRef.current[cacheKey] = { items: nextItems, conversions: nextConversions };
        loadedCatalogKeyRef.current = cacheKey;
        setCatalogItems(nextItems);
        setCatalogConversions(nextConversions);
      } catch (err) {
        if (!cancelled) handleApiError(err, 'Unable to load item catalog.');
      } finally {
        if (!cancelled) setLoadingCatalog(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeTab, orderSeries, sessionToken, handleApiError]);

  const unreadCount = useMemo(
    () => notifications.filter((n) => !n.isRead).length,
    [notifications]
  );

  const filteredOrders = useMemo(() => {
    const q = orderSearch.trim().toLowerCase();
    return orders.filter((ord) => {
      if (orderSeriesFilter !== 'all' && ord.series !== orderSeriesFilter) return false;
      if (orderStatusFilter !== 'all' && ord.currentStatus !== orderStatusFilter) return false;
      if (!q) return true;
      return (
        ord.orderRef.toLowerCase().includes(q) ||
        (ord.internalOrderNumber || '').toLowerCase().includes(q) ||
        ord.lines.some(
          (l) =>
            l.itemCode.toLowerCase().includes(q) ||
            l.itemName.toLowerCase().includes(q) ||
            (l.alumexCode || '').toLowerCase().includes(q) ||
            (l.swisstekCode || '').toLowerCase().includes(q)
        )
      );
    });
  }, [orders, orderSearch, orderSeriesFilter, orderStatusFilter]);

  const filteredNotifications = useMemo(() => {
    return notifFilter === 'unread' ? notifications.filter((n) => !n.isRead) : notifications;
  }, [notifications, notifFilter]);

  const itemsCatalogRecords = useMemo<ItemMasterRecord[]>(
    () => catalogItems.map(toItemMasterRecord),
    [catalogItems]
  );

  const conversionsCatalogRecords = useMemo<ItemCodeConversionRecord[]>(
    () => catalogConversions.map(toConversionRecord),
    [catalogConversions]
  );

  const portalItemByCode = useMemo(() => {
    const map = new Map<string, PortalItemSummary>();
    for (const it of catalogItems) {
      map.set(it.itemCode.trim().toUpperCase(), it);
    }
    return map;
  }, [catalogItems]);

  const masterItemByCode = useMemo(() => {
    const map = new Map<string, ItemMasterRecord>();
    for (const it of itemsCatalogRecords) {
      map.set(it.itemCode.trim().toUpperCase(), it);
    }
    return map;
  }, [itemsCatalogRecords]);

  const itemOptions = useMemo<ComboboxOption<ItemMasterRecord>[]>(() => {
    return itemsCatalogRecords.map((i) => {
      const compCodes = getCompetitorCodesForItem(i.itemCode, i, conversionsCatalogRecords);
      const altSuffix =
        compCodes.length > 0
          ? ` · ${compCodes.map((c) => `${c.label}: ${c.code}`).join(' · ')}`
          : '';
      const compSearchText = compCodes.map((c) => c.code).join(' ');
      const stockMeta = portalItemByCode.get(i.itemCode.trim().toUpperCase());
      const stockSuffix =
        stockMeta?.availableStock !== undefined ? ` · Avail: ${stockMeta.availableStock}` : '';
      return {
        id: i.id,
        primaryText: `${i.itemCode} — ${i.itemName || i.description}`,
        secondaryText: `${i.itemSeries} Series · ${i.unitWeight.toFixed(3)} ${i.weightUnit}${stockSuffix}${altSuffix}`,
        searchText: `${i.itemCode} ${compSearchText} ${i.itemName || ''} ${i.description}`,
        data: i,
      };
    });
  }, [itemsCatalogRecords, conversionsCatalogRecords, portalItemByCode]);

  const totalOrderQtyByCode = useMemo(() => {
    const map = new Map<string, number>();
    for (const l of orderLines) {
      const code = (l.itemCode || '').trim().toUpperCase();
      if (!code) continue;
      map.set(code, Number(((map.get(code) || 0) + (Number(l.quantity) || 0)).toFixed(4)));
    }
    return map;
  }, [orderLines]);

  const completedOrderLines = useMemo(
    () => orderLines.filter((l) => isLineCompleted(l)),
    [orderLines]
  );

  const totalCartQty = useMemo(
    () => completedOrderLines.reduce((sum, l) => sum + (Number(l.quantity) || 0), 0),
    [completedOrderLines]
  );

  const totalCartWeight = useMemo(
    () => completedOrderLines.reduce((sum, l) => sum + (Number(l.totalWeight) || 0), 0),
    [completedOrderLines]
  );

  const overStockLineCount = useMemo(() => {
    let count = 0;
    for (const l of completedOrderLines) {
      const code = l.itemCode.trim().toUpperCase();
      const stockMeta = portalItemByCode.get(code);
      if (stockMeta?.availableStock === undefined) continue;
      const agg = totalOrderQtyByCode.get(code) || l.quantity;
      if (agg > stockMeta.availableStock) count += 1;
    }
    return count;
  }, [completedOrderLines, portalItemByCode, totalOrderQtyByCode]);

  const maybeAppendAutoLine = (draft: OrderLineItem[], editedIdx: number): OrderLineItem[] => {
    const isLastRow = editedIdx === draft.length - 1;
    if (
      isLastRow &&
      isLineCompleted(draft[editedIdx]) &&
      draft.length < FIELD_LIMITS.maxLineItems
    ) {
      return [...draft, createEmptyOrderLine(draft.length + 1)];
    }
    return draft;
  };

  const focusQuantityForLine = (lineNumber: number) => {
    window.setTimeout(() => {
      const el = quantityRefs.current[lineNumber];
      if (el) {
        el.focus();
        el.select();
      }
    }, 20);
  };

  const focusItemCodeForLine = (lineNumber: number) => {
    const nextPage = Math.ceil(lineNumber / LINES_PER_PAGE);
    setOrderPage(nextPage);
    window.setTimeout(() => {
      const el = document.getElementById(`cp-item-line-${lineNumber}`) as HTMLInputElement | null;
      if (el) el.focus();
    }, 30);
  };

  const handleSelectItemForLine = (lineIdx: number, opt: ComboboxOption<ItemMasterRecord>) => {
    const item = opt.data;
    const lineNum = orderLines[lineIdx]?.lineNumber;
    setOrderLines((prev) => {
      const next = [...prev];
      const current = next[lineIdx];
      next[lineIdx] = computeLineItem({
        lineNumber: current.lineNumber,
        itemCode: item.itemCode,
        itemName: item.itemName || item.description,
        quantity: current.quantity,
        masterWeight: item.unitWeight,
      });
      return maybeAppendAutoLine(next, lineIdx);
    });
    if (lineNum !== undefined) {
      setLineFeedback((prev) => {
        if (!prev[lineNum]) return prev;
        const copy = { ...prev };
        delete copy[lineNum];
        return copy;
      });
      focusQuantityForLine(lineNum);
    }
  };

  const handleClearItemForLine = (lineIdx: number) => {
    const lineNum = orderLines[lineIdx]?.lineNumber;
    setOrderLines((prev) => {
      const next = [...prev];
      const current = next[lineIdx];
      if (!current) return prev;
      next[lineIdx] = createEmptyOrderLine(current.lineNumber);
      return next;
    });
    if (lineNum !== undefined) {
      setLineFeedback((prev) => {
        if (!prev[lineNum]) return prev;
        const copy = { ...prev };
        delete copy[lineNum];
        return copy;
      });
    }
  };

  const handleEnterItemCode = (
    lineIdx: number,
    rawValue: string,
    hasFilteredMatch = false
  ): boolean => {
    const lineNum = orderLines[lineIdx]?.lineNumber;
    if (lineNum === undefined) return false;

    const result = resolveItemCodeForOrder({
      rawInput: rawValue,
      orderSeries,
      itemsCatalog: itemsCatalogRecords,
      conversionsCatalog: conversionsCatalogRecords,
    });

    if (!result.ok) {
      if (hasFilteredMatch) return false;
      setLineFeedback((prev) => ({
        ...prev,
        [lineNum]: { type: 'error', message: result.error },
      }));
      return true;
    }

    const { item, matchedVia, sourceOtherItemCode } = result;
    setOrderLines((prev) => {
      const next = [...prev];
      const current = next[lineIdx];
      next[lineIdx] = computeLineItem({
        lineNumber: current.lineNumber,
        itemCode: item.itemCode,
        itemName: item.itemName || item.description,
        quantity: current.quantity,
        masterWeight: item.unitWeight,
        sourceOtherItemCode,
      });
      return maybeAppendAutoLine(next, lineIdx);
    });

    if (
      (matchedVia === 'alumex' || matchedVia === 'swisstek' || matchedVia === 'conversion') &&
      sourceOtherItemCode
    ) {
      const sourceLabel =
        matchedVia === 'alumex'
          ? 'Alumex'
          : matchedVia === 'swisstek'
            ? 'Swisstek'
            : 'Conversion Master';
      setLineFeedback((prev) => ({
        ...prev,
        [lineNum]: {
          type: 'converted',
          message: `Matched ${sourceLabel} ${sourceOtherItemCode} → ${item.itemCode}`,
        },
      }));
    } else {
      setLineFeedback((prev) => {
        if (!prev[lineNum]) return prev;
        const copy = { ...prev };
        delete copy[lineNum];
        return copy;
      });
    }

    focusQuantityForLine(lineNum);
    return true;
  };

  const handleUpdateLineQuantity = (lineIdx: number, val: number) => {
    const safeVal = Number.isFinite(val) ? Math.max(0, val) : 0;
    setOrderLines((prev) => {
      const next = [...prev];
      const current = next[lineIdx];
      next[lineIdx] = computeLineItem({
        lineNumber: current.lineNumber,
        itemCode: current.itemCode,
        itemName: current.itemName,
        quantity: safeVal,
        masterWeight: current.masterWeight,
        sourceOtherItemCode: current.sourceOtherItemCode,
      });
      return maybeAppendAutoLine(next, lineIdx);
    });
  };

  const handleQuantityKeyDown = (
    e: React.KeyboardEvent<HTMLInputElement>,
    lineIdx: number
  ) => {
    if (e.key !== 'Enter' && e.code !== 'NumpadEnter') return;
    e.preventDefault();
    const nextLineNumber = lineIdx + 2;
    if (lineIdx === orderLines.length - 1 && orderLines.length < FIELD_LIMITS.maxLineItems) {
      setOrderLines((prev) =>
        prev.length === orderLines.length ? [...prev, createEmptyOrderLine(prev.length + 1)] : prev
      );
    }
    focusItemCodeForLine(Math.min(nextLineNumber, FIELD_LIMITS.maxLineItems));
  };

  const handleAddLines = (count: number) => {
    setOrderLines((prev) => {
      if (count === 1 && prev.length > 0 && isLineBlank(prev[prev.length - 1])) {
        return prev;
      }
      const remaining = FIELD_LIMITS.maxLineItems - prev.length;
      const toAdd = Math.min(count, remaining);
      if (toAdd <= 0) return prev;
      const additions = Array.from({ length: toAdd }, (_, idx) =>
        createEmptyOrderLine(prev.length + idx + 1)
      );
      const updated = [...prev, ...additions];
      setOrderPage(Math.ceil(updated.length / LINES_PER_PAGE));
      return updated;
    });
  };

  const handleRemoveLine = (lineIdx: number) => {
    setOrderLines((prev) => {
      if (prev.length <= 1) return prev;
      const filtered = prev.filter((_, idx) => idx !== lineIdx);
      return filtered.map((l, idx) => ({ ...l, lineNumber: idx + 1 }));
    });
  };

  const handleProceedToReview = () => {
    setGlobalError(null);
    if (completedOrderLines.length === 0) {
      setGlobalError('Enter at least one valid item line with a quantity greater than 0.');
      return;
    }
    const partialLine = orderLines.find((l) => !isLineBlank(l) && !isLineCompleted(l));
    if (partialLine) {
      setGlobalError(
        `Row #${partialLine.lineNumber} is incomplete. Enter both an item code and quantity greater than 0, or remove the row.`
      );
      return;
    }
    setReviewStep(true);
  };

  const handleSubmitOrder = async () => {
    setSubmittingOrder(true);
    setGlobalError(null);
    setGlobalSuccess(null);
    try {
      const res = await portalSubmitOrder(sessionToken, {
        series: orderSeries,
        lines: completedOrderLines.map((l) => ({ itemCode: l.itemCode, quantity: l.quantity })),
        remarks: orderRemarks.trim(),
        orderDate: orderDate || todayIsoDate(),
        deliveryDate: deliveryDate || undefined,
      });
      setLastSubmittedRef(res.order.orderRef);
      setOrderLines(createDefaultOrderLines());
      setOrderPage(1);
      setLineFeedback({});
      setOrderRemarks('');
      setDeliveryDate('');
      setOrderDate(todayIsoDate());
      setReviewStep(false);
      setGlobalSuccess(
        isTestMode
          ? `SUPER USER TEST ORDER ${res.order.orderRef} saved in isolated test storage (excluded from real sales orders, reports, warehouse, and stock).`
          : `Order ${res.order.orderRef} submitted successfully with status "Submitted / Pending Review".`
      );
      await refreshAllData();
      setSelectedOrder(res.order);
      setActiveTab('orders');
    } catch (err) {
      handleApiError(err, 'Unable to submit order.');
    } finally {
      setSubmittingOrder(false);
    }
  };

  const handleDeleteTestOrder = async (orderRef: string) => {
    setDeletingOrderRef(orderRef);
    setGlobalError(null);
    setGlobalSuccess(null);
    try {
      await portalDeleteTestOrderFromPortal(sessionToken, orderRef);
      setConfirmDeleteRef(null);
      if (selectedOrder?.orderRef === orderRef) setSelectedOrder(null);
      setGlobalSuccess(`Deleted test order ${orderRef}.`);
      await refreshAllData();
    } catch (err) {
      handleApiError(err, 'Unable to delete test order.');
    } finally {
      setDeletingOrderRef(null);
    }
  };

  const handleStartAuthMethodChange = async (method: 'email_otp' | 'sms_otp') => {
    setPendingAuthMethod(method);
    setAuthMethodChallenge(null);
    setAuthMethodPreviewOtp(null);
    setAuthMethodDeliveryMode(null);
    setAuthMethodOtpCode('');
    setAuthMethodError(null);
    setAuthMethodSuccess(null);
    setAuthMethodBusy(true);
    try {
      const res = await portalSendAuthMethodOtp(sessionToken, method);
      setAuthMethodChallenge(res.challengeToken);
      setAuthMethodDeliveryMode(res.deliveryMode);
      setAuthMethodSimulated(Boolean(res.simulatedInTestMode));
      setAuthMethodPreviewOtp(res.verificationCodePreview || null);
    } catch (err) {
      setAuthMethodError(err instanceof Error ? err.message : 'Unable to send verification OTP.');
    } finally {
      setAuthMethodBusy(false);
    }
  };

  const handleConfirmAuthMethodChange = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pendingAuthMethod || !authMethodChallenge) return;
    const cleanCode = authMethodOtpCode.replace(/\D/g, '');
    if (cleanCode.length !== 6) {
      setAuthMethodError('Enter the 6-digit verification OTP.');
      return;
    }
    setAuthMethodBusy(true);
    setAuthMethodError(null);
    setAuthMethodSuccess(null);
    try {
      const res = await portalConfirmAuthMethod(sessionToken, {
        preferredMethod: pendingAuthMethod,
        challengeToken: authMethodChallenge,
        code: cleanCode,
      });
      setCustomer(res.customer);
      setPendingAuthMethod(null);
      setAuthMethodChallenge(null);
      setAuthMethodPreviewOtp(null);
      setAuthMethodOtpCode('');
      setAuthMethodSuccess(
        res.simulatedInTestMode
          ? `Simulated switch to ${res.preferredVerificationMethod === 'sms_otp' ? 'Mobile OTP' : 'Email OTP'} (real customer record untouched in Test Mode).`
          : `Preferred login method updated to ${res.preferredVerificationMethod === 'sms_otp' ? 'Mobile Number OTP' : 'Email OTP'}.`
      );
    } catch (err) {
      setAuthMethodError(err instanceof Error ? err.message : 'Incorrect verification OTP.');
    } finally {
      setAuthMethodBusy(false);
    }
  };

  const handleRequestVerificationChange = async () => {
    if (customer.changeRequested || requestChangeBusy) return;
    setRequestChangeBusy(true);
    setRequestChangeError(null);
    try {
      const res = await portalRequestVerificationChange(sessionToken);
      setCustomer(res.customer);
      onSessionUpdate({
        ...session,
        customer: res.customer,
      });
      setGlobalSuccess(
        res.simulatedInTestMode
          ? 'Simulated change request sent to the Super User (real customer record untouched in Test Mode).'
          : 'Request sent to the Super User.'
      );
    } catch (err) {
      setRequestChangeError(
        err instanceof Error ? err.message : 'Unable to send verification change request.'
      );
    } finally {
      setRequestChangeBusy(false);
    }
  };

  const handleMarkRead = async (id: string) => {
    try {
      await portalMarkNotificationRead(sessionToken, id);
      setNotifications((prev) => prev.map((n) => (n.id === id ? { ...n, isRead: true } : n)));
    } catch (err) {
      handleApiError(err, 'Unable to mark notification as read.');
    }
  };

  const handleMarkAllRead = async () => {
    try {
      await portalMarkAllNotificationsRead(sessionToken);
      setNotifications((prev) => prev.map((n) => ({ ...n, isRead: true })));
    } catch (err) {
      handleApiError(err, 'Unable to mark all notifications as read.');
    }
  };

  const navTabs: { id: PortalTab; label: string; icon: React.ComponentType<{ className?: string }>; badge?: number }[] = [
    { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
    { id: 'place_order', label: 'Place Order', icon: ShoppingCart, badge: completedOrderLines.length || undefined },
    { id: 'orders', label: 'My Orders', icon: ClipboardList },
    { id: 'outstanding', label: 'My Outstanding', icon: CreditCard },
    { id: 'notifications', label: 'Notifications', icon: Bell, badge: unreadCount || undefined },
    { id: 'account', label: 'My Account', icon: UserCheck },
  ];

  const showIdleWarning = idleSecondsRemaining !== null && idleSecondsRemaining <= 120;

  return (
    <div className="min-h-screen uconnect-canvas flex flex-col text-slate-900 overflow-x-clip">
      {/* Ambient backdrop */}
      <div aria-hidden="true" className="pointer-events-none fixed inset-0 overflow-hidden -z-10">
        <div className="ambient-aura-emerald w-[440px] h-[440px] rounded-full absolute -top-28 right-[8%] blur-3xl opacity-75" />
        <div className="ambient-aura-lime w-[400px] h-[400px] rounded-full absolute top-[30%] -left-24 blur-3xl opacity-65" />
        <div className="ambient-aura-sunshine w-[460px] h-[460px] rounded-full absolute -bottom-32 right-[20%] blur-3xl opacity-65" />
      </div>

      {/* Persistent Super User Test Mode Banner */}
      {isTestMode && (
        <div className="sticky top-0 z-50 bg-amber-500 text-slate-950 border-b border-amber-600 shadow-sm px-3 sm:px-5 py-2.5">
          <div className="max-w-7xl mx-auto flex flex-col lg:flex-row lg:items-center justify-between gap-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <span className="inline-flex items-center gap-1.5 font-bold bg-slate-950 text-amber-300 px-2 py-0.5 rounded uppercase tracking-wide whitespace-nowrap">
                <FlaskConical className="w-3.5 h-3.5" />
                SUPER USER TEST MODE
              </span>
              <span className="font-semibold truncate">
                Viewing as {customer.companyName || customer.customerName}{' '}
                <span className="font-mono">({customer.customerCode})</span>
              </span>
              <span className="hidden xl:inline text-amber-950">
                · Test orders are isolated as <strong>SUPER USER TEST ORDER</strong> and never affect real sales, reports, warehouse, or stock.
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {testModeCustomers.length > 0 && onSwitchTestCustomer && (
                <select
                  aria-label="Switch customer in test mode"
                  disabled={switchingTestCustomer}
                  value={customer.customerCode}
                  onChange={(e) => void onSwitchTestCustomer(e.target.value)}
                  className="px-2.5 py-1.5 text-xs font-medium bg-white text-slate-900 border border-amber-700 rounded-lg max-w-[240px]"
                >
                  {testModeCustomers.map((opt) => (
                    <option key={opt.customerCode} value={opt.customerCode}>
                      {opt.businessName || opt.customerName} ({opt.customerCode})
                    </option>
                  ))}
                </select>
              )}
              <button
                type="button"
                disabled={switchingTestCustomer}
                onClick={() => void handleSignOut()}
                className="px-3 py-1.5 text-xs font-bold bg-slate-950 text-white hover:bg-slate-800 rounded-lg whitespace-nowrap"
              >
                Exit Test Mode
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Dedicated Customer Portal Header */}
      <header className={`sticky ${isTestMode ? 'top-[52px]' : 'top-0'} z-40 glass-header shrink-0`}>
        <div className="px-3 sm:px-5 h-14 border-b border-slate-200/60 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <LogoMark size="sm" />
            <div className="flex items-baseline gap-2 min-w-0">
              <span className="font-display text-base font-bold tracking-tight text-slate-900 whitespace-nowrap">
                U<span className="text-blue-700">Connect</span>
              </span>
              <span className="hidden sm:inline text-xs font-medium text-emerald-700 whitespace-nowrap">
                Customer Portal
              </span>
            </div>
            <span className="hidden md:block h-4 w-px bg-slate-300/70 shrink-0" aria-hidden="true" />
            <span className="hidden md:inline text-xs text-slate-600 truncate">
              {COMPANY_NAME}
            </span>
          </div>

          <div className="flex items-center gap-2 sm:gap-3 shrink-0">
            <div className="hidden lg:flex items-center gap-2 text-xs text-slate-600 pr-2.5 border-r border-slate-300/70">
              <span className="font-medium text-slate-900 truncate max-w-[180px]">
                {customer.companyName || customer.customerName}
              </span>
              <span className="font-mono text-[11px] font-semibold text-blue-700 bg-blue-50 border border-blue-200 px-1.5 py-0.5 rounded">
                {customer.customerCode}
              </span>
            </div>

            <button
              type="button"
              onClick={() => setActiveTab('notifications')}
              aria-label="Notifications"
              className="relative p-2 text-slate-700 bg-white/75 border border-white/90 ring-1 ring-slate-200/70 rounded-lg hover:bg-white transition-colors"
            >
              <Bell className="w-4 h-4" />
              {unreadCount > 0 && (
                <span className="absolute -top-1 -right-1 min-w-[18px] h-[18px] px-1 text-[10px] font-bold text-white bg-blue-700 rounded-full flex items-center justify-center">
                  {unreadCount > 9 ? '9+' : unreadCount}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => void handleSignOut()}
              className="px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white/75 border border-white/90 ring-1 ring-slate-200/70 rounded-lg hover:bg-white transition-colors inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">{isTestMode ? 'Exit Test Mode' : 'Sign Out'}</span>
            </button>
          </div>
        </div>

        <nav
          aria-label="Customer portal navigation"
          className="px-3 sm:px-5 flex items-center gap-0.5 sm:gap-1 overflow-x-auto no-scrollbar"
        >
          {navTabs.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  setActiveTab(tab.id);
                  setGlobalError(null);
                }}
                className={`px-3 py-2.5 text-xs sm:text-sm font-medium inline-flex items-center gap-1.5 border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? 'border-blue-600 text-blue-800 font-semibold'
                    : 'border-transparent text-slate-600 hover:text-slate-900 hover:border-blue-300/80'
                }`}
              >
                <Icon className={`w-4 h-4 ${active ? 'text-blue-600' : ''}`} />
                <span>{tab.label}</span>
                {tab.badge ? (
                  <span className="ml-0.5 px-1.5 py-0.2 text-[10px] font-semibold bg-blue-100 text-blue-800 rounded-full">
                    {tab.badge}
                  </span>
                ) : null}
              </button>
            );
          })}
        </nav>
      </header>

      <main className="flex-1 w-full max-w-7xl mx-auto px-3 sm:px-5 py-5 space-y-5">
        {/* Idle Timeout Warning Banner */}
        {showIdleWarning && (
          <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-300 flex flex-wrap items-center justify-between gap-3 text-xs text-amber-900">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
              <span>
                For your security, your session will expire in{' '}
                <strong className="font-mono">{idleSecondsRemaining}s</strong> due to inactivity.
              </span>
            </div>
            <button
              type="button"
              onClick={() => {
                lastActivityRef.current = Date.now();
                idleWarningActiveRef.current = false;
                setIdleSecondsRemaining(null);
              }}
              className="px-3 py-1 font-medium bg-amber-600 text-white rounded-lg hover:bg-amber-700"
            >
              Stay Signed In
            </button>
          </div>
        )}

        {globalError && (
          <div className="p-3.5 rounded-xl bg-red-50 border border-red-200 flex items-center justify-between gap-3 text-xs text-red-700">
            <span>{globalError}</span>
            <button type="button" onClick={() => setGlobalError(null)} className="font-medium hover:text-red-900">
              Dismiss
            </button>
          </div>
        )}

        {globalSuccess && (
          <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center justify-between gap-3 text-xs text-emerald-800">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{globalSuccess}</span>
            </div>
            <button type="button" onClick={() => setGlobalSuccess(null)} className="font-medium hover:text-emerald-950">
              Dismiss
            </button>
          </div>
        )}

        {/* ==================== DASHBOARD TAB ==================== */}
        {activeTab === 'dashboard' && (
          <div className="space-y-5">
            {/* Account Summary Banner */}
            <div className="glass-panel rounded-2xl p-5 sm:p-6">
              <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h1 className="text-lg sm:text-xl font-bold text-slate-900">
                      {customer.companyName || customer.customerName}
                    </h1>
                    <span className="font-mono text-xs font-semibold text-blue-700 bg-blue-50 border border-blue-200 px-2 py-0.5 rounded">
                      {customer.customerCode}
                    </span>
                    <span className="text-[11px] font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded inline-flex items-center gap-1">
                      <ShieldCheck className="w-3 h-3" />
                      Active Account
                    </span>
                  </div>
                  <p className="text-xs text-slate-600">
                    Authorized Contact: <span className="font-medium text-slate-800">{customer.customerName}</span>
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setOrderSeries('PR');
                      setReviewStep(false);
                      setActiveTab('place_order');
                    }}
                    className="px-4 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg inline-flex items-center gap-1.5 transition-colors"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Place PR Order
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setOrderSeries('NB');
                      setReviewStep(false);
                      setActiveTab('place_order');
                    }}
                    className="px-4 py-2 text-xs font-semibold text-slate-800 bg-white border border-slate-300 hover:bg-slate-50 rounded-lg inline-flex items-center gap-1.5 transition-colors"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Place NB Order
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('outstanding')}
                    className="px-4 py-2 text-xs font-semibold text-emerald-800 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 rounded-lg inline-flex items-center gap-1.5 transition-colors"
                  >
                    <CreditCard className="w-3.5 h-3.5" />
                    My Outstanding
                  </button>
                </div>
              </div>

              <div className="mt-5 pt-4 border-t border-slate-200/80 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
                <div className="space-y-0.5">
                  <p className="text-slate-500">Contact Details</p>
                  <p className="font-medium text-slate-900 truncate flex items-center gap-1.5">
                    <Mail className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                    <span className="truncate">{customer.email}</span>
                  </p>
                  <p className="text-slate-700 flex items-center gap-1.5">
                    <Phone className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                    <span>{customer.phone || '—'}</span>
                  </p>
                </div>

                <div className="space-y-0.5">
                  <p className="text-slate-500">Assigned Sales Executive</p>
                  <p className="font-medium text-slate-900">{customer.assignedSalesExecName || 'Pending Assignment'}</p>
                  <p className="text-slate-500 truncate">{customer.assignedSalesExecEmail || 'Ultra Aluminium Sales Team'}</p>
                </div>

                <div className="space-y-0.5">
                  <p className="text-slate-500">Assigned Area Sales Manager</p>
                  <p className="font-medium text-slate-900">{customer.assignedAsmName || 'Assigned Region ASM'}</p>
                  <p className="text-slate-500 truncate">{customer.assignedAsmEmail || '—'}</p>
                </div>

                <div className="space-y-0.5">
                  <p className="text-slate-500">Assigned Region</p>
                  <p className="font-medium text-slate-900 flex items-center gap-1.5">
                    <MapPin className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                    <span>{customer.region || 'Unassigned'}</span>
                  </p>
                  <p className="text-slate-500">Last login: {formatDateTime(customer.lastLoginAt)}</p>
                </div>
              </div>
            </div>

            {/* KPI Cards */}
            <div className="grid grid-cols-2 lg:grid-cols-5 gap-3 sm:gap-4">
              <div className="glass-card rounded-2xl p-4 space-y-1">
                <p className="text-xs font-medium text-slate-500">Total Orders</p>
                <p className="text-2xl font-bold font-mono tabular-nums text-slate-900">{kpis.totalOrders}</p>
              </div>
              <div className="glass-card rounded-2xl p-4 space-y-1">
                <p className="text-xs font-medium text-amber-700">Pending Orders</p>
                <p className="text-2xl font-bold font-mono tabular-nums text-amber-700">{kpis.pendingOrders}</p>
              </div>
              <div className="glass-card rounded-2xl p-4 space-y-1">
                <p className="text-xs font-medium text-blue-700">Orders in Processing</p>
                <p className="text-2xl font-bold font-mono tabular-nums text-blue-700">{kpis.processingOrders}</p>
              </div>
              <div className="glass-card rounded-2xl p-4 space-y-1">
                <p className="text-xs font-medium text-emerald-700">Completed Orders</p>
                <p className="text-2xl font-bold font-mono tabular-nums text-emerald-700">{kpis.completedOrders}</p>
              </div>
              <div className="glass-card rounded-2xl p-4 space-y-1 col-span-2 lg:col-span-1">
                <p className="text-xs font-medium text-red-700">Rejected / Cancelled</p>
                <p className="text-2xl font-bold font-mono tabular-nums text-red-700">
                  {kpis.rejectedCancelledOrders}
                </p>
              </div>
            </div>

            {/* Recent Orders */}
            <div className="glass-panel rounded-2xl overflow-hidden">
              <div className="p-4 border-b border-slate-200 flex items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900">Recent Order History</h2>
                  <p className="text-xs text-slate-500">Click any order to view full 13-stage tracking and remarks.</p>
                </div>
                <button
                  type="button"
                  onClick={() => setActiveTab('orders')}
                  className="text-xs font-semibold text-blue-700 hover:text-blue-900 whitespace-nowrap"
                >
                  View All Orders
                </button>
              </div>

              {ordersLoading ? (
                <div className="p-6 space-y-2.5">
                  {[1, 2, 3].map((n) => (
                    <div key={n} className="h-11 rounded bg-slate-100 animate-pulse" />
                  ))}
                </div>
              ) : orders.length === 0 ? (
                <div className="p-10 text-center space-y-3">
                  <Package className="w-8 h-8 text-slate-300 mx-auto" />
                  <div className="space-y-1">
                    <p className="text-sm font-medium text-slate-800">No orders placed yet</p>
                    <p className="text-xs text-slate-500">
                      Place your first Premium (PR) or Non-Brand (NB) order directly through this portal.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setActiveTab('place_order')}
                    className="px-4 py-2 text-xs font-semibold text-white bg-blue-700 rounded-lg hover:bg-blue-800"
                  >
                    Place New Order
                  </button>
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                        <th className="py-2.5 px-4 whitespace-nowrap">Order Ref</th>
                        <th className="py-2.5 px-3 whitespace-nowrap">Category</th>
                        <th className="py-2.5 px-3 whitespace-nowrap">Ordered / Approved</th>
                        <th className="py-2.5 px-3 whitespace-nowrap">Status</th>
                        <th className="py-2.5 px-4 whitespace-nowrap">Last Updated</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 text-xs">
                      {orders.slice(0, 6).map((ord) => {
                        const meta = getStageMeta(ord.currentStatus);
                        return (
                          <tr
                            key={ord.orderRef}
                            onClick={() => setSelectedOrder(ord)}
                            className="hover:bg-blue-50/40 cursor-pointer transition-colors"
                          >
                            <td className="py-2.5 px-4 whitespace-nowrap">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-mono font-semibold text-blue-800">{ord.orderRef}</span>
                                {ord.isSuperUserTest && (
                                  <span className="text-[10px] font-bold bg-amber-100 text-amber-900 border border-amber-300 px-1.5 py-0.5 rounded">
                                    TEST
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="py-2.5 px-3 whitespace-nowrap">
                              <span
                                className={`px-2 py-0.5 rounded font-semibold text-[11px] border ${
                                  ord.series === 'PR'
                                    ? 'bg-blue-50 text-blue-800 border-blue-200'
                                    : 'bg-slate-100 text-slate-800 border-slate-300'
                                }`}
                              >
                                {ord.series}
                              </span>
                            </td>
                            <td className="py-2.5 px-3 font-mono tabular-nums whitespace-nowrap">
                              {ord.totalOrderedQuantity} / {ord.totalApprovedQuantity}
                            </td>
                            <td className="py-2.5 px-3 whitespace-nowrap">
                              <span
                                className={`px-2 py-0.5 rounded border font-medium text-[11px] ${getStatusBadgeClasses(
                                  ord.currentStatus
                                )}`}
                              >
                                {meta.label}
                              </span>
                            </td>
                            <td className="py-2.5 px-4 text-slate-500 whitespace-nowrap">
                              {formatDateTime(ord.updatedAt)}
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
        )}

        {/* ==================== PLACE ORDER TAB (STAFF SALES ORDER PROCESS PARITY) ==================== */}
        {activeTab === 'place_order' && (() => {
          const totalPages = Math.max(1, Math.ceil(orderLines.length / LINES_PER_PAGE));
          const currentPage = Math.min(orderPage, totalPages);
          const startIdx = (currentPage - 1) * LINES_PER_PAGE;
          const visibleLines = orderLines.slice(startIdx, startIdx + LINES_PER_PAGE);
          const lastLineIsBlank = orderLines.length > 0 && isLineBlank(orderLines[orderLines.length - 1]);

          return (
            <div className="space-y-4">
              {lastSubmittedRef && !reviewStep && completedOrderLines.length === 0 && (
                <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 flex flex-wrap items-center justify-between gap-3 text-xs text-emerald-900">
                  <span>
                    Latest submitted reference: <strong className="font-mono">{lastSubmittedRef}</strong>
                  </span>
                  <button
                    type="button"
                    onClick={() => setActiveTab('orders')}
                    className="font-semibold underline"
                  >
                    Track Order Status
                  </button>
                </div>
              )}

              {/* Staff-style Order Header */}
              <div className="glass-panel rounded-2xl p-4 sm:p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3">
                  <div>
                    <h2 className="text-base font-bold text-slate-900">
                      Create New {orderSeries === 'PR' ? 'Premium (PR)' : 'Non-Brand (NB)'} Sales Order
                    </h2>
                    <p className="text-xs text-slate-500">
                      Same fast spreadsheet entry as the staff Sales Order Process. Type any Ultra, Alumex, Swisstek, or alias code and press{' '}
                      <kbd className="px-1 py-0.5 text-[10px] font-mono bg-slate-100 border border-slate-300 rounded">
                        Enter
                      </kbd>
                      .
                    </p>
                  </div>

                  {/* PR / NB Series Switcher */}
                  <div className="inline-flex items-center p-1 bg-slate-100 border border-slate-200 rounded-xl gap-1">
                    {(['PR', 'NB'] as OrderSeries[]).map((cat) => {
                      const selected = orderSeries === cat;
                      return (
                        <button
                          key={cat}
                          type="button"
                          onClick={() => {
                            if (cat !== orderSeries) {
                              if (orderLines.some((l) => !isLineBlank(l))) {
                                setOrderLines(createDefaultOrderLines());
                                setOrderPage(1);
                                setLineFeedback({});
                              }
                              setOrderSeries(cat);
                              setReviewStep(false);
                            }
                          }}
                          className={`px-3.5 py-1.5 text-xs font-semibold rounded-lg transition-all whitespace-nowrap ${
                            selected
                              ? 'bg-blue-700 text-white shadow-sm'
                              : 'text-slate-700 hover:bg-white'
                          }`}
                        >
                          {cat === 'PR' ? 'Premium (PR)' : 'Non-Brand (NB)'}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Header Metadata Grid */}
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                  <div className="space-y-1">
                    <label htmlFor="cp-order-date" className="block text-[11px] font-medium text-slate-600">
                      Order Date
                    </label>
                    <input
                      id="cp-order-date"
                      type="date"
                      value={orderDate}
                      disabled={reviewStep}
                      onChange={(e) => setOrderDate(e.target.value)}
                      className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded-md bg-white disabled:bg-slate-50"
                    />
                  </div>

                  <div className="space-y-1">
                    <label htmlFor="cp-delivery-date" className="block text-[11px] font-medium text-slate-600">
                      Requested Delivery Date (Optional)
                    </label>
                    <input
                      id="cp-delivery-date"
                      type="date"
                      value={deliveryDate}
                      disabled={reviewStep}
                      onChange={(e) => setDeliveryDate(e.target.value)}
                      className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded-md bg-white disabled:bg-slate-50"
                    />
                  </div>

                  <div className="space-y-1">
                    <span className="block text-[11px] font-medium text-slate-600">Customer</span>
                    <div className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-md font-medium text-slate-900 truncate">
                      {customer.companyName || customer.customerName}{' '}
                      <span className="font-mono text-blue-700">({customer.customerCode})</span>
                    </div>
                  </div>

                  <div className="space-y-1">
                    <span className="block text-[11px] font-medium text-slate-600">
                      Region / Assigned Sales Exec
                    </span>
                    <div className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-md text-slate-800 truncate">
                      {customer.region || 'Unassigned'} · {customer.assignedSalesExecName || 'Sales Team'}
                    </div>
                  </div>

                  <div className="space-y-1 sm:col-span-2">
                    <span className="block text-[11px] font-medium text-slate-600">
                      Delivery Address &amp; Contact
                    </span>
                    <div className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-md text-slate-700 truncate">
                      {customer.shippingAddress || 'Address on file'} · {customer.phone || customer.email || '—'}
                    </div>
                  </div>

                  <div className="space-y-1 sm:col-span-2">
                    <label htmlFor="cp-narration" className="block text-[11px] font-medium text-slate-600">
                      Narration / Customer Remarks (Optional)
                    </label>
                    <input
                      id="cp-narration"
                      type="text"
                      maxLength={FIELD_LIMITS.narrationMax}
                      disabled={reviewStep}
                      value={orderRemarks}
                      onChange={(e) => setOrderRemarks(e.target.value)}
                      placeholder="Project reference, finish specs, packing or delivery notes..."
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md bg-white disabled:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                  </div>
                </div>
              </div>

              {!reviewStep ? (
                <div className="glass-panel rounded-2xl p-4 sm:p-5 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h3 className="text-sm font-semibold text-slate-900">
                        Sales Order Item Lines ({completedOrderLines.length} completed · {orderLines.length} / {FIELD_LIMITS.maxLineItems} rows)
                      </h3>
                      <p className="text-xs text-slate-500">
                        Active <strong className="text-slate-800">{orderSeries}</strong>-series catalog ({itemOptions.length} items). Press{' '}
                        <kbd className="px-1 py-0.5 text-[10px] font-mono bg-slate-100 border border-slate-300 rounded">
                          Enter
                        </kbd>{' '}
                        on an item code to jump to Quantity, then{' '}
                        <kbd className="px-1 py-0.5 text-[10px] font-mono bg-slate-100 border border-slate-300 rounded">
                          Enter
                        </kbd>{' '}
                        to jump to the next row.
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {completedOrderLines.length > 0 && (
                        <button
                          type="button"
                          onClick={() => {
                            setOrderLines(createDefaultOrderLines());
                            setOrderPage(1);
                            setLineFeedback({});
                          }}
                          className="px-3 py-1.5 text-xs font-medium text-red-700 bg-white border border-red-200 rounded-lg hover:bg-red-50"
                        >
                          Clear Lines
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={orderLines.length >= FIELD_LIMITS.maxLineItems || lastLineIsBlank}
                        onClick={() => handleAddLines(1)}
                        className="px-3.5 py-2 text-xs font-medium text-slate-900 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-40 inline-flex items-center gap-1 whitespace-nowrap"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>Add Item Line</span>
                      </button>
                    </div>
                  </div>

                  {overStockLineCount > 0 && (
                    <div className="p-3 rounded-xl bg-amber-50 border border-amber-300 text-xs text-amber-950 flex items-start gap-2">
                      <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                      <span>
                        <strong>{overStockLineCount} line{overStockLineCount === 1 ? '' : 's'}</strong> exceed reference available stock. You may still proceed and submit the full requested quantity.
                      </span>
                    </div>
                  )}

                  {loadingCatalog ? (
                    <div className="p-10 text-center text-xs text-slate-500 border border-slate-200 rounded-xl bg-white">
                      Loading {orderSeries} item catalog and conversion aliases...
                    </div>
                  ) : (
                    <div className="border border-slate-200 rounded-xl bg-white overflow-hidden">
                      <div className="overflow-x-auto">
                        <table className="w-full min-w-[880px] lg:table-fixed text-left border-collapse">
                          <thead>
                            <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                              <th className="py-3 px-2.5 w-10 text-right whitespace-nowrap">#</th>
                              <th className="py-3 px-2.5 w-[26%]">Ultra / Alias Code ({orderSeries} Only)</th>
                              <th className="py-3 px-2.5 w-[24%]">Ultra Item Name &amp; Details</th>
                              <th className="py-3 px-2.5 w-[118px] text-right whitespace-nowrap">Quantity</th>
                              <th className="py-3 px-2.5 w-[20%] whitespace-nowrap">Avail. Stock (Ref)</th>
                              <th className="py-3 px-2.5 w-32 text-right whitespace-nowrap">Item Weight (kg)</th>
                              <th className="py-3 px-1.5 w-10"></th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-200 text-sm">
                            {visibleLines.map((line, localIdx) => {
                              const globalIdx = startIdx + localIdx;
                              const rowCompleted = isLineCompleted(line);
                              const rowBlank = isLineBlank(line);
                              const codeUpper = (line.itemCode || '').trim().toUpperCase();
                              const stockMeta = codeUpper ? portalItemByCode.get(codeUpper) : undefined;
                              const masterItem = codeUpper ? masterItemByCode.get(codeUpper) : undefined;
                              const displayItemName =
                                masterItem?.itemName || line.itemName || masterItem?.description || '';
                              const distinctDescription =
                                masterItem?.description &&
                                masterItem.description.trim().toLowerCase() !==
                                  displayItemName.trim().toLowerCase()
                                  ? masterItem.description.trim()
                                  : '';
                              const competitorCodes = codeUpper
                                ? getCompetitorCodesForItem(
                                    codeUpper,
                                    masterItem,
                                    conversionsCatalogRecords
                                  )
                                : [];
                              const aggQty = codeUpper ? totalOrderQtyByCode.get(codeUpper) || 0 : 0;
                              const exceedsStock =
                                stockMeta?.availableStock !== undefined &&
                                aggQty > 0 &&
                                aggQty > stockMeta.availableStock;
                              const qtyText = line.quantity > 0 ? String(line.quantity) : '';

                              return (
                                <tr
                                  key={line.lineNumber}
                                  className={`align-top transition-colors ${
                                    !rowCompleted && !rowBlank
                                      ? 'bg-amber-50/40'
                                      : 'hover:bg-slate-50/50'
                                  }`}
                                >
                                  <td className="py-3.5 px-2.5 text-right font-mono text-xs text-slate-500 tabular-nums pt-5">
                                    {line.lineNumber}
                                  </td>
                                  <td className="py-3 px-2.5 space-y-1">
                                    <SearchableCombobox
                                      id={`cp-item-line-${line.lineNumber}`}
                                      options={itemOptions}
                                      valueLabel={line.itemCode || ''}
                                      placeholder="Ultra, Alumex, or Swisstek code..."
                                      onSelect={(opt) => handleSelectItemForLine(globalIdx, opt)}
                                      onClear={() => handleClearItemForLine(globalIdx)}
                                      onEnterRaw={(raw, hasFilteredMatch) =>
                                        handleEnterItemCode(globalIdx, raw, hasFilteredMatch)
                                      }
                                      emptyMessage={`No direct ${orderSeries} match — press Enter to check Alumex, Swisstek, or conversion codes.`}
                                    />
                                    {lineFeedback[line.lineNumber] && (
                                      <p
                                        className={`text-[11px] font-medium leading-snug ${
                                          lineFeedback[line.lineNumber].type === 'error'
                                            ? 'text-red-700'
                                            : 'text-emerald-700'
                                        }`}
                                      >
                                        {lineFeedback[line.lineNumber].message}
                                      </p>
                                    )}
                                    {!lineFeedback[line.lineNumber] && line.sourceOtherItemCode && (
                                      <p className="text-[11px] text-slate-500 font-mono">
                                        Converted from: {line.sourceOtherItemCode}
                                      </p>
                                    )}
                                  </td>
                                  <td className="py-3.5 px-2.5 text-xs text-slate-800 break-words leading-snug">
                                    {displayItemName ? (
                                      <div className="space-y-0.5">
                                        <div className="font-medium text-slate-900 text-sm leading-snug">
                                          {displayItemName}
                                        </div>
                                        {distinctDescription && (
                                          <div className="text-xs text-slate-600 leading-snug">
                                            {distinctDescription}
                                          </div>
                                        )}
                                        {competitorCodes.length > 0 && (
                                          <div className="text-[11px] text-slate-600 font-mono pt-0.5 flex flex-wrap gap-x-2.5 gap-y-0.5">
                                            {competitorCodes.map((entry) => (
                                              <span key={`${entry.label}-${entry.code}`}>
                                                <span className="text-slate-400 font-sans font-medium">
                                                  {entry.label}:
                                                </span>{' '}
                                                {entry.code}
                                              </span>
                                            ))}
                                          </div>
                                        )}
                                      </div>
                                    ) : (
                                      <span className="text-slate-400 text-xs">
                                        Select or enter a {orderSeries} Ultra, Alumex, or Swisstek code...
                                      </span>
                                    )}
                                  </td>
                                  <td className="py-3 px-2.5 text-right whitespace-nowrap">
                                    <input
                                      ref={(el) => {
                                        quantityRefs.current[line.lineNumber] = el;
                                      }}
                                      type="number"
                                      inputMode="decimal"
                                      min={0}
                                      step="any"
                                      max={FIELD_LIMITS.quantityMax}
                                      aria-label={`Quantity for line ${line.lineNumber}`}
                                      placeholder="0"
                                      value={qtyText}
                                      onChange={(e) =>
                                        handleUpdateLineQuantity(
                                          globalIdx,
                                          e.target.value === '' ? 0 : Number(e.target.value)
                                        )
                                      }
                                      onKeyDown={(e) => handleQuantityKeyDown(e, globalIdx)}
                                      className="no-number-spinners w-full px-2.5 py-2.5 text-sm text-right font-mono tabular-nums border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                                    />
                                  </td>
                                  <td className="py-2.5 px-2.5 align-top">
                                    {!codeUpper ? (
                                      <span className="text-[11px] text-slate-400">
                                        Select item to check stock
                                      </span>
                                    ) : stockMeta?.availableStock === undefined ? (
                                      <div className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1.5 text-[11px] text-slate-600">
                                        Ref. stock unavailable
                                      </div>
                                    ) : (
                                      <div
                                        className={`rounded-lg border px-2 py-1.5 text-[11px] leading-tight space-y-1 ${
                                          exceedsStock || stockMeta.availableStock <= 0
                                            ? 'bg-amber-50/95 border-amber-300 text-amber-900'
                                            : 'bg-emerald-50/90 border-emerald-200 text-emerald-900'
                                        }`}
                                      >
                                        <div className="flex items-center justify-between gap-1 font-mono tabular-nums">
                                          <span className="font-sans opacity-75">Avail.</span>
                                          <span className="font-bold">{stockMeta.availableStock}</span>
                                        </div>
                                        {stockMeta.stockDate && (
                                          <div className="flex items-center justify-between gap-1 font-mono text-[10px]">
                                            <span className="font-sans opacity-75">Date</span>
                                            <span>{stockMeta.stockDate}</span>
                                          </div>
                                        )}
                                        {exceedsStock && (
                                          <div className="pt-0.5 text-[10px] font-semibold text-amber-800 flex items-start gap-1 leading-snug">
                                            <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5 text-amber-600" />
                                            <span>Exceeds stock (order will still submit)</span>
                                          </div>
                                        )}
                                      </div>
                                    )}
                                  </td>
                                  <td className="py-3.5 px-2.5 text-right font-mono tabular-nums">
                                    <div className="text-sm font-medium text-slate-900 whitespace-nowrap">
                                      {line.totalWeight.toFixed(3)} kg
                                    </div>
                                    <div className="text-[11px] text-slate-500 whitespace-nowrap">
                                      Unit: {line.masterWeight.toFixed(3)} kg
                                    </div>
                                  </td>
                                  <td className="py-3.5 px-1.5 text-center">
                                    <button
                                      type="button"
                                      disabled={orderLines.length <= 1}
                                      onClick={() => handleRemoveLine(globalIdx)}
                                      aria-label={`Remove line ${line.lineNumber}`}
                                      className="p-1.5 text-slate-400 hover:text-red-700 disabled:opacity-30"
                                    >
                                      <Trash2 className="w-4 h-4" />
                                    </button>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>

                      {totalPages > 1 && (
                        <div className="px-4 py-2.5 border-t border-slate-200 bg-slate-50/70 flex items-center justify-between text-xs text-slate-600">
                          <span>
                            Showing rows {startIdx + 1}–{Math.min(startIdx + LINES_PER_PAGE, orderLines.length)} of {orderLines.length}
                          </span>
                          <div className="inline-flex items-center gap-2">
                            <button
                              type="button"
                              disabled={currentPage <= 1}
                              onClick={() => setOrderPage((p) => Math.max(1, p - 1))}
                              className="px-2.5 py-1 bg-white border border-slate-300 rounded disabled:opacity-40"
                            >
                              Previous
                            </button>
                            <span className="font-mono">
                              Page {currentPage} / {totalPages}
                            </span>
                            <button
                              type="button"
                              disabled={currentPage >= totalPages}
                              onClick={() => setOrderPage((p) => Math.min(totalPages, p + 1))}
                              className="px-2.5 py-1 bg-white border border-slate-300 rounded disabled:opacity-40"
                            >
                              Next
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Footer Totals & Action */}
                  <div className="pt-3 border-t border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                    <div className="flex flex-wrap items-center gap-5 text-xs">
                      <div>
                        <span className="text-slate-500">Completed Lines</span>
                        <p className="font-mono font-bold text-base text-slate-900 tabular-nums">
                          {completedOrderLines.length}
                        </p>
                      </div>
                      <div>
                        <span className="text-slate-500">Total Quantity</span>
                        <p className="font-mono font-bold text-base text-slate-900 tabular-nums">
                          {totalCartQty.toFixed(2)}
                        </p>
                      </div>
                      <div>
                        <span className="text-slate-500">Estimated Total Weight</span>
                        <p className="font-mono font-bold text-base text-blue-800 tabular-nums">
                          {totalCartWeight.toFixed(3)} kg
                        </p>
                      </div>
                    </div>

                    <button
                      type="button"
                      disabled={completedOrderLines.length === 0}
                      onClick={handleProceedToReview}
                      className="px-5 py-2.5 text-xs sm:text-sm font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-xl disabled:opacity-40 transition-colors whitespace-nowrap"
                    >
                      Review Order Before Submitting
                    </button>
                  </div>
                </div>
              ) : (
                /* Explicit Review Before Submit Step */
                <div className="glass-panel rounded-2xl p-5 sm:p-6 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-base font-bold text-slate-900">
                        Review {orderSeries} Order Summary
                      </h3>
                      <p className="text-xs text-slate-600">
                        Confirm every item and quantity. Submitted orders enter{' '}
                        <strong>Submitted / Pending Review</strong> and are reviewed by your Sales Executive before approval.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setReviewStep(false)}
                      className="px-3.5 py-1.5 text-xs font-semibold text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
                    >
                      Back to Edit
                    </button>
                  </div>

                  <div className="overflow-x-auto border border-slate-200 rounded-xl bg-white">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-slate-200 bg-slate-50 text-slate-500 font-medium">
                          <th className="py-2.5 px-3">#</th>
                          <th className="py-2.5 px-3">Ultra Code</th>
                          <th className="py-2.5 px-3">Item Name</th>
                          <th className="py-2.5 px-3 text-right">Quantity</th>
                          <th className="py-2.5 px-3 text-right">Est. Weight (kg)</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200">
                        {completedOrderLines.map((line, idx) => (
                          <tr key={line.lineNumber}>
                            <td className="py-2 px-3 text-slate-500">{idx + 1}</td>
                            <td className="py-2 px-3 font-mono font-semibold text-blue-800">
                              {line.itemCode}
                              {line.sourceOtherItemCode && (
                                <span className="block text-[10px] font-normal text-slate-500">
                                  Converted from {line.sourceOtherItemCode}
                                </span>
                              )}
                            </td>
                            <td className="py-2 px-3 text-slate-800">{line.itemName}</td>
                            <td className="py-2 px-3 text-right font-mono tabular-nums">{line.quantity}</td>
                            <td className="py-2 px-3 text-right font-mono tabular-nums">
                              {line.totalWeight.toFixed(3)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                    <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                      <span className="text-slate-500 block">Order Date</span>
                      <span className="font-mono font-semibold text-slate-900">{orderDate}</span>
                    </div>
                    <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                      <span className="text-slate-500 block">Requested Delivery</span>
                      <span className="font-mono font-semibold text-slate-900">
                        {deliveryDate || 'Not specified'}
                      </span>
                    </div>
                    <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                      <span className="text-slate-500 block">Remarks</span>
                      <span className="text-slate-900">{orderRemarks.trim() || '—'}</span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
                    <div className="text-xs text-slate-600">
                      Total Qty:{' '}
                      <strong className="font-mono text-slate-900">{totalCartQty.toFixed(2)}</strong> · Total Weight:{' '}
                      <strong className="font-mono text-slate-900">{totalCartWeight.toFixed(3)} kg</strong>
                    </div>
                    <button
                      type="button"
                      disabled={submittingOrder}
                      onClick={() => void handleSubmitOrder()}
                      className={`px-5 py-2.5 text-xs font-semibold text-white rounded-lg inline-flex items-center gap-1.5 disabled:opacity-50 ${
                        isTestMode ? 'bg-amber-600 hover:bg-amber-700' : 'bg-emerald-700 hover:bg-emerald-800'
                      }`}
                    >
                      {isTestMode ? <FlaskConical className="w-3.5 h-3.5" /> : <Send className="w-3.5 h-3.5" />}
                      {submittingOrder
                        ? 'Submitting...'
                        : isTestMode
                          ? 'Submit Test Order (Isolated)'
                          : 'Confirm & Submit Order'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })()}

        {/* ==================== MY ORDERS TAB ==================== */}
        {activeTab === 'orders' && (
          <div className="glass-panel rounded-2xl overflow-hidden">
            <div className="p-4 border-b border-slate-200 flex flex-col md:flex-row md:items-center justify-between gap-3">
              <div className="relative flex-1 max-w-sm">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={orderSearch}
                  onChange={(e) => setOrderSearch(e.target.value)}
                  placeholder="Search order ref or item code..."
                  className="w-full pl-9 pr-3 py-2 text-xs border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label="Filter by category"
                  value={orderSeriesFilter}
                  onChange={(e) => setOrderSeriesFilter(e.target.value as 'all' | OrderSeries)}
                  className="px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                >
                  <option value="all">All Categories (PR & NB)</option>
                  <option value="PR">Premium (PR)</option>
                  <option value="NB">Non-Brand (NB)</option>
                </select>

                <select
                  aria-label="Filter by status"
                  value={orderStatusFilter}
                  onChange={(e) => setOrderStatusFilter(e.target.value as 'all' | CustomerOrderStatus)}
                  className="px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                >
                  <option value="all">All 13 Statuses</option>
                  {CUSTOMER_ORDER_STAGES.map((st) => (
                    <option key={st.key} value={st.key}>
                      {st.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {ordersLoading ? (
              <div className="p-6 space-y-2.5">
                {[1, 2, 3].map((n) => (
                  <div key={n} className="h-12 bg-slate-100 rounded animate-pulse" />
                ))}
              </div>
            ) : filteredOrders.length === 0 ? (
              <div className="p-10 text-center text-xs text-slate-500">
                No orders match your current search or filter.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                      <th className="py-2.5 px-4 whitespace-nowrap">Order Ref</th>
                      <th className="py-2.5 px-3 whitespace-nowrap">Date</th>
                      <th className="py-2.5 px-3 whitespace-nowrap">Category</th>
                      <th className="py-2.5 px-3 whitespace-nowrap">Items</th>
                      <th className="py-2.5 px-3 whitespace-nowrap text-right">Ordered</th>
                      <th className="py-2.5 px-3 whitespace-nowrap text-right">Approved</th>
                      <th className="py-2.5 px-3 whitespace-nowrap">Current Status</th>
                      <th className="py-2.5 px-4 whitespace-nowrap">Last Updated</th>
                      {isTestMode && <th className="py-2.5 px-4 text-right whitespace-nowrap">Test Action</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 text-xs">
                    {filteredOrders.map((ord) => {
                      const meta = getStageMeta(ord.currentStatus);
                      return (
                        <tr
                          key={ord.orderRef}
                          onClick={() => setSelectedOrder(ord)}
                          className={`cursor-pointer transition-colors ${
                            ord.isSuperUserTest ? 'bg-amber-50/40 hover:bg-amber-50' : 'hover:bg-blue-50/40'
                          }`}
                        >
                          <td className="py-2.5 px-4 whitespace-nowrap">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono font-semibold text-blue-800">{ord.orderRef}</span>
                              {ord.isSuperUserTest && (
                                <span className="text-[10px] font-bold bg-amber-100 text-amber-900 border border-amber-300 px-1.5 py-0.5 rounded">
                                  SUPER USER TEST ORDER
                                </span>
                              )}
                            </div>
                            {ord.internalOrderNumber && (
                              <div className="text-[10px] text-slate-500 font-mono">SO: {ord.internalOrderNumber}</div>
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-slate-600 whitespace-nowrap">
                            {formatDateTime(ord.createdAt)}
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            <span className="px-2 py-0.5 rounded font-semibold text-[11px] bg-slate-100 text-slate-800">
                              {ord.series}
                            </span>
                          </td>
                          <td className="py-2.5 px-3 text-slate-700 whitespace-nowrap">
                            {ord.lines.length} line{ord.lines.length === 1 ? '' : 's'}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                            {ord.totalOrderedQuantity}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums font-semibold text-slate-900">
                            {ord.totalApprovedQuantity}
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            <span
                              className={`px-2 py-0.5 rounded border font-medium text-[11px] ${getStatusBadgeClasses(
                                ord.currentStatus
                              )}`}
                            >
                              {meta.label}
                            </span>
                          </td>
                          <td className="py-2.5 px-4 text-slate-500 whitespace-nowrap">
                            {formatDateTime(ord.updatedAt)}
                          </td>
                          {isTestMode && (
                            <td
                              className="py-2.5 px-4 text-right whitespace-nowrap"
                              onClick={(e) => e.stopPropagation()}
                            >
                              {ord.isSuperUserTest ? (
                                confirmDeleteRef === ord.orderRef ? (
                                  <div className="inline-flex items-center gap-1.5">
                                    <button
                                      type="button"
                                      disabled={deletingOrderRef === ord.orderRef}
                                      onClick={() => void handleDeleteTestOrder(ord.orderRef)}
                                      className="px-2 py-1 text-[11px] font-semibold bg-red-600 text-white rounded hover:bg-red-700"
                                    >
                                      {deletingOrderRef === ord.orderRef ? 'Deleting...' : 'Confirm'}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setConfirmDeleteRef(null)}
                                      className="px-2 py-1 text-[11px] font-medium bg-white border border-slate-300 rounded hover:bg-slate-50"
                                    >
                                      Cancel
                                    </button>
                                  </div>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteRef(ord.orderRef)}
                                    className="px-2 py-1 text-[11px] font-medium text-red-700 bg-red-50 border border-red-200 rounded hover:bg-red-100"
                                  >
                                    Delete Test
                                  </button>
                                )
                              ) : (
                                <span className="text-[11px] text-slate-400">Real Order</span>
                              )}
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* ==================== MY OUTSTANDING TAB ==================== */}
        {activeTab === 'outstanding' && (
          <CustomerOutstandingPanel
            sessionToken={sessionToken}
            onSessionExpired={handleApiError}
          />
        )}

        {/* ==================== NOTIFICATIONS TAB ==================== */}
        {activeTab === 'notifications' && (
          <div className="glass-panel rounded-2xl overflow-hidden">
            <div className="p-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold text-slate-900">Notifications</h2>
                <span className="text-xs text-slate-500">({unreadCount} unread)</span>
              </div>
              <div className="flex items-center gap-2">
                <div className="inline-flex bg-slate-100 rounded-lg p-0.5 text-xs">
                  {(['all', 'unread'] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => setNotifFilter(mode)}
                      className={`px-2.5 py-1 rounded-md font-medium ${
                        notifFilter === mode ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
                      }`}
                    >
                      {mode === 'all' ? 'All' : 'Unread'}
                    </button>
                  ))}
                </div>
                {unreadCount > 0 && (
                  <button
                    type="button"
                    onClick={() => void handleMarkAllRead()}
                    className="px-3 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100"
                  >
                    Mark All Read
                  </button>
                )}
              </div>
            </div>

            {filteredNotifications.length === 0 ? (
              <div className="p-10 text-center text-xs text-slate-500">No notifications to display.</div>
            ) : (
              <div className="divide-y divide-slate-200">
                {filteredNotifications.map((n) => (
                  <div
                    key={n.id}
                    className={`p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                      n.isRead ? 'bg-white/60' : 'bg-blue-50/40'
                    }`}
                  >
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        {!n.isRead && <span className="w-2 h-2 rounded-full bg-blue-600 shrink-0" />}
                        <span className="text-xs font-semibold text-slate-900">{n.title}</span>
                        {n.relatedRef && (
                          <span className="font-mono text-[10px] text-blue-700 bg-blue-50 border border-blue-200 px-1.5 py-0.5 rounded">
                            {n.relatedRef}
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-slate-600">{n.message}</p>
                      <p className="text-[11px] text-slate-400">{formatDateTime(n.createdAt)}</p>
                    </div>
                    {!n.isRead && (
                      <button
                        type="button"
                        onClick={() => void handleMarkRead(n.id)}
                        className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 self-start sm:self-center whitespace-nowrap"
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

        {/* ==================== MY ACCOUNT TAB (READ-ONLY) ==================== */}
        {activeTab === 'account' && (
          <div className="space-y-4">
            <div className="p-4 rounded-xl bg-blue-50/80 border border-blue-200 flex items-start gap-3 text-xs text-blue-900">
              <ShieldCheck className="w-4 h-4 text-blue-700 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <p className="font-semibold">Account details are maintained by Ultra Aluminium staff</p>
                <p className="text-blue-800 leading-relaxed">
                  For security, your authorized email address, contact number, business address, TIN, and account assignments can only be updated by authorized Ultra Aluminium staff. Please contact your Sales Executive or Area Sales Manager for any corrections.
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              <div className="glass-panel rounded-2xl p-5 space-y-4">
                <h2 className="text-sm font-semibold text-slate-900">Customer & Business Information</h2>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5 text-xs">
                  <div>
                    <p className="text-slate-500">Customer Name</p>
                    <p className="font-medium text-slate-900 mt-0.5">{customer.customerName || '—'}</p>
                  </div>
                  <div>
                    <p className="text-slate-500">Customer Account Code</p>
                    <p className="font-mono font-semibold text-blue-800 mt-0.5">{customer.customerCode}</p>
                  </div>
                  <div className="sm:col-span-2">
                    <p className="text-slate-500">Business / Company Name</p>
                    <p className="font-medium text-slate-900 mt-0.5">{customer.companyName || customer.customerName || '—'}</p>
                  </div>
                  <div className="sm:col-span-2">
                    <p className="text-slate-500">Full Business Address</p>
                    <p className="font-medium text-slate-900 mt-0.5">{customer.shippingAddress || '—'}</p>
                  </div>
                  <div>
                    <p className="text-slate-500">Taxation Number (TIN)</p>
                    <p className="font-mono text-slate-900 mt-0.5">{customer.taxId || 'Not provided'}</p>
                  </div>
                  <div>
                    <p className="text-slate-500">Customer Login Status</p>
                    <p className="font-semibold text-emerald-700 mt-0.5 capitalize">
                      {customer.customerLoginStatus === 'inactive' ? 'Inactive' : 'Active'}
                    </p>
                  </div>
                </div>
              </div>

              <div className="glass-panel rounded-2xl p-5 space-y-4">
                <h2 className="text-sm font-semibold text-slate-900">Authorized Contacts & Sales Assignments</h2>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5 text-xs">
                  <div className="sm:col-span-2">
                    <p className="text-slate-500">Authorized Email Address</p>
                    <p className="font-medium text-slate-900 mt-0.5 break-all">{customer.email || '—'}</p>
                  </div>
                  <div>
                    <p className="text-slate-500">Authorized Contact Number</p>
                    <p className="font-medium text-slate-900 mt-0.5">{customer.phone || '—'}</p>
                  </div>
                  <div>
                    <p className="text-slate-500">Assigned Region</p>
                    <p className="font-medium text-slate-900 mt-0.5">{customer.region || '—'}</p>
                  </div>
                  <div>
                    <p className="text-slate-500">Assigned Sales Executive</p>
                    <p className="font-medium text-slate-900 mt-0.5">{customer.assignedSalesExecName || '—'}</p>
                    {customer.assignedSalesExecEmail && (
                      <p className="text-[11px] text-slate-500 truncate">{customer.assignedSalesExecEmail}</p>
                    )}
                  </div>
                  <div>
                    <p className="text-slate-500">Assigned Area Sales Manager</p>
                    <p className="font-medium text-slate-900 mt-0.5">{customer.assignedAsmName || '—'}</p>
                    {customer.assignedAsmEmail && (
                      <p className="text-[11px] text-slate-500 truncate">{customer.assignedAsmEmail}</p>
                    )}
                  </div>
                  <div>
                    <p className="text-slate-500">Two-Step Verification Way</p>
                    <p className="font-semibold text-slate-900 mt-0.5">
                      {(customer.preferredVerificationMethod || 'email_otp') === 'email_otp'
                        ? 'Email'
                        : 'Contact number'}
                    </p>
                  </div>
                  <div>
                    <p className="text-slate-500">Verification Source Details</p>
                    <p className="font-semibold text-slate-900 mt-0.5 break-all">
                      {(customer.preferredVerificationMethod || 'email_otp') === 'email_otp'
                        ? customer.email || 'Not set'
                        : customer.phone || 'Not set'}
                    </p>
                  </div>
                  <div className="sm:col-span-2 pt-2 border-t border-slate-200/80 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
                    <span>
                      Account setup:{' '}
                      <strong className="text-slate-800">
                        {customer.hasPassword ? 'Activated (Password Set)' : 'OTP Login Only'}
                      </strong>
                    </span>
                    <span>Last login: {formatDateTime(customer.lastLoginAt)}</span>
                  </div>
                </div>
              </div>
            </div>

            {/* Interactive Preferred Authentication Method Card */}
            <div className="glass-panel rounded-2xl p-5 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900">
                    Preferred Login &amp; OTP Verification Method
                  </h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Choose whether future OTP sign-in codes are sent to your registered email or mobile number. Switching requires 6-digit OTP verification.
                  </p>
                </div>
                {isTestMode && (
                  <span className="text-[11px] font-semibold bg-amber-100 text-amber-900 border border-amber-300 px-2 py-0.5 rounded">
                    Simulated in Test Mode
                  </span>
                )}
              </div>

              {authMethodError && (
                <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700">
                  {authMethodError}
                </div>
              )}
              {authMethodSuccess && (
                <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-800 flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                  <span>{authMethodSuccess}</span>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                {(['email_otp', 'sms_otp'] as const).map((methodKey) => {
                  const isCurrent = (customer.preferredVerificationMethod || 'email_otp') === methodKey;
                  const isSelectedPending = pendingAuthMethod === methodKey;
                  return (
                    <div
                      key={methodKey}
                      className={`p-4 rounded-xl border flex flex-col justify-between gap-3 ${
                        isCurrent
                          ? 'bg-emerald-50/70 border-emerald-400'
                          : isSelectedPending
                            ? 'bg-blue-50/60 border-blue-400'
                            : 'bg-white border-slate-200'
                      }`}
                    >
                      <div className="flex items-start gap-2.5">
                        {methodKey === 'email_otp' ? (
                          <Mail className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
                        ) : (
                          <Smartphone className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
                        )}
                        <div className="space-y-0.5 min-w-0">
                          <p className="font-semibold text-slate-900">
                            {methodKey === 'email_otp' ? 'Email OTP Verification' : 'Mobile Number OTP Verification'}
                          </p>
                          <p className="text-[11px] text-slate-600 truncate">
                            {methodKey === 'email_otp' ? customer.email || 'No email registered' : customer.phone || 'No mobile registered'}
                          </p>
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-2">
                        {isCurrent ? (
                          <span className="text-[11px] font-semibold text-emerald-800">Current default</span>
                        ) : (
                          <button
                            type="button"
                            disabled={authMethodBusy}
                            onClick={() => void handleStartAuthMethodChange(methodKey)}
                            className="px-3 py-1.5 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg disabled:opacity-50"
                          >
                            {authMethodBusy && isSelectedPending ? 'Sending OTP...' : 'Switch & Verify'}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              {pendingAuthMethod && authMethodChallenge && (
                <form
                  onSubmit={(e) => void handleConfirmAuthMethodChange(e)}
                  className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-3 text-xs"
                >
                  <p className="font-semibold text-slate-900">
                    Verify switch to {pendingAuthMethod === 'sms_otp' ? 'Mobile Number OTP' : 'Email OTP'}
                    {authMethodSimulated ? ' (Test Mode Simulation)' : ''}
                  </p>
                  {authMethodDeliveryMode === 'sandbox_direct' && authMethodPreviewOtp && (
                    <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-950 flex flex-wrap items-center justify-between gap-2">
                      <span>Use this verification code to confirm:</span>
                      <span className="font-mono font-bold text-sm tracking-widest bg-white px-2.5 py-0.5 rounded border border-amber-300">
                        {authMethodPreviewOtp}
                      </span>
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      inputMode="numeric"
                      maxLength={6}
                      required
                      value={authMethodOtpCode}
                      onChange={(e) => setAuthMethodOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                      placeholder="6-digit OTP"
                      className="w-36 px-3 py-2 font-mono text-sm tracking-widest text-center border border-slate-300 rounded-lg bg-white"
                    />
                    <button
                      type="submit"
                      disabled={authMethodBusy || authMethodOtpCode.length !== 6}
                      className="px-4 py-2 font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg disabled:opacity-50"
                    >
                      {authMethodBusy ? 'Confirming...' : 'Confirm Change'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setPendingAuthMethod(null);
                        setAuthMethodChallenge(null);
                        setAuthMethodPreviewOtp(null);
                        setAuthMethodOtpCode('');
                        setAuthMethodError(null);
                      }}
                      className="px-3 py-2 text-slate-600 hover:text-slate-900"
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              )}
            </div>

            {/* Request Verification Source Change Card (Super User Only Can Change) */}
            <div className="glass-panel rounded-2xl p-5 space-y-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  Change your verification details
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  If your verification email or contact number is wrong or you forgot it, send a
                  request. Only the super user can change it.
                </p>
              </div>

              {requestChangeError && (
                <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700">
                  {requestChangeError}
                </div>
              )}

              {customer.changeRequested ? (
                <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-950 flex items-start gap-2">
                  <Clock className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                  <span>
                    Your request was sent on{' '}
                    <strong>{formatDateTime(customer.changeRequestedAt)}</strong>. The super user
                    will review it and change your verification details.
                  </span>
                </div>
              ) : (
                <div>
                  <button
                    type="button"
                    disabled={requestChangeBusy}
                    onClick={() => void handleRequestVerificationChange()}
                    className="px-4 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg disabled:opacity-50"
                  >
                    {requestChangeBusy ? 'Sending request...' : 'Request a change'}
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </main>

      {/* ==================== ORDER TRACKING DETAIL MODAL (13 STAGES) ==================== */}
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
                  <h3 className="font-mono text-base font-bold text-slate-900">{selectedOrder.orderRef}</h3>
                  {selectedOrder.isSuperUserTest && (
                    <span className="text-[11px] font-bold px-2 py-0.5 rounded bg-amber-100 text-amber-950 border border-amber-400">
                      SUPER USER TEST ORDER
                    </span>
                  )}
                  <span className="text-[11px] font-semibold px-2 py-0.5 rounded bg-slate-200 text-slate-800">
                    {selectedOrder.series}
                  </span>
                  <span
                    className={`text-[11px] font-semibold px-2 py-0.5 rounded border ${getStatusBadgeClasses(
                      selectedOrder.currentStatus
                    )}`}
                  >
                    {getStageMeta(selectedOrder.currentStatus).label}
                  </span>
                </div>
                <p className="text-xs text-slate-500">
                  Placed {formatDateTime(selectedOrder.createdAt)} · Last updated{' '}
                  {formatDateTime(selectedOrder.updatedAt)}
                  {selectedOrder.internalOrderNumber ? ` · Official SO: ${selectedOrder.internalOrderNumber}` : ''}
                  {selectedOrder.isSuperUserTest && selectedOrder.testActorEmail
                    ? ` · Test actor: ${selectedOrder.testActorEmail}`
                    : ''}
                </p>
              </div>
              <button
                type="button"
                aria-label="Close order details"
                onClick={() => setSelectedOrder(null)}
                className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg hover:bg-slate-200/70"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-5 text-xs">
              {/* 13-Stage Visual Tracker */}
              <div className="space-y-2.5">
                <h4 className="font-semibold text-slate-900 flex items-center gap-1.5">
                  <Clock className="w-4 h-4 text-blue-700" />
                  Order Progress Tracker
                </h4>
                {selectedOrder.currentStatus === 'rejected' || selectedOrder.currentStatus === 'cancelled' ? (
                  <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-red-800">
                    <strong>{getStageMeta(selectedOrder.currentStatus).label}:</strong>{' '}
                    {selectedOrder.statusRemarks || getStageMeta(selectedOrder.currentStatus).description}
                  </div>
                ) : (
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2">
                    {PROGRESS_FLOW.map((stageKey, index) => {
                      const currentIdx = PROGRESS_FLOW.indexOf(selectedOrder.currentStatus);
                      const isDone = index < currentIdx || selectedOrder.currentStatus === 'completed';
                      const isCurrent = stageKey === selectedOrder.currentStatus;
                      const meta = getStageMeta(stageKey);
                      return (
                        <div
                          key={stageKey}
                          className={`p-2 rounded-lg border ${
                            isCurrent
                              ? 'bg-blue-50 border-blue-600 text-blue-900 font-semibold'
                              : isDone
                                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                                : 'bg-slate-50 border-slate-200 text-slate-400'
                          }`}
                        >
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono text-[10px]">{index + 1}.</span>
                            <span className="truncate">{meta.label}</span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Item Table */}
              <div className="space-y-2">
                <h4 className="font-semibold text-slate-900">Order Items (Ordered vs Approved)</h4>
                <div className="overflow-x-auto border border-slate-200 rounded-xl">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                        <th className="py-2 px-3">Ultra Code</th>
                        <th className="py-2 px-3">Item Name</th>
                        <th className="py-2 px-3 text-right">Ordered Qty</th>
                        <th className="py-2 px-3 text-right">Approved Qty</th>
                        <th className="py-2 px-3 text-right">Weight (kg)</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {selectedOrder.lines.map((line) => (
                        <tr key={line.lineNumber}>
                          <td className="py-2 px-3 font-mono font-semibold text-blue-800">{line.itemCode}</td>
                          <td className="py-2 px-3 text-slate-800">{line.itemName}</td>
                          <td className="py-2 px-3 text-right font-mono tabular-nums">{line.orderedQuantity}</td>
                          <td className="py-2 px-3 text-right font-mono tabular-nums font-semibold text-slate-900">
                            {line.approvedQuantity}
                          </td>
                          <td className="py-2 px-3 text-right font-mono tabular-nums">
                            {Number(line.totalWeight || 0).toFixed(2)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {selectedOrder.statusRemarks && (
                <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                  <span className="font-semibold text-slate-700">Latest Status Remarks: </span>
                  <span className="text-slate-600">{selectedOrder.statusRemarks}</span>
                </div>
              )}

              {/* Chronological History */}
              <div className="space-y-2">
                <h4 className="font-semibold text-slate-900">Chronological Status History</h4>
                <div className="space-y-2 border-l-2 border-slate-200 pl-3.5 ml-1">
                  {[...(selectedOrder.statusHistory || [])].reverse().map((h) => (
                    <div key={h.id} className="space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-slate-900">{h.label}</span>
                        <span className="text-[11px] text-slate-400">{formatDateTime(h.timestamp)}</span>
                      </div>
                      {h.remarks && <p className="text-slate-600">{h.remarks}</p>}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
