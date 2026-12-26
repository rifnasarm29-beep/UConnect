import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, signOut, type User } from './lib/awsAuthClient';
import {
  collection,
  doc,
  documentId,
  getCountFromServer,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  startAfter,
  where,
  type DocumentData,
  type QueryConstraint,
  type QueryDocumentSnapshot,
} from './lib/awsDbClient';
import {
  Boxes,
  Building2,
  ClipboardList,
  Globe,
  History,
  LogOut,
  Package,
  Settings,
  Shield,
} from 'lucide-react';
import { AccountSettingsModal } from './components/AccountSettingsModal';
import { AuditLogsView } from './components/AuditLogsView';
import { AuthGate, readActivationTokenFromUrl } from './components/AuthGate';
import { CustomerActivationWizard } from './components/CustomerActivationWizard';
import { CustomerMasterView } from './components/CustomerMasterView';
import { CustomerPortalAdminView } from './components/CustomerPortalAdminView';
import {
  CustomerPortalWorkspace,
  type CustomerSessionState,
} from './components/CustomerPortalWorkspace';
import { ItemMasterView } from './components/ItemMasterView';
import { LogoMark } from './components/LogoMark';
import { OrdersView } from './components/OrdersView';
import { StockManagementView } from './components/StockManagementView';
import { SuperUserConsole } from './components/SuperUserConsole';
import {
  auth,
  db,
  extractErrorMessage,
  handleFirestoreError,
  OperationType,
} from './lib/firebase';
import {
  canAccessCustomerMasterModule,
  canAccessCustomerPortalAdmin,
  canAccessItemMasterModule,
  canAccessSalesOrderModule,
  canAccessStockModule,
  canCreateOrEditSalesOrders,
  canManageStockModule,
  formatRoleLabel,
} from './lib/permissions';
import {
  portalLogoutCustomer,
  portalStartTestMode,
  portalSyncMasters,
  type TestModeCustomerOption,
} from './lib/portalApi';
import { normalizeCustomerRecord } from './lib/validation';
import {
  COMPANY_NAME,
  SUPER_ADMIN_EMAIL,
  type AuditLogRecord,
  type CustomerMasterRecord,
  type ItemCodeConversionRecord,
  type ItemMasterRecord,
  type OrderRecord,
  type OrderSeries,
  type StockBalanceRecord,
  type StockItemRecord,
  type UserAccount,
} from './types';
import { CreateOrderMenuButton } from './components/CreateOrderMenuButton';
import { useViewport } from './hooks/useViewport';

type WorkspaceTab = 'orders' | 'portal' | 'stock' | 'items' | 'customers' | 'users' | 'audit';

const VALID_TABS: WorkspaceTab[] = ['orders', 'portal', 'stock', 'items', 'customers', 'users', 'audit'];

function parseTabFromLocation(): { tab: WorkspaceTab | null; explicit: boolean } {
  if (typeof window === 'undefined') return { tab: null, explicit: false };
  const rawHash = window.location.hash.replace(/^#\/?/, '').trim().toLowerCase();
  if (VALID_TABS.includes(rawHash as WorkspaceTab)) {
    return { tab: rawHash as WorkspaceTab, explicit: true };
  }
  const params = new URLSearchParams(window.location.search);
  const rawQuery = (params.get('tab') || '').trim().toLowerCase();
  if (VALID_TABS.includes(rawQuery as WorkspaceTab)) {
    return { tab: rawQuery as WorkspaceTab, explicit: true };
  }
  const rawPath = window.location.pathname.replace(/^\/+|\/+$/g, '').toLowerCase();
  if (VALID_TABS.includes(rawPath as WorkspaceTab)) {
    return { tab: rawPath as WorkspaceTab, explicit: true };
  }
  return { tab: null, explicit: false };
}

export default function App() {
  const initialLocation = useMemo(() => parseTabFromLocation(), []);
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [userProfile, setUserProfile] = useState<UserAccount | null>(null);
  const [profileLoading, setProfileLoading] = useState(true);
  // Customer Portal session token lives strictly in React memory (never persisted to localStorage/sessionStorage)
  const [customerSession, setCustomerSession] = useState<CustomerSessionState | null>(null);
  const [urlActivationToken, setUrlActivationToken] = useState<string | null>(() =>
    readActivationTokenFromUrl()
  );
  // Super User Customer View / Test Mode runs alongside the staff Firebase session without replacing it
  const [superUserTestSession, setSuperUserTestSession] = useState<CustomerSessionState | null>(null);
  const [testModeCustomers, setTestModeCustomers] = useState<TestModeCustomerOption[]>([]);
  const [switchingTestCustomer, setSwitchingTestCustomer] = useState(false);
  const lastMasterSyncSigRef = useRef<string>('');

  const [requestedTab, setRequestedTab] = useState<WorkspaceTab | null>(initialLocation.tab);
  const [explicitRouteAttempt, setExplicitRouteAttempt] = useState<boolean>(initialLocation.explicit);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [createOrderTrigger, setCreateOrderTrigger] = useState<{
    nonce: number;
    series: OrderSeries;
  }>({ nonce: 0, series: 'PR' });

  const ORDERS_PAGE_SIZE = 50;
  const AUDIT_PAGE_SIZE = 50;
  const USERS_PAGE_SIZE = 100;
  const CATALOG_FETCH_LIMIT = 500;

  const [orders, setOrders] = useState<OrderRecord[]>([]);
  const [ordersLoading, setOrdersLoading] = useState(true);
  const [loadingMoreOrders, setLoadingMoreOrders] = useState(false);
  const [hasMoreOrders, setHasMoreOrders] = useState(false);
  const [ordersTotalCount, setOrdersTotalCount] = useState<number | null>(null);
  const ordersCursorRef = useRef<QueryDocumentSnapshot<DocumentData> | null>(null);

  const [itemsCatalog, setItemsCatalog] = useState<ItemMasterRecord[]>([]);
  const [itemsLoading, setItemsLoading] = useState(true);
  const [conversionsCatalog, setConversionsCatalog] = useState<ItemCodeConversionRecord[]>([]);
  const [customersCatalog, setCustomersCatalog] = useState<CustomerMasterRecord[]>([]);
  const [customersLoading, setCustomersLoading] = useState(true);
  const [stockBalances, setStockBalances] = useState<StockBalanceRecord[]>([]);
  const [stockBalancesLoading, setStockBalancesLoading] = useState(true);
  const [stockItems, setStockItems] = useState<StockItemRecord[]>([]);
  const [stockItemsLoading, setStockItemsLoading] = useState(true);

  const [teamUsers, setTeamUsers] = useState<UserAccount[]>([]);
  const [usersLoading, setUsersLoading] = useState(false);
  const [loadingMoreUsers, setLoadingMoreUsers] = useState(false);
  const [hasMoreUsers, setHasMoreUsers] = useState(false);
  const [usersTotalCount, setUsersTotalCount] = useState<number | null>(null);
  const usersCursorRef = useRef<QueryDocumentSnapshot<DocumentData> | null>(null);

  const [auditLogs, setAuditLogs] = useState<AuditLogRecord[]>([]);
  const [logsLoading, setLogsLoading] = useState(false);
  const [loadingMoreAuditLogs, setLoadingMoreAuditLogs] = useState(false);
  const [hasMoreAuditLogs, setHasMoreAuditLogs] = useState(false);
  const auditCursorRef = useRef<QueryDocumentSnapshot<DocumentData> | null>(null);

  const viewport = useViewport();
  const [runtimeError, setRuntimeError] = useState<string | null>(null);

  const isSuperAdmin = useMemo(() => {
    return (
      Boolean(firebaseUser?.emailVerified) &&
      firebaseUser?.email?.toLowerCase() === SUPER_ADMIN_EMAIL.toLowerCase()
    );
  }, [firebaseUser]);

  // 1. Subscribe to Firebase Auth state
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (user) => {
      setFirebaseUser(user);
      setAuthLoading(false);
      if (!user) {
        setUserProfile(null);
        setProfileLoading(false);
        setOrders([]);
        setItemsCatalog([]);
        setConversionsCatalog([]);
        setCustomersCatalog([]);
        setStockBalances([]);
        setStockItems([]);
        setTeamUsers([]);
        setAuditLogs([]);
        setSuperUserTestSession(null);
        setTestModeCustomers([]);
        setRuntimeError(null);
      } else {
        setProfileLoading(true);
      }
    });
    return () => unsub();
  }, []);

  // 2. Subscribe to own user profile (including real-time suspension / 2FA reset detection)
  useEffect(() => {
    if (!firebaseUser) return;
    if (!firebaseUser.emailVerified) {
      setUserProfile(null);
      setProfileLoading(false);
      return;
    }
    const userDocRef = doc(db, 'users', firebaseUser.uid);
    const unsub = onSnapshot(
      userDocRef,
      (snap) => {
        if (snap.exists()) {
          setUserProfile({ id: snap.id, ...(snap.data() as Omit<UserAccount, 'id'>) });
        } else {
          setUserProfile(null);
        }
        setRuntimeError(null);
        setProfileLoading(false);
      },
      (err) => {
        setProfileLoading(false);
        try {
          handleFirestoreError(err, OperationType.GET, `users/${firebaseUser.uid}`);
        } catch (wrapped) {
          setRuntimeError(extractErrorMessage(wrapped, 'Unable to load account profile.'));
        }
      }
    );
    return () => unsub();
  }, [firebaseUser]);

  const isWorkspaceReady = Boolean(
    firebaseUser &&
      firebaseUser.emailVerified &&
      userProfile &&
      userProfile.twoFactorVerified &&
      userProfile.accountStatus === 'active'
  );

  const permissions = useMemo(() => {
    if (!userProfile || !isWorkspaceReady) {
      return {
        salesOrder: false,
        salesOrderWrite: false,
        customerPortalAdmin: false,
        itemMaster: false,
        customerMaster: false,
        stockAccess: false,
        stockManage: false,
      };
    }
    return {
      salesOrder: canAccessSalesOrderModule(userProfile, isSuperAdmin),
      salesOrderWrite: canCreateOrEditSalesOrders(userProfile, isSuperAdmin),
      customerPortalAdmin: canAccessCustomerPortalAdmin(userProfile, isSuperAdmin),
      itemMaster: canAccessItemMasterModule(userProfile, isSuperAdmin),
      customerMaster: canAccessCustomerMasterModule(userProfile, isSuperAdmin),
      stockAccess: canAccessStockModule(userProfile, isSuperAdmin),
      stockManage: canManageStockModule(userProfile, isSuperAdmin),
    };
  }, [userProfile, isWorkspaceReady, isSuperAdmin]);

  // Listen for direct browser URL hash/history navigation so unauthorized direct URLs are caught immediately
  useEffect(() => {
    const syncFromUrl = () => {
      const nextInviteToken = readActivationTokenFromUrl();
      if (nextInviteToken) {
        setCustomerSession(null);
        setUrlActivationToken(nextInviteToken);
      }
      const parsed = parseTabFromLocation();
      if (parsed.explicit && parsed.tab) {
        setRequestedTab(parsed.tab);
        setExplicitRouteAttempt(true);
      }
    };
    window.addEventListener('hashchange', syncFromUrl);
    window.addEventListener('popstate', syncFromUrl);
    return () => {
      window.removeEventListener('hashchange', syncFromUrl);
      window.removeEventListener('popstate', syncFromUrl);
    };
  }, []);

  const isTabAuthorized = (tab: WorkspaceTab): boolean => {
    switch (tab) {
      case 'orders':
        return permissions.salesOrder;
      case 'portal':
        return permissions.customerPortalAdmin;
      case 'stock':
        return permissions.stockAccess;
      case 'items':
        return permissions.itemMaster;
      case 'customers':
        return permissions.customerMaster;
      case 'users':
        return isSuperAdmin;
      case 'audit':
        return true;
      default:
        return false;
    }
  };

  const defaultAllowedTab: WorkspaceTab = permissions.salesOrder
    ? 'orders'
    : permissions.customerPortalAdmin
      ? 'portal'
      : permissions.stockAccess
        ? 'stock'
        : permissions.itemMaster
          ? 'items'
          : permissions.customerMaster
            ? 'customers'
            : isSuperAdmin
              ? 'users'
              : 'audit';

  const deniedRequestedTab: WorkspaceTab | null =
    requestedTab && !isTabAuthorized(requestedTab) && explicitRouteAttempt
      ? requestedTab
      : null;

  const effectiveTab: WorkspaceTab =
    requestedTab && isTabAuthorized(requestedTab) ? requestedTab : defaultAllowedTab;

  const navigateToTab = (tab: WorkspaceTab) => {
    setRequestedTab(tab);
    setExplicitRouteAttempt(false);
    if (typeof window !== 'undefined' && window.location.hash !== `#${tab}`) {
      window.history.replaceState(null, '', `#${tab}`);
    }
  };

  // 3. Cursor-paginated Sales Orders (only loaded on Sales Order tab)
  const shouldLoadOrders =
    isWorkspaceReady &&
    !deniedRequestedTab &&
    Boolean(firebaseUser) &&
    permissions.salesOrder &&
    effectiveTab === 'orders';

  const fetchOrdersPage = useCallback(
    async (mode: 'initial' | 'more') => {
      if (!firebaseUser || !shouldLoadOrders) return;
      if (mode === 'more' && (!ordersCursorRef.current || loadingMoreOrders)) return;

      if (mode === 'initial') {
        setOrdersLoading(true);
        ordersCursorRef.current = null;
      } else {
        setLoadingMoreOrders(true);
      }

      try {
        const scopeConstraints: QueryConstraint[] = isSuperAdmin
          ? []
          : [where('createdBy', '==', firebaseUser.uid)];
        const baseConstraints: QueryConstraint[] = [
          ...scopeConstraints,
          orderBy('createdAt', 'desc'),
          orderBy(documentId(), 'desc'),
          ...(mode === 'more' && ordersCursorRef.current
            ? [startAfter(ordersCursorRef.current)]
            : []),
          limit(ORDERS_PAGE_SIZE),
        ];

        const [snap, countSnap] = await Promise.all([
          getDocs(query(collection(db, 'orders'), ...baseConstraints)),
          mode === 'initial'
            ? getCountFromServer(query(collection(db, 'orders'), ...scopeConstraints)).catch(() => null)
            : Promise.resolve(null),
        ]);

        const pageDocs = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<OrderRecord, 'id'>),
        }));

        ordersCursorRef.current = snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null;
        setHasMoreOrders(snap.docs.length === ORDERS_PAGE_SIZE);
        if (countSnap) {
          setOrdersTotalCount(countSnap.data().count);
        }

        setOrders((prev) => {
          if (mode === 'initial') return pageDocs;
          const seen = new Set(prev.map((o) => o.id));
          return [...prev, ...pageDocs.filter((o) => !seen.has(o.id))];
        });
      } catch (err) {
        try {
          handleFirestoreError(err, OperationType.LIST, 'orders');
        } catch (wrapped) {
          setRuntimeError(extractErrorMessage(wrapped, 'Failed to load orders.'));
        }
      } finally {
        setOrdersLoading(false);
        setLoadingMoreOrders(false);
      }
    },
    [firebaseUser, shouldLoadOrders, isSuperAdmin, loadingMoreOrders]
  );

  useEffect(() => {
    if (!shouldLoadOrders) {
      setOrders([]);
      setOrdersLoading(false);
      setHasMoreOrders(false);
      setOrdersTotalCount(null);
      ordersCursorRef.current = null;
      return;
    }
    void fetchOrdersPage('initial');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shouldLoadOrders, firebaseUser?.uid, isSuperAdmin]);

  // 4. Cursor-paginated Users directory (Super User only, loaded on Users or Orders tab)
  const shouldLoadUsers =
    isWorkspaceReady &&
    !deniedRequestedTab &&
    isSuperAdmin &&
    (effectiveTab === 'users' || effectiveTab === 'orders');

  const fetchUsersPage = useCallback(
    async (mode: 'initial' | 'more') => {
      if (!shouldLoadUsers) return;
      if (mode === 'more' && (!usersCursorRef.current || loadingMoreUsers)) return;

      if (mode === 'initial') {
        setUsersLoading(true);
        usersCursorRef.current = null;
      } else {
        setLoadingMoreUsers(true);
      }

      try {
        const q = query(
          collection(db, 'users'),
          orderBy('createdAt', 'desc'),
          orderBy(documentId(), 'desc'),
          ...(mode === 'more' && usersCursorRef.current
            ? [startAfter(usersCursorRef.current)]
            : []),
          limit(USERS_PAGE_SIZE)
        );
        const [snap, countSnap] = await Promise.all([
          getDocs(q),
          mode === 'initial'
            ? getCountFromServer(collection(db, 'users')).catch(() => null)
            : Promise.resolve(null),
        ]);

        const pageDocs = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<UserAccount, 'id'>),
        }));
        usersCursorRef.current = snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null;
        setHasMoreUsers(snap.docs.length === USERS_PAGE_SIZE);
        if (countSnap) {
          setUsersTotalCount(countSnap.data().count);
        }

        setTeamUsers((prev) => {
          if (mode === 'initial') return pageDocs;
          const seen = new Set(prev.map((u) => u.id));
          return [...prev, ...pageDocs.filter((u) => !seen.has(u.id))];
        });
      } catch (err) {
        try {
          handleFirestoreError(err, OperationType.LIST, 'users');
        } catch (wrapped) {
          setRuntimeError(extractErrorMessage(wrapped, 'Failed to load user directory.'));
        }
      } finally {
        setUsersLoading(false);
        setLoadingMoreUsers(false);
      }
    },
    [shouldLoadUsers, loadingMoreUsers]
  );

  useEffect(() => {
    if (!shouldLoadUsers) {
      setTeamUsers([]);
      setUsersLoading(false);
      setHasMoreUsers(false);
      setUsersTotalCount(null);
      usersCursorRef.current = null;
      return;
    }
    void fetchUsersPage('initial');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shouldLoadUsers]);

  // 5. Cursor-paginated Audit Logs (loaded only on Audit Trail or Super User Console tab)
  const shouldLoadAuditLogs =
    isWorkspaceReady &&
    !deniedRequestedTab &&
    Boolean(firebaseUser) &&
    (effectiveTab === 'audit' || (isSuperAdmin && effectiveTab === 'users'));

  const fetchAuditLogsPage = useCallback(
    async (mode: 'initial' | 'more') => {
      if (!firebaseUser || !shouldLoadAuditLogs) return;
      if (mode === 'more' && (!auditCursorRef.current || loadingMoreAuditLogs)) return;

      if (mode === 'initial') {
        setLogsLoading(true);
        auditCursorRef.current = null;
      } else {
        setLoadingMoreAuditLogs(true);
      }

      try {
        const scopeConstraints: QueryConstraint[] = isSuperAdmin
          ? []
          : [where('actorUid', '==', firebaseUser.uid)];
        const q = query(
          collection(db, 'auditLogs'),
          ...scopeConstraints,
          orderBy('createdAt', 'desc'),
          orderBy(documentId(), 'desc'),
          ...(mode === 'more' && auditCursorRef.current
            ? [startAfter(auditCursorRef.current)]
            : []),
          limit(AUDIT_PAGE_SIZE)
        );
        const snap = await getDocs(q);
        const pageDocs = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<AuditLogRecord, 'id'>),
        }));
        auditCursorRef.current = snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null;
        setHasMoreAuditLogs(snap.docs.length === AUDIT_PAGE_SIZE);

        setAuditLogs((prev) => {
          if (mode === 'initial') return pageDocs;
          const seen = new Set(prev.map((l) => l.id));
          return [...prev, ...pageDocs.filter((l) => !seen.has(l.id))];
        });
      } catch (err) {
        try {
          handleFirestoreError(err, OperationType.LIST, 'auditLogs');
        } catch (wrapped) {
          setRuntimeError(extractErrorMessage(wrapped, 'Failed to load audit logs.'));
        }
      } finally {
        setLogsLoading(false);
        setLoadingMoreAuditLogs(false);
      }
    },
    [firebaseUser, shouldLoadAuditLogs, isSuperAdmin, loadingMoreAuditLogs]
  );

  useEffect(() => {
    if (!shouldLoadAuditLogs) {
      setAuditLogs([]);
      setLogsLoading(false);
      setHasMoreAuditLogs(false);
      auditCursorRef.current = null;
      return;
    }
    void fetchAuditLogsPage('initial');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shouldLoadAuditLogs, firebaseUser?.uid, isSuperAdmin]);

  // 6. Bounded one-time lookup catalogs ONLY on tabs that require dropdown lookups (Sales Order / Stock).
  // Item Master & Customer Master screens use cursor-paginated WhatsApp-style lazy loading directly.
  const needsItemLookupCatalog =
    isWorkspaceReady &&
    !deniedRequestedTab &&
    (effectiveTab === 'orders' || effectiveTab === 'stock' || effectiveTab === 'portal') &&
    (permissions.itemMaster ||
      permissions.salesOrder ||
      permissions.stockAccess ||
      permissions.customerPortalAdmin);

  const loadItemLookupCatalogs = useCallback(async () => {
    if (!needsItemLookupCatalog) {
      setItemsCatalog([]);
      setItemsLoading(false);
      setConversionsCatalog([]);
      return;
    }

    setItemsLoading(true);
    try {
      const [itemsSnap, convSnap] = await Promise.all([
        getDocs(
          query(
            collection(db, 'itemMaster'),
            where('itemCode', '>=', ''),
            orderBy('itemCode', 'asc'),
            limit(CATALOG_FETCH_LIMIT)
          )
        ),
        getDocs(
          query(
            collection(db, 'itemCodeConversions'),
            where('otherItemCode', '>=', ''),
            orderBy('otherItemCode', 'asc'),
            limit(CATALOG_FETCH_LIMIT)
          )
        ),
      ]);
      setItemsCatalog(
        itemsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<ItemMasterRecord, 'id'>) }))
      );
      setConversionsCatalog(
        convSnap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<ItemCodeConversionRecord, 'id'>),
        }))
      );
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.LIST, 'itemMaster');
      } catch (wrapped) {
        setRuntimeError(extractErrorMessage(wrapped, 'Failed to load Item Master lookups.'));
      }
    } finally {
      setItemsLoading(false);
    }
  }, [needsItemLookupCatalog]);

  useEffect(() => {
    void loadItemLookupCatalogs();
  }, [loadItemLookupCatalogs]);

  const needsCustomerLookupCatalog =
    isWorkspaceReady &&
    !deniedRequestedTab &&
    Boolean(firebaseUser) &&
    effectiveTab === 'orders' &&
    (permissions.customerMaster || permissions.salesOrder);

  const loadCustomerLookupCatalog = useCallback(async () => {
    if (!needsCustomerLookupCatalog || !firebaseUser) {
      setCustomersCatalog([]);
      setCustomersLoading(false);
      return;
    }

    setCustomersLoading(true);
    try {
      const scopeConstraints: QueryConstraint[] = isSuperAdmin
        ? []
        : [where('createdBy', '==', firebaseUser.uid)];
      const snap = await getDocs(
        query(
          collection(db, 'customerMaster'),
          where('customerCode', '>=', ''),
          ...scopeConstraints,
          orderBy('customerCode', 'asc'),
          limit(CATALOG_FETCH_LIMIT)
        )
      );
      setCustomersCatalog(
        snap.docs
          .map((d) =>
            normalizeCustomerRecord({
              id: d.id,
              ...(d.data() as Partial<CustomerMasterRecord>),
            })
          )
          .sort((a, b) => a.dealerName.localeCompare(b.dealerName))
      );
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.LIST, 'customerMaster');
      } catch (wrapped) {
        setRuntimeError(extractErrorMessage(wrapped, 'Failed to load Customer Master.'));
      }
    } finally {
      setCustomersLoading(false);
    }
  }, [needsCustomerLookupCatalog, firebaseUser, isSuperAdmin]);

  useEffect(() => {
    void loadCustomerLookupCatalog();
  }, [loadCustomerLookupCatalog]);

  // 7. Bounded one-time Stock Balances & Grade Stock Items on Sales Order, Stock Management, or Customer Portal tabs
  const needsStockBalances =
    isWorkspaceReady &&
    !deniedRequestedTab &&
    (effectiveTab === 'orders' || effectiveTab === 'stock' || effectiveTab === 'portal') &&
    (permissions.salesOrder || permissions.stockAccess || permissions.customerPortalAdmin);

  const loadStockCatalogs = useCallback(async () => {
    if (!needsStockBalances) {
      setStockBalances([]);
      setStockBalancesLoading(false);
      setStockItems([]);
      setStockItemsLoading(false);
      return;
    }

    setStockBalancesLoading(true);
    setStockItemsLoading(true);
    try {
      const [balSnap, itemsSnap] = await Promise.all([
        getDocs(
          query(
            collection(db, 'stockBalances'),
            where('itemCode', '>=', ''),
            orderBy('itemCode', 'asc'),
            limit(CATALOG_FETCH_LIMIT)
          )
        ),
        getDocs(
          query(
            collection(db, 'stockItems'),
            where('normalizedName', '>=', ''),
            orderBy('normalizedName', 'asc'),
            limit(CATALOG_FETCH_LIMIT)
          )
        ),
      ]);
      setStockBalances(
        balSnap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<StockBalanceRecord, 'id'>),
        }))
      );
      setStockItems(
        itemsSnap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<StockItemRecord, 'id'>),
        }))
      );
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.LIST, 'stockBalances');
      } catch (wrapped) {
        setRuntimeError(extractErrorMessage(wrapped, 'Failed to load Stock data.'));
      }
    } finally {
      setStockBalancesLoading(false);
      setStockItemsLoading(false);
    }
  }, [needsStockBalances]);

  useEffect(() => {
    void loadStockCatalogs();
  }, [loadStockCatalogs]);

  // Auto-sync loaded master catalogs & reference stock to the Customer Portal backend
  useEffect(() => {
    if (!isWorkspaceReady || !firebaseUser || !permissions.customerPortalAdmin) return;
    if (
      itemsCatalog.length === 0 &&
      customersCatalog.length === 0 &&
      conversionsCatalog.length === 0 &&
      stockBalances.length === 0
    ) {
      return;
    }
    const sig = [
      customersCatalog.length,
      customersCatalog[0]?.dealerId || '',
      customersCatalog[customersCatalog.length - 1]?.dealerId || '',
      itemsCatalog.length,
      itemsCatalog[0]?.itemCode || '',
      itemsCatalog[itemsCatalog.length - 1]?.itemCode || '',
      conversionsCatalog.length,
      stockBalances.length,
      stockBalances[0]?.availableStock ?? '',
    ].join('|');
    if (lastMasterSyncSigRef.current === sig) return;
    lastMasterSyncSigRef.current = sig;

    let cancelled = false;
    void (async () => {
      try {
        const idToken = await firebaseUser.getIdToken();
        if (cancelled) return;
        await portalSyncMasters(idToken, {
          customers: customersCatalog.length > 0 ? customersCatalog : undefined,
          items: itemsCatalog.length > 0 ? itemsCatalog : undefined,
          conversions: conversionsCatalog.length > 0 ? conversionsCatalog : undefined,
          stock:
            stockBalances.length > 0
              ? stockBalances.map((s) => ({
                  itemCode: s.itemCode,
                  availableStock: s.availableStock,
                  stockDate: s.lastUpdatedDate,
                }))
              : undefined,
        });
      } catch {
        // Non-blocking background sync; staff can also trigger "Sync Masters Now" in Customer Portal tab
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    isWorkspaceReady,
    firebaseUser,
    permissions.customerPortalAdmin,
    customersCatalog,
    itemsCatalog,
    conversionsCatalog,
    stockBalances,
  ]);

  if (urlActivationToken) {
    return (
      <div className="min-h-screen uconnect-canvas flex items-center justify-center p-5 sm:p-8">
        <div className="w-full max-w-xl glass-panel rounded-3xl p-6 sm:p-8">
          <CustomerActivationWizard
            token={urlActivationToken}
            onAuthenticated={(session) => {
              setUrlActivationToken(null);
              if (typeof window !== 'undefined') {
                window.history.replaceState(null, '', `${window.location.pathname}#customer-portal`);
              }
              setCustomerSession(session);
            }}
            onBackToLogin={() => {
              setUrlActivationToken(null);
              if (typeof window !== 'undefined') {
                window.history.replaceState(null, '', `${window.location.pathname}#customer-portal`);
              }
            }}
          />
        </div>
      </div>
    );
  }

  if (customerSession) {
    return (
      <CustomerPortalWorkspace
        session={customerSession}
        onSessionUpdate={setCustomerSession}
      />
    );
  }

  if (!isWorkspaceReady || !userProfile) {
    return (
      <AuthGate
        firebaseUser={firebaseUser}
        userProfile={userProfile}
        authLoading={authLoading}
        profileLoading={profileLoading}
        onProfileReady={() => setRequestedTab(null)}
        onCustomerAuthenticated={(session) => setCustomerSession(session)}
      />
    );
  }

  // Super User Customer View / Test Mode (keeps Firebase staff session active underneath)
  if (superUserTestSession && isSuperAdmin && firebaseUser) {
    const handleSwitchTestCustomer = async (nextCode: string) => {
      if (!nextCode || nextCode === superUserTestSession.customer.customerCode) return;
      setSwitchingTestCustomer(true);
      try {
        const prevToken = superUserTestSession.sessionToken;
        const prevCode = superUserTestSession.customer.customerCode;
        const idToken = await firebaseUser.getIdToken();
        const nextSession = await portalStartTestMode(idToken, nextCode, prevCode);
        void portalLogoutCustomer(prevToken);
        setSuperUserTestSession(nextSession);
      } catch (err) {
        setRuntimeError(extractErrorMessage(err, 'Unable to switch customer in Test Mode.'));
      } finally {
        setSwitchingTestCustomer(false);
      }
    };

    const handleExitTestMode = async () => {
      const prevToken = superUserTestSession.sessionToken;
      setSuperUserTestSession(null);
      navigateToTab('portal');
      await portalLogoutCustomer(prevToken);
    };

    return (
      <CustomerPortalWorkspace
        session={superUserTestSession}
        onSessionUpdate={(next) => {
          if (!next) void handleExitTestMode();
          else setSuperUserTestSession(next);
        }}
        testModeCustomers={testModeCustomers}
        switchingTestCustomer={switchingTestCustomer}
        onSwitchTestCustomer={handleSwitchTestCustomer}
        onExitTestMode={handleExitTestMode}
      />
    );
  }

  const breadcrumbLabel = deniedRequestedTab
    ? 'Security / Access Denied'
    : effectiveTab === 'orders'
      ? 'Workspace / Sales Order'
      : effectiveTab === 'portal'
        ? 'Portal / Customer Portal Management'
        : effectiveTab === 'stock'
          ? 'Inventory / Stock Management'
          : effectiveTab === 'items'
            ? 'Master Data / Item Master'
            : effectiveTab === 'customers'
              ? 'Master Data / Customer Master'
              : effectiveTab === 'users'
                ? 'Governance / Super User Console'
                : 'Security / Audit Trail';

  const navItems: {
    id: WorkspaceTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    visible: boolean;
  }[] = [
    { id: 'orders', label: 'Sales Order', icon: ClipboardList, visible: permissions.salesOrder },
    { id: 'portal', label: 'Customer Portal', icon: Globe, visible: permissions.customerPortalAdmin },
    { id: 'stock', label: 'Stock Management', icon: Boxes, visible: permissions.stockAccess },
    { id: 'items', label: 'Item Master', icon: Package, visible: permissions.itemMaster },
    { id: 'customers', label: 'Customer Master', icon: Building2, visible: permissions.customerMaster },
    { id: 'users', label: 'User Governance', icon: Shield, visible: isSuperAdmin },
    { id: 'audit', label: 'Audit Trail', icon: History, visible: true },
  ];

  const canCreateOrder = permissions.salesOrderWrite;

  return (
    <div className="min-h-screen uconnect-canvas flex flex-col text-slate-900 overflow-x-clip">
      {/* Ambient botanical emerald, electric lime & chartreuse glow behind frosted glass surfaces */}
      <div aria-hidden="true" className="pointer-events-none fixed inset-0 overflow-hidden -z-10">
        <div className="ambient-aura-emerald w-[460px] h-[460px] rounded-full absolute -top-32 right-[6%] blur-3xl opacity-75" />
        <div className="ambient-aura-lime w-[420px] h-[420px] rounded-full absolute top-[26%] -left-28 blur-3xl opacity-65" />
        <div className="ambient-aura-sunshine w-[480px] h-[480px] rounded-full absolute -bottom-36 right-[22%] blur-3xl opacity-70" />
      </div>

      {/* Unified Two-Row Frosted Glass Top Navigation Header */}
      <header className="sticky top-0 z-40 glass-header shrink-0">
        {/* Row 1: Brand Lockup, Context & Account / Primary Action */}
        <div
          className={`px-3 sm:px-5 ${viewport.isTabletLandscape ? 'h-12' : 'h-14'} border-b border-slate-200/60 flex items-center justify-between gap-2 sm:gap-4 min-w-0`}
        >
          <div className="flex items-center gap-2 sm:gap-3 min-w-0">
            <LogoMark size="sm" />
            <div className="flex items-baseline gap-2 min-w-0">
              <span className="font-display text-base font-bold tracking-tight text-slate-900 whitespace-nowrap">
                U<span className="text-blue-700">Connect</span>
              </span>
              <span className="hidden sm:inline text-xs text-slate-500 whitespace-nowrap">
                {COMPANY_NAME}
              </span>
            </div>
            <span className="hidden md:block h-4 w-px bg-slate-300/70 shrink-0" aria-hidden="true" />
            <h1 className="hidden md:block text-xs font-medium text-slate-600 truncate">
              {breadcrumbLabel}
            </h1>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <div className="hidden lg:flex items-center gap-2 text-xs text-slate-600 pr-2.5 border-r border-slate-300/70">
              <span className="font-medium text-slate-900 truncate max-w-[160px]">
                {userProfile.displayName}
              </span>
              <span aria-hidden="true">·</span>
              <span className="whitespace-nowrap">
                {isSuperAdmin ? 'Super User' : formatRoleLabel(userProfile.role)}
              </span>
            </div>

            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              title="Account Settings"
              className="px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white/75 border border-white/90 ring-1 ring-slate-200/70 rounded-lg hover:bg-white transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 backdrop-blur-sm"
            >
              <Settings className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Settings</span>
            </button>

            <button
              type="button"
              onClick={() => void signOut(auth)}
              title="Sign Out"
              aria-label="Sign Out"
              className="px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white/75 border border-white/90 ring-1 ring-slate-200/70 rounded-lg hover:bg-white transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 backdrop-blur-sm"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span className="hidden xl:inline">Sign Out</span>
            </button>

            {!deniedRequestedTab && effectiveTab === 'orders' && canCreateOrder ? (
              <CreateOrderMenuButton
                label="New Sales Order"
                align="right"
                onSelectSeries={(series) =>
                  setCreateOrderTrigger((prev) => ({ nonce: prev.nonce + 1, series }))
                }
              />
            ) : permissions.salesOrder && (deniedRequestedTab !== null || effectiveTab !== 'orders') ? (
              <button
                type="button"
                onClick={() => navigateToTab('orders')}
                className="px-3.5 py-1.5 text-xs font-medium text-slate-800 bg-white/80 border border-slate-300/80 rounded-lg hover:bg-white transition-colors whitespace-nowrap shrink-0"
              >
                View Sales Orders
              </button>
            ) : null}
          </div>
        </div>

        {/* Row 2: Horizontal Navigation Tabs under Logo */}
        <nav
          aria-label="Workspace modules"
          className="px-3 sm:px-5 flex items-center gap-0.5 sm:gap-1 overflow-x-auto no-scrollbar"
        >
          {navItems
            .filter((item) => item.visible)
            .map((item) => {
              const Icon = item.icon;
              const active = !deniedRequestedTab && effectiveTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => navigateToTab(item.id)}
                  className={`px-2.5 sm:px-3 ${viewport.isTabletLandscape ? 'py-2' : 'py-2.5'} text-xs sm:text-sm font-medium inline-flex items-center gap-1.5 sm:gap-2 border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'border-blue-600 text-blue-800 font-semibold'
                      : 'border-transparent text-slate-600 hover:text-slate-900 hover:border-blue-300/80'
                  }`}
                >
                  <Icon className={`w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0 ${active ? 'text-blue-600' : ''}`} />
                  <span>{item.label}</span>
                </button>
              );
            })}
        </nav>
      </header>

      {/* Full-Width Responsive Main Workspace */}
      <main
        className={`flex-1 w-full min-w-0 px-3 sm:px-5 ${viewport.isTabletLandscape ? 'py-3.5 space-y-3.5' : 'py-5 space-y-5'}`}
      >
          {runtimeError && (
            <div className="p-3.5 rounded-lg bg-red-50 border border-red-200 flex items-center justify-between gap-4 text-xs text-red-700">
              <span className="break-all">{runtimeError}</span>
              <button
                type="button"
                onClick={() => setRuntimeError(null)}
                className="font-medium hover:text-red-900 whitespace-nowrap shrink-0"
              >
                Dismiss
              </button>
            </div>
          )}

          {deniedRequestedTab ? (
            <div className="bg-white border border-red-200 rounded-xl p-8 max-w-xl mx-auto text-center space-y-4">
              <div className="w-12 h-12 rounded-full bg-red-50 text-red-700 flex items-center justify-center mx-auto">
                <Shield className="w-6 h-6" />
              </div>
              <div className="space-y-1.5">
                <h2 className="text-lg font-semibold text-slate-900">Access Restricted</h2>
                <p className="text-sm text-slate-600">
                  Your account ({formatRoleLabel(userProfile.role)}) does not have permission to access the{' '}
                  <span className="font-semibold text-slate-900">
                    {deniedRequestedTab === 'orders'
                      ? 'Sales Order'
                      : deniedRequestedTab === 'portal'
                        ? 'Customer Portal'
                        : deniedRequestedTab === 'stock'
                          ? 'Stock Management'
                          : deniedRequestedTab === 'items'
                            ? 'Item Master'
                            : deniedRequestedTab === 'customers'
                              ? 'Customer Master'
                              : 'User Governance'}
                  </span>{' '}
                  module. Contact the Super User ({SUPER_ADMIN_EMAIL}) to request authorization.
                </p>
              </div>
              <div className="pt-2">
                <button
                  type="button"
                  onClick={() => navigateToTab(defaultAllowedTab)}
                  className="px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors"
                >
                  Return to Authorized Workspace
                </button>
              </div>
            </div>
          ) : (
            <>
              {effectiveTab === 'orders' && permissions.salesOrder && (
                <OrdersView
                  orders={orders}
                  ordersLoading={ordersLoading}
                  ordersTotalCount={ordersTotalCount}
                  hasMoreOrders={hasMoreOrders}
                  loadingMoreOrders={loadingMoreOrders}
                  onLoadMoreOrders={() => void fetchOrdersPage('more')}
                  onRefreshOrders={() => void fetchOrdersPage('initial')}
                  onRefreshCatalogs={() => void loadItemLookupCatalogs()}
                  userProfile={userProfile}
                  isSuperAdmin={isSuperAdmin}
                  teamUsers={teamUsers}
                  itemsCatalog={itemsCatalog}
                  customersCatalog={customersCatalog}
                  conversionsCatalog={conversionsCatalog}
                  stockBalances={stockBalances}
                  stockItems={stockItems}
                  externalCreateTrigger={createOrderTrigger}
                />
              )}

              {effectiveTab === 'portal' && permissions.customerPortalAdmin && firebaseUser && (
                <CustomerPortalAdminView
                  firebaseUser={firebaseUser}
                  userProfile={userProfile}
                  isSuperAdmin={isSuperAdmin}
                  stockBalances={stockBalances}
                  onOpenSalesOrder={(series) => {
                    navigateToTab('orders');
                    setCreateOrderTrigger((prev) => ({ nonce: prev.nonce + 1, series }));
                  }}
                  onEnterTestMode={(session, options) => {
                    setTestModeCustomers(options);
                    setSuperUserTestSession(session);
                  }}
                />
              )}

              {effectiveTab === 'stock' && permissions.stockAccess && (
                <StockManagementView
                  userProfile={userProfile}
                  isSuperAdmin={isSuperAdmin}
                  canManageStock={permissions.stockManage}
                  itemsCatalog={itemsCatalog}
                  itemsLoading={itemsLoading}
                  conversionsCatalog={conversionsCatalog}
                  stockBalances={stockBalances}
                  stockBalancesLoading={stockBalancesLoading}
                  stockItems={stockItems}
                  stockItemsLoading={stockItemsLoading}
                  onRefreshStock={() => void loadStockCatalogs()}
                />
              )}

              {effectiveTab === 'items' && permissions.itemMaster && (
                <ItemMasterView
                  userProfile={userProfile}
                  isSuperAdmin={isSuperAdmin}
                />
              )}

              {effectiveTab === 'customers' && permissions.customerMaster && (
                <CustomerMasterView
                  userProfile={userProfile}
                  isSuperAdmin={isSuperAdmin}
                />
              )}

              {effectiveTab === 'users' && isSuperAdmin && (
                <SuperUserConsole
                  users={teamUsers}
                  usersLoading={usersLoading}
                  usersTotalCount={usersTotalCount}
                  hasMoreUsers={hasMoreUsers}
                  loadingMoreUsers={loadingMoreUsers}
                  onLoadMoreUsers={() => void fetchUsersPage('more')}
                  onRefreshUsers={() => {
                    void fetchUsersPage('initial');
                    void fetchAuditLogsPage('initial');
                  }}
                  currentUser={userProfile}
                  auditLogs={auditLogs}
                />
              )}

              {effectiveTab === 'audit' && (
                <AuditLogsView
                  logs={auditLogs}
                  loading={logsLoading}
                  isSuperAdmin={isSuperAdmin}
                  hasMore={hasMoreAuditLogs}
                  loadingMore={loadingMoreAuditLogs}
                  onLoadMore={() => void fetchAuditLogsPage('more')}
                  onRefresh={() => void fetchAuditLogsPage('initial')}
                />
              )}
            </>
          )}
        </main>

      {settingsOpen && (
        <AccountSettingsModal
          userProfile={userProfile}
          onClose={() => setSettingsOpen(false)}
        />
      )}
    </div>
  );
}
