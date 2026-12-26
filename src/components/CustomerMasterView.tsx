import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  collection,
  doc,
  documentId,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  where,
  writeBatch,
  type QueryConstraint,
} from '../lib/awsDbClient';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Eye,
  FileSpreadsheet,
  History,
  Loader2,
  Lock,
  Pencil,
  Plus,
  Power,
  RotateCcw,
  Search,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import { useLazyMasterList } from '../hooks/useLazyMasterList';
import { useViewport } from '../hooks/useViewport';
import { buildAuditPayload, createUniqueAuditLogId } from '../lib/audit';
import {
  buildCustomerTemplateExcelBuffer,
  generateCustomerImportRefNumber,
  parseCustomerImportFile,
  type ParsedCustomerImportRow,
} from '../lib/customerImport';
import { auth, db, handleFirestoreError, OperationType } from '../lib/firebase';
import { canAccessCustomerMasterModule } from '../lib/permissions';
import { portalFetchCustomerProfile, portalSyncMasters } from '../lib/portalApi';
import { CustomerPortalProfilePanel } from './CustomerPortalProfilePanel';
import {
  diffCustomerFields,
  formatTimestamp,
  normalizeCustomerRecord,
  sanitizeCode,
  todayIsoDate,
  validateAndSanitizeCustomerMaster,
} from '../lib/validation';
import {
  REGION_CODES,
  SUPER_ADMIN_EMAIL,
  type AuditLogRecord,
  type CustomerImportHistoryRecord,
  type CustomerMasterRecord,
  type CustomerPortalAccount,
  type UserAccount,
} from '../types';

interface CustomerMasterViewProps {
  userProfile: UserAccount;
  isSuperAdmin: boolean;
}

const SAMPLE_DEALERS = [
  {
    dealerId: 'DLR-WEST-001',
    dealerName: 'Metro Facade & Glazing Systems Pvt Ltd',
    region: 'West',
    mc: 'MC-A',
    asm: 'Rajesh Sharma',
    cluster: 'Pune Metro',
    email: 'procurement@metrofacade.com',
    phone: '+91 98201 44510',
    address: 'Plot 18, Industrial Estate Phase II, Pune 411018',
    taxId: '27AAACM4412K1Z9',
  },
  {
    dealerId: 'DLR-SOUTH-002',
    dealerName: 'Skyline Architectural Builders',
    region: 'South',
    mc: 'MC-B',
    asm: 'Anitha Nair',
    cluster: 'Bengaluru East',
    email: 'orders@skylinebuilders.in',
    phone: '+91 98450 22911',
    address: '42 Outer Ring Road, Whitefield, Bengaluru 560066',
    taxId: '29AABCS9910E1Z2',
  },
];

function triggerDownload(buffer: ArrayBuffer, filename: string) {
  const blob = new Blob([buffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

export const CustomerMasterView: React.FC<CustomerMasterViewProps> = ({
  userProfile,
  isSuperAdmin,
}) => {
  const viewport = useViewport();
  // Search & 4-axis Filtering
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [regionFilter, setRegionFilter] = useState('all');
  const [asmFilter, setAsmFilter] = useState('all');
  const [clusterFilter, setClusterFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'inactive'>('all');

  // Accumulated filter options discovered from loaded pages (no full-collection download on mount)
  const [discoveredRegions, setDiscoveredRegions] = useState<string[]>([]);
  const [discoveredAsms, setDiscoveredAsms] = useState<string[]>([]);
  const [discoveredClusters, setDiscoveredClusters] = useState<string[]>([]);

  // Create / Edit Modal State
  const [modalOpen, setModalOpen] = useState(false);
  const [editingCustomer, setEditingCustomer] = useState<CustomerMasterRecord | null>(null);
  const [saving, setSaving] = useState(false);
  const [seeding, setSeeding] = useState(false);
  const [statusBusyId, setStatusBusyId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionBanner, setActionBanner] = useState<string | null>(null);

  // 11 Customer Master Fields + Authorization Flags
  const [dealerId, setDealerId] = useState('');
  const [dealerName, setDealerName] = useState('');
  const [businessName, setBusinessName] = useState('');
  const [region, setRegion] = useState('');
  const [mc, setMc] = useState('');
  const [asm, setAsm] = useState('');
  const [cluster, setCluster] = useState('');
  const [isActive, setIsActive] = useState(true);
  const [createdDate, setCreatedDate] = useState(todayIsoDate());
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [address, setAddress] = useState('');
  const [taxId, setTaxId] = useState('');
  const [assignedSalesExecName, setAssignedSalesExecName] = useState('');
  const [assignedSalesExecEmail, setAssignedSalesExecEmail] = useState('');
  const [emailAuthorized, setEmailAuthorized] = useState(false);
  const [phoneAuthorized, setPhoneAuthorized] = useState(false);
  const [customerLoginStatus, setCustomerLoginStatus] = useState<'active' | 'inactive'>('inactive');

  // Individual Customer Profile & History Drawer State
  const [profileDealer, setProfileDealer] = useState<CustomerMasterRecord | null>(null);
  const [profileHistory, setProfileHistory] = useState<AuditLogRecord[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [portalProfile, setPortalProfile] = useState<CustomerPortalAccount | null>(null);
  const [portalProfileLoading, setPortalProfileLoading] = useState(false);
  const [portalProfileError, setPortalProfileError] = useState<string | null>(null);

  // Excel Import Modal State
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [importFileName, setImportFileName] = useState('');
  const [importRows, setImportRows] = useState<ParsedCustomerImportRow[]>([]);
  const [importFatalError, setImportFatalError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Import History State
  const [importHistory, setImportHistory] = useState<CustomerImportHistoryRecord[]>([]);
  const [importHistoryLoading, setImportHistoryLoading] = useState(false);
  const [selectedImportHistory, setSelectedImportHistory] =
    useState<CustomerImportHistoryRecord | null>(null);

  // Three-Tier Access Check: Super User, Master User (unless revoked), or Authorized User
  const canEditCustomers = canAccessCustomerMasterModule(userProfile, isSuperAdmin);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(searchQuery.trim()), 260);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  const mapCustomerDoc = useCallback(
    (id: string, data: Record<string, unknown>): CustomerMasterRecord =>
      normalizeCustomerRecord({ id, ...(data as Partial<CustomerMasterRecord>) }),
    []
  );

  const countBaseFilters = useMemo<QueryConstraint[]>(() => {
    return isSuperAdmin ? [] : [where('createdBy', '==', userProfile.uid)];
  }, [isSuperAdmin, userProfile.uid]);

  const serverFilters = useMemo<QueryConstraint[]>(() => {
    const list: QueryConstraint[] = [...countBaseFilters];
    if (statusFilter === 'active') list.push(where('isActive', '==', true));
    if (statusFilter === 'inactive') list.push(where('isActive', '==', false));
    if (regionFilter !== 'all') list.push(where('region', '==', regionFilter));
    return list;
  }, [countBaseFilters, statusFilter, regionFilter]);

  const hasClientFilter = Boolean(debouncedSearch) || asmFilter !== 'all' || clusterFilter !== 'all';

  const clientPredicate = useCallback(
    (c: CustomerMasterRecord) => {
      if (asmFilter !== 'all' && c.asm !== asmFilter) return false;
      if (clusterFilter !== 'all' && c.cluster !== clusterFilter) return false;
      if (!debouncedSearch) return true;
      const q = debouncedSearch.toLowerCase();
      return (
        c.dealerId.toLowerCase().includes(q) ||
        c.dealerName.toLowerCase().includes(q)
      );
    },
    [debouncedSearch, asmFilter, clusterFilter]
  );

  const {
    records: filtered,
    loading,
    loadingMore,
    hasMore,
    error: listError,
    totalCount,
    activeCount,
    loadMore,
    refresh,
    refreshCounts,
    upsertLocal,
    sentinelRef,
  } = useLazyMasterList<CustomerMasterRecord>({
    collectionName: 'customerMaster',
    codeField: 'customerCode',
    serverFilters,
    countBaseFilters,
    countScopeKey: isSuperAdmin ? 'all' : userProfile.uid,
    clientPredicate,
    mapDoc: mapCustomerDoc,
    hasClientFilter,
    initialBatchSize: viewport.initialBatchSize,
    pageBatchSize: viewport.pageBatchSize,
    enabled: true,
    filterKey: `${isSuperAdmin ? 'all' : userProfile.uid}|${regionFilter}|${asmFilter}|${clusterFilter}|${statusFilter}|${debouncedSearch.toLowerCase()}`,
    activeCountField: 'isActive',
  });

  // Merge unique Region / ASM / Cluster values from loaded batches without eager full download
  useEffect(() => {
    if (filtered.length === 0) return;
    setDiscoveredRegions((prev) =>
      Array.from(new Set([...prev, ...filtered.map((c) => c.region).filter(Boolean)])).sort()
    );
    setDiscoveredAsms((prev) =>
      Array.from(new Set([...prev, ...filtered.map((c) => c.asm).filter(Boolean)])).sort()
    );
    setDiscoveredClusters((prev) =>
      Array.from(new Set([...prev, ...filtered.map((c) => c.cluster).filter(Boolean)])).sort()
    );
  }, [filtered]);

  const loadImportHistory = useCallback(async () => {
    if (!canEditCustomers) {
      setImportHistory([]);
      setImportHistoryLoading(false);
      return;
    }

    setImportHistoryLoading(true);
    try {
      const scopeConstraints: QueryConstraint[] = isSuperAdmin
        ? []
        : [where('importedByUid', '==', userProfile.uid)];
      const snap = await getDocs(
        query(
          collection(db, 'customerImportHistory'),
          ...scopeConstraints,
          orderBy('createdAt', 'desc'),
          orderBy(documentId(), 'desc'),
          limit(25)
        )
      );
      setImportHistory(
        snap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<CustomerImportHistoryRecord, 'id'>),
        }))
      );
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.LIST, 'customerImportHistory');
      } catch {
        setImportHistory([]);
      }
    } finally {
      setImportHistoryLoading(false);
    }
  }, [canEditCustomers, isSuperAdmin, userProfile.uid]);

  useEffect(() => {
    void loadImportHistory();
  }, [loadImportHistory]);

  const filterOptions = useMemo(
    () => ({
      regions: discoveredRegions,
      asms: discoveredAsms,
      clusters: discoveredClusters,
    }),
    [discoveredRegions, discoveredAsms, discoveredClusters]
  );

  const hasActiveFilters = Boolean(
    searchQuery ||
      regionFilter !== 'all' ||
      asmFilter !== 'all' ||
      clusterFilter !== 'all' ||
      statusFilter !== 'all'
  );

  const handleClearFilters = () => {
    setSearchQuery('');
    setRegionFilter('all');
    setAsmFilter('all');
    setClusterFilter('all');
    setStatusFilter('all');
  };

  // Sync live customer updates into open profile drawer & load modification history for Super User
  useEffect(() => {
    if (!profileDealer) {
      setProfileHistory([]);
      return;
    }
    const latest = filtered.find((c) => c.id === profileDealer.id);
    if (latest && latest !== profileDealer) {
      setProfileDealer(latest);
    }
    if (!isSuperAdmin) {
      setProfileHistory([]);
      return;
    }
    setHistoryLoading(true);
    void getDocs(
      query(
        collection(db, 'auditLogs'),
        where('targetId', '==', profileDealer.dealerId),
        where('targetType', '==', 'customer'),
        orderBy('createdAt', 'desc'),
        limit(25)
      )
    )
      .then((snap) => {
        const items = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<AuditLogRecord, 'id'>),
        }));
        setProfileHistory(items);
      })
      .catch((err) => {
        try {
          handleFirestoreError(err, OperationType.LIST, 'auditLogs');
        } catch {
          setProfileHistory([]);
        }
      })
      .finally(() => setHistoryLoading(false));
  }, [profileDealer?.id, profileDealer?.dealerId, filtered, isSuperAdmin]);

  // Load Customer Portal onboarding link, temporary password & 2-step verification details for Super User & Master User
  useEffect(() => {
    const canSeePortalProfile =
      isSuperAdmin || userProfile.role === 'master_user' || userProfile.role === 'manager';
    if (!profileDealer || !canSeePortalProfile || !auth.currentUser) {
      setPortalProfile(null);
      setPortalProfileError(null);
      setPortalProfileLoading(false);
      return;
    }

    let cancelled = false;
    setPortalProfileLoading(true);
    setPortalProfileError(null);

    const loadPortalProfile = async () => {
      try {
        const token = await auth.currentUser!.getIdToken();
        try {
          const res = await portalFetchCustomerProfile(token, profileDealer.dealerId);
          if (!cancelled) setPortalProfile(res.customer);
        } catch {
          // Ensure customer exists in portal synced directory, then retry once
          await portalSyncMasters(token, { customers: [profileDealer], mode: 'merge' });
          const res = await portalFetchCustomerProfile(token, profileDealer.dealerId);
          if (!cancelled) setPortalProfile(res.customer);
        }
      } catch (err) {
        if (!cancelled) {
          setPortalProfile(null);
          setPortalProfileError(
            err instanceof Error ? err.message : 'Unable to load portal onboarding details.'
          );
        }
      } finally {
        if (!cancelled) setPortalProfileLoading(false);
      }
    };

    void loadPortalProfile();
    return () => {
      cancelled = true;
    };
  }, [profileDealer?.dealerId, profileDealer, isSuperAdmin, userProfile.role]);

  const openAddModal = () => {
    if (!canEditCustomers) return;
    setEditingCustomer(null);
    setDealerId('');
    setDealerName('');
    setBusinessName('');
    setRegion('');
    setMc('');
    setAsm('');
    setCluster('');
    setIsActive(true);
    setCreatedDate(todayIsoDate());
    setEmail('');
    setPhone('');
    setAddress('');
    setTaxId('');
    setAssignedSalesExecName('');
    setAssignedSalesExecEmail('');
    setEmailAuthorized(false);
    setPhoneAuthorized(false);
    setCustomerLoginStatus('inactive');
    setFormError(null);
    setModalOpen(true);
  };

  const openEditModal = (customer: CustomerMasterRecord) => {
    if (!canEditCustomers) return;
    setEditingCustomer(customer);
    setDealerId(customer.dealerId);
    setDealerName(customer.dealerName);
    setBusinessName(customer.businessName || customer.dealerName);
    setRegion(customer.region);
    setMc(customer.mc);
    setAsm(customer.asm);
    setCluster(customer.cluster);
    setIsActive(customer.isActive);
    setCreatedDate(customer.createdDate || todayIsoDate());
    setEmail(customer.email || '');
    setPhone(customer.phone || '');
    setAddress(customer.address || '');
    setTaxId(customer.taxId || '');
    setAssignedSalesExecName(customer.assignedSalesExecName || '');
    setAssignedSalesExecEmail(customer.assignedSalesExecEmail || '');
    setEmailAuthorized(Boolean(customer.emailAuthorized));
    setPhoneAuthorized(Boolean(customer.phoneAuthorized));
    setCustomerLoginStatus(customer.customerLoginStatus === 'active' ? 'active' : 'inactive');
    setFormError(null);
    setModalOpen(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEditCustomers) {
      setFormError('Your Customer Master edit access has been disabled by the Super User.');
      return;
    }

    const { error, sanitized } = validateAndSanitizeCustomerMaster({
      dealerId,
      dealerName,
      businessName: businessName.trim() || dealerName,
      region,
      mc,
      asm,
      cluster,
      isActive,
      createdDate: editingCustomer ? editingCustomer.createdDate || createdDate : todayIsoDate(),
      email,
      phone,
      address,
      taxId,
      assignedSalesExecUid: editingCustomer?.assignedSalesExecUid || '',
      assignedSalesExecName,
      assignedSalesExecEmail,
      emailAuthorized,
      phoneAuthorized,
      customerLoginStatus,
    });

    if (error) {
      setFormError(error);
      return;
    }

    if (!editingCustomer) {
      const existingSnap = await getDoc(doc(db, 'customerMaster', sanitized.dealerId));
      if (existingSnap.exists()) {
        setFormError(`Duplicate Dealer ID "${sanitized.dealerId}" already exists.`);
        return;
      }
    }

    setSaving(true);
    setFormError(null);
    try {
      let syncedRecord: CustomerMasterRecord;
      if (editingCustomer) {
        const diffs = diffCustomerFields(editingCustomer, sanitized);
        const batch = writeBatch(db);
        batch.update(doc(db, 'customerMaster', editingCustomer.id), {
          dealerId: sanitized.dealerId,
          dealerName: sanitized.dealerName,
          businessName: sanitized.businessName,
          region: sanitized.region,
          mc: sanitized.mc,
          asm: sanitized.asm,
          cluster: sanitized.cluster,
          createdDate: editingCustomer.createdDate || sanitized.createdDate,
          customerName: sanitized.dealerName,
          email: sanitized.email,
          phone: sanitized.phone,
          address: sanitized.address,
          taxId: sanitized.taxId,
          assignedSalesExecUid: sanitized.assignedSalesExecUid,
          assignedSalesExecName: sanitized.assignedSalesExecName,
          assignedSalesExecEmail: sanitized.assignedSalesExecEmail,
          emailAuthorized: sanitized.emailAuthorized,
          phoneAuthorized: sanitized.phoneAuthorized,
          customerLoginStatus: sanitized.customerLoginStatus,
          isActive: sanitized.isActive,
          updatedBy: userProfile.uid,
          updatedByEmail: userProfile.email,
          updatedAt: serverTimestamp(),
        });

        if (diffs.length === 0) {
          batch.set(
            doc(collection(db, 'auditLogs'), createUniqueAuditLogId()),
            buildAuditPayload({
              actorUid: userProfile.uid,
              actorEmail: userProfile.email,
              actorName: userProfile.displayName,
              action: 'CUSTOMER_UPDATED',
              targetType: 'customer',
              targetId: editingCustomer.dealerId,
              dealerId: editingCustomer.dealerId,
              dealerName: sanitized.dealerName,
              fieldModified: 'Profile',
              previousValue: 'Saved without changes',
              updatedValue: 'Saved without changes',
              summary: `Reviewed Customer Master ${editingCustomer.dealerId} — ${sanitized.dealerName}`,
            })
          );
        } else {
          for (const d of diffs) {
            batch.set(
              doc(collection(db, 'auditLogs'), createUniqueAuditLogId()),
              buildAuditPayload({
                actorUid: userProfile.uid,
                actorEmail: userProfile.email,
                actorName: userProfile.displayName,
                action: 'CUSTOMER_UPDATED',
                targetType: 'customer',
                targetId: editingCustomer.dealerId,
                dealerId: editingCustomer.dealerId,
                dealerName: sanitized.dealerName,
                fieldModified: d.field,
                previousValue: d.previousValue,
                updatedValue: d.updatedValue,
                summary: `Updated ${d.field} on ${editingCustomer.dealerId} (${sanitized.dealerName}): "${d.previousValue}" → "${d.updatedValue}"`,
              })
            );
          }
        }
        await batch.commit();
        syncedRecord = {
          ...editingCustomer,
          dealerId: sanitized.dealerId,
          dealerName: sanitized.dealerName,
          businessName: sanitized.businessName,
          region: sanitized.region,
          mc: sanitized.mc,
          asm: sanitized.asm,
          cluster: sanitized.cluster,
          createdDate: editingCustomer.createdDate || sanitized.createdDate,
          customerName: sanitized.dealerName,
          email: sanitized.email,
          phone: sanitized.phone,
          address: sanitized.address,
          taxId: sanitized.taxId,
          assignedSalesExecUid: sanitized.assignedSalesExecUid,
          assignedSalesExecName: sanitized.assignedSalesExecName,
          assignedSalesExecEmail: sanitized.assignedSalesExecEmail,
          emailAuthorized: sanitized.emailAuthorized,
          phoneAuthorized: sanitized.phoneAuthorized,
          customerLoginStatus: sanitized.customerLoginStatus,
          isActive: sanitized.isActive,
          updatedBy: userProfile.uid,
          updatedByEmail: userProfile.email,
        };
        upsertLocal(syncedRecord);
        void refreshCounts();
        setActionBanner(`Updated Dealer ${editingCustomer.dealerId} (${sanitized.dealerName}).`);
      } else {
        const batch = writeBatch(db);
        batch.set(doc(db, 'customerMaster', sanitized.dealerId), {
          dealerId: sanitized.dealerId,
          dealerName: sanitized.dealerName,
          businessName: sanitized.businessName,
          region: sanitized.region,
          mc: sanitized.mc,
          asm: sanitized.asm,
          cluster: sanitized.cluster,
          createdDate: sanitized.createdDate,
          customerCode: sanitized.dealerId,
          customerName: sanitized.dealerName,
          email: sanitized.email,
          phone: sanitized.phone,
          address: sanitized.address,
          taxId: sanitized.taxId,
          assignedSalesExecUid: sanitized.assignedSalesExecUid,
          assignedSalesExecName: sanitized.assignedSalesExecName,
          assignedSalesExecEmail: sanitized.assignedSalesExecEmail,
          emailAuthorized: sanitized.emailAuthorized,
          phoneAuthorized: sanitized.phoneAuthorized,
          customerLoginStatus: sanitized.customerLoginStatus,
          isActive: sanitized.isActive,
          createdBy: userProfile.uid,
          createdByEmail: userProfile.email,
          updatedBy: userProfile.uid,
          updatedByEmail: userProfile.email,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        batch.set(
          doc(collection(db, 'auditLogs'), createUniqueAuditLogId()),
          buildAuditPayload({
            actorUid: userProfile.uid,
            actorEmail: userProfile.email,
            actorName: userProfile.displayName,
            action: 'CUSTOMER_CREATED',
            targetType: 'customer',
            targetId: sanitized.dealerId,
            dealerId: sanitized.dealerId,
            dealerName: sanitized.dealerName,
            fieldModified: 'Created',
            previousValue: '—',
            updatedValue: `${sanitized.dealerName} (${sanitized.region} / ${sanitized.cluster})`,
            summary: `Created Dealer profile ${sanitized.dealerId} — ${sanitized.dealerName}`,
          })
        );
        await batch.commit();
        syncedRecord = {
          id: sanitized.dealerId,
          dealerId: sanitized.dealerId,
          dealerName: sanitized.dealerName,
          businessName: sanitized.businessName,
          region: sanitized.region,
          mc: sanitized.mc,
          asm: sanitized.asm,
          cluster: sanitized.cluster,
          createdDate: sanitized.createdDate,
          customerCode: sanitized.dealerId,
          customerName: sanitized.dealerName,
          email: sanitized.email,
          phone: sanitized.phone,
          address: sanitized.address,
          taxId: sanitized.taxId,
          assignedSalesExecUid: sanitized.assignedSalesExecUid,
          assignedSalesExecName: sanitized.assignedSalesExecName,
          assignedSalesExecEmail: sanitized.assignedSalesExecEmail,
          emailAuthorized: sanitized.emailAuthorized,
          phoneAuthorized: sanitized.phoneAuthorized,
          customerLoginStatus: sanitized.customerLoginStatus,
          isActive: sanitized.isActive,
          createdBy: userProfile.uid,
          createdByEmail: userProfile.email,
          updatedBy: userProfile.uid,
          updatedByEmail: userProfile.email,
          createdAt: null as unknown as CustomerMasterRecord['createdAt'],
          updatedAt: null as unknown as CustomerMasterRecord['updatedAt'],
        };
        upsertLocal(syncedRecord);
        void refreshCounts();
        setActionBanner(`Created Dealer ${sanitized.dealerId} (${sanitized.dealerName}).`);
      }

      // Best-effort real-time sync to Express Customer Portal store
      try {
        const idToken = await auth.currentUser?.getIdToken();
        if (idToken) {
          await portalSyncMasters(idToken, { customers: [syncedRecord], mode: 'merge' });
        }
      } catch (syncErr) {
        setActionError(
          `Saved in Customer Master, but portal sync failed (${syncErr instanceof Error ? syncErr.message : 'network error'}). Click "Sync Masters Now" in Customer Portal Admin.`
        );
      }

      setModalOpen(false);
    } catch (err) {
      try {
        handleFirestoreError(
          err,
          editingCustomer ? OperationType.UPDATE : OperationType.CREATE,
          `customerMaster/${sanitized.dealerId}`
        );
      } catch (wrapped) {
        setFormError(
          wrapped instanceof Error
            ? wrapped.message
            : 'Unable to save customer. Verify permissions and unique Dealer ID.'
        );
      }
    } finally {
      setSaving(false);
    }
  };

  const handleToggleActiveStatus = async (customer: CustomerMasterRecord) => {
    if (!canEditCustomers) return;
    const nextActive = !customer.isActive;
    const nextLoginStatus: 'active' | 'inactive' = nextActive
      ? customer.customerLoginStatus === 'active'
        ? 'active'
        : 'inactive'
      : 'inactive';
    setStatusBusyId(customer.id);
    setActionError(null);
    try {
      const batch = writeBatch(db);
      batch.update(doc(db, 'customerMaster', customer.id), {
        dealerId: customer.dealerId,
        dealerName: customer.dealerName,
        businessName: customer.businessName || customer.dealerName,
        region: customer.region,
        mc: customer.mc,
        asm: customer.asm,
        cluster: customer.cluster,
        createdDate: customer.createdDate || todayIsoDate(),
        customerName: customer.dealerName,
        email: customer.email || '',
        phone: customer.phone || '',
        address: customer.address || '',
        taxId: customer.taxId || '',
        assignedSalesExecUid: customer.assignedSalesExecUid || '',
        assignedSalesExecName: customer.assignedSalesExecName || '',
        assignedSalesExecEmail: customer.assignedSalesExecEmail || '',
        emailAuthorized: Boolean(customer.emailAuthorized),
        phoneAuthorized: Boolean(customer.phoneAuthorized),
        customerLoginStatus: nextLoginStatus,
        isActive: nextActive,
        updatedBy: userProfile.uid,
        updatedByEmail: userProfile.email,
        updatedAt: serverTimestamp(),
      });
      batch.set(
        doc(collection(db, 'auditLogs'), createUniqueAuditLogId()),
        buildAuditPayload({
          actorUid: userProfile.uid,
          actorEmail: userProfile.email,
          actorName: userProfile.displayName,
          action: 'CUSTOMER_UPDATED',
          targetType: 'customer',
          targetId: customer.dealerId,
          dealerId: customer.dealerId,
          dealerName: customer.dealerName,
          fieldModified: 'Active Status',
          previousValue: customer.isActive ? 'Active' : 'Inactive',
          updatedValue: nextActive ? 'Active' : 'Inactive',
          summary: `${nextActive ? 'Activated' : 'Deactivated'} Dealer ${customer.dealerId} (${customer.dealerName})`,
        })
      );
      await batch.commit();
      const updatedRecord: CustomerMasterRecord = {
        ...customer,
        isActive: nextActive,
        customerLoginStatus: nextLoginStatus,
        updatedBy: userProfile.uid,
        updatedByEmail: userProfile.email,
      };
      upsertLocal(updatedRecord);
      try {
        const idToken = await auth.currentUser?.getIdToken();
        if (idToken) {
          await portalSyncMasters(idToken, { customers: [updatedRecord], mode: 'merge' });
        }
      } catch (syncErr) {
        setActionError(
          `Status updated, but portal sync failed (${syncErr instanceof Error ? syncErr.message : 'network error'}).`
        );
      }
      void refreshCounts();
      setActionBanner(
        `Dealer ${customer.dealerId} (${customer.dealerName}) is now ${nextActive ? 'Active' : 'Inactive'}.`
      );
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.UPDATE, `customerMaster/${customer.id}`);
      } catch (wrapped) {
        setActionError(
          wrapped instanceof Error ? wrapped.message : 'Unable to change customer Active status.'
        );
      }
    } finally {
      setStatusBusyId(null);
    }
  };

  const handleDownloadTemplate = async () => {
    try {
      const buf = await buildCustomerTemplateExcelBuffer();
      triggerDownload(buf, 'UltraAluminium_CustomerMaster_Template.xlsx');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to generate Excel template.');
    }
  };

  const handleImportFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportFileName(file.name);
    setImportFatalError(null);
    const buf = await file.arrayBuffer();
    // Fetch live existing dealers on demand only when an Excel import file is chosen
    const snap = await getDocs(
      query(
        collection(db, 'customerMaster'),
        where('customerCode', '>=', ''),
        ...(isSuperAdmin ? [] : [where('createdBy', '==', userProfile.uid)]),
        orderBy('customerCode', 'asc')
      )
    );
    const existingMap = new Map<string, CustomerMasterRecord>();
    for (const d of snap.docs) {
      const rec = normalizeCustomerRecord({
        id: d.id,
        ...(d.data() as Partial<CustomerMasterRecord>),
      });
      existingMap.set(rec.dealerId.toUpperCase(), rec);
    }
    const result = await parseCustomerImportFile(buf, file.name, existingMap);
    setImportFatalError(result.fatalError);
    setImportRows(result.rows);
    e.target.value = '';
  };

  const importSummary = useMemo(() => {
    return {
      total: importRows.length,
      newCount: importRows.filter((r) => r.importAction === 'insert').length,
      updateCount: importRows.filter((r) => r.importAction === 'update').length,
      unchangedCount: importRows.filter((r) => r.importAction === 'unchanged').length,
      existingCount: importRows.filter((r) => r.existingStatus === 'existing').length,
      duplicateCount: importRows.filter((r) => r.status === 'duplicate_in_file').length,
      errorCount: importRows.filter((r) => r.status === 'error').length,
    };
  }, [importRows]);

  const handleConfirmImport = async () => {
    if (!canEditCustomers) return;
    const candidateRows = importRows.filter(
      (r) => r.importAction === 'insert' || r.importAction === 'update'
    );
    if (candidateRows.length === 0) return;

    setImporting(true);
    setImportFatalError(null);
    const refNumber = generateCustomerImportRefNumber();

    try {
      const rowsToCreate: ParsedCustomerImportRow[] = [];
      const rowsToUpdate: {
        row: ParsedCustomerImportRow;
        prev: CustomerMasterRecord;
        diffs: ReturnType<typeof diffCustomerFields>;
      }[] = [];
      let liveUnchanged = 0;

      // Batch-fetch live Customer Master records instead of per-row getDoc N+1 calls
      const liveExistingMap = new Map<string, CustomerMasterRecord>();
      if (isSuperAdmin) {
        const candidateIds = Array.from(new Set(candidateRows.map((r) => r.dealerId)));
        const IN_CHUNK_SIZE = 30;
        for (let i = 0; i < candidateIds.length; i += IN_CHUNK_SIZE) {
          const chunkIds = candidateIds.slice(i, i + IN_CHUNK_SIZE);
          const snap = await getDocs(
            query(collection(db, 'customerMaster'), where(documentId(), 'in', chunkIds))
          );
          for (const d of snap.docs) {
            liveExistingMap.set(d.id, {
              id: d.id,
              ...(d.data() as Omit<CustomerMasterRecord, 'id'>),
            });
          }
        }
      } else {
        const snap = await getDocs(
          query(
            collection(db, 'customerMaster'),
            where('customerCode', '>=', ''),
            where('createdBy', '==', userProfile.uid),
            orderBy('customerCode', 'asc')
          )
        );
        for (const d of snap.docs) {
          liveExistingMap.set(d.id, {
            id: d.id,
            ...(d.data() as Omit<CustomerMasterRecord, 'id'>),
          });
        }
      }

      for (const row of candidateRows) {
        const prev = liveExistingMap.get(row.dealerId);
        if (prev) {
          const diffs = diffCustomerFields(prev, row);
          if (diffs.length > 0) {
            rowsToUpdate.push({ row, prev, diffs });
          } else {
            liveUnchanged += 1;
          }
        } else {
          rowsToCreate.push(row);
        }
      }

      const totalUnchanged = importSummary.unchangedCount + liveUnchanged;
      const totalDuplicate = importSummary.duplicateCount;
      const totalInvalid = importSummary.errorCount;
      const affectedCount = rowsToCreate.length + rowsToUpdate.length;
      const importStatus: CustomerImportHistoryRecord['status'] =
        affectedCount === 0 && totalUnchanged === 0
          ? 'failed'
          : totalDuplicate > 0 || totalInvalid > 0
            ? 'partial'
            : 'completed';

      const allBatchOps: ((batch: ReturnType<typeof writeBatch>) => void)[] = [
        ...rowsToCreate.map((row) => (batch: ReturnType<typeof writeBatch>) => {
          batch.set(doc(db, 'customerMaster', row.dealerId), {
            dealerId: row.dealerId,
            dealerName: row.dealerName,
            region: row.region,
            mc: row.mc,
            asm: row.asm,
            cluster: row.cluster,
            createdDate: row.createdDate,
            customerCode: row.dealerId,
            customerName: row.dealerName,
            email: row.email,
            phone: row.phone,
            address: row.address,
            taxId: row.taxId,
            isActive: row.isActive,
            createdBy: userProfile.uid,
            createdByEmail: userProfile.email,
            updatedBy: userProfile.uid,
            updatedByEmail: userProfile.email,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }),
        ...rowsToUpdate.map(({ row, prev }) => (batch: ReturnType<typeof writeBatch>) => {
          batch.update(doc(db, 'customerMaster', row.dealerId), {
            dealerId: row.dealerId,
            dealerName: row.dealerName,
            region: row.region,
            mc: row.mc,
            asm: row.asm,
            cluster: row.cluster,
            createdDate: prev?.createdDate || row.createdDate,
            customerName: row.dealerName,
            email: row.email || prev?.email || '',
            phone: row.phone || prev?.phone || '',
            address: row.address || prev?.address || '',
            taxId: row.taxId || prev?.taxId || '',
            isActive: row.isActive,
            updatedBy: userProfile.uid,
            updatedByEmail: userProfile.email,
            updatedAt: serverTimestamp(),
          });
        }),
        (batch: ReturnType<typeof writeBatch>) => {
          batch.set(doc(db, 'customerImportHistory', refNumber), {
            importRefNumber: refNumber,
            fileName: (importFileName || 'CustomerMaster_Import.xlsx').slice(0, 200),
            importedByUid: userProfile.uid,
            importedByName: (userProfile.displayName || userProfile.email).slice(0, 100),
            importedByEmail: userProfile.email,
            totalUploaded: importSummary.total,
            importedCount: rowsToCreate.length,
            updatedCount: rowsToUpdate.length,
            unchangedCount: totalUnchanged,
            existingCount: rowsToUpdate.length + totalUnchanged,
            duplicateCount: totalDuplicate,
            invalidCount: totalInvalid,
            status: importStatus,
            notes: `Created ${rowsToCreate.length}, updated ${rowsToUpdate.length}, unchanged ${totalUnchanged}, duplicate in file ${totalDuplicate}, invalid ${totalInvalid}.`.slice(0, 500),
            createdAt: serverTimestamp(),
          });
        },
        (batch: ReturnType<typeof writeBatch>) => {
          batch.set(
            doc(collection(db, 'auditLogs'), createUniqueAuditLogId()),
            buildAuditPayload({
              actorUid: userProfile.uid,
              actorEmail: userProfile.email,
              actorName: userProfile.displayName,
              action: 'CUSTOMER_IMPORTED',
              targetType: 'customer',
              targetId: refNumber,
              summary: `Import ${refNumber}: ${rowsToCreate.length} created, ${rowsToUpdate.length} updated, ${totalUnchanged} unchanged from ${importFileName || 'Excel'} (${totalDuplicate} duplicates, ${totalInvalid} invalid)`,
            })
          );
        },
        ...rowsToUpdate.map(({ row, diffs }) => (batch: ReturnType<typeof writeBatch>) => {
          batch.set(
            doc(collection(db, 'auditLogs'), createUniqueAuditLogId()),
            buildAuditPayload({
              actorUid: userProfile.uid,
              actorEmail: userProfile.email,
              actorName: userProfile.displayName,
              action: 'CUSTOMER_UPDATED',
              targetType: 'customer',
              targetId: row.dealerId,
              dealerId: row.dealerId,
              dealerName: row.dealerName,
              fieldModified: diffs.map((d) => d.field).join(', ').slice(0, 60),
              summary: `Excel update ${refNumber} on ${row.dealerId} (${row.dealerName}): ${diffs
                .map((d) => `${d.field} "${d.previousValue}" → "${d.updatedValue}"`)
                .join('; ')}`,
            })
          );
        }),
      ];

      const BATCH_LIMIT = 400;
      for (let i = 0; i < allBatchOps.length; i += BATCH_LIMIT) {
        const chunk = allBatchOps.slice(i, i + BATCH_LIMIT);
        const batch = writeBatch(db);
        for (const applyOp of chunk) {
          applyOp(batch);
        }
        await batch.commit();
      }

      setActionBanner(
        `Customer Master import ${refNumber} complete: ${rowsToCreate.length} created, ${rowsToUpdate.length} updated, ${totalUnchanged} unchanged${totalDuplicate > 0 ? `, ${totalDuplicate} duplicate in file` : ''}${totalInvalid > 0 ? `, ${totalInvalid} invalid` : ''}.`
      );
      setImportModalOpen(false);
      setImportRows([]);
      setImportFileName('');
      void refresh();
      void refreshCounts();
      void loadImportHistory();
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.WRITE, 'customerMaster');
      } catch (wrapped) {
        setImportFatalError(
          wrapped instanceof Error
            ? wrapped.message
            : 'Import failed. Verify your Customer Master edit access and record format.'
        );
      }
    } finally {
      setImporting(false);
    }
  };

  const handleSeedSampleDealers = async () => {
    if (!canEditCustomers) return;
    setSeeding(true);
    setActionError(null);
    try {
      const existingSnap = await getDocs(
        query(
          collection(db, 'customerMaster'),
          where('customerCode', '>=', ''),
          ...(isSuperAdmin ? [] : [where('createdBy', '==', userProfile.uid)]),
          orderBy('customerCode', 'asc'),
          limit(50)
        )
      );
      const existingIds = new Set(existingSnap.docs.map((d) => d.id));
      const batch = writeBatch(db);
      const created = todayIsoDate();
      for (const sample of SAMPLE_DEALERS) {
        if (!existingIds.has(sample.dealerId)) {
          batch.set(doc(db, 'customerMaster', sample.dealerId), {
            ...sample,
            customerCode: sample.dealerId,
            customerName: sample.dealerName,
            createdDate: created,
            isActive: true,
            createdBy: userProfile.uid,
            createdByEmail: userProfile.email,
            updatedBy: userProfile.uid,
            updatedByEmail: userProfile.email,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
      }
      batch.set(
        doc(collection(db, 'auditLogs'), createUniqueAuditLogId()),
        buildAuditPayload({
          actorUid: userProfile.uid,
          actorEmail: userProfile.email,
          actorName: userProfile.displayName,
          action: 'CUSTOMER_CREATED',
          targetType: 'customer',
          targetId: 'SAMPLE_DEALERS',
          summary: 'Loaded 2 sample Dealer Master records',
        })
      );
      await batch.commit();
      setActionBanner('Loaded 2 sample Dealer Master records.');
      void refresh();
      void refreshCounts();
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.WRITE, 'customerMaster');
      } catch (wrapped) {
        setActionError(wrapped instanceof Error ? wrapped.message : 'Unable to load sample dealers.');
      }
    } finally {
      setSeeding(false);
    }
  };

  return (
    <div className={viewport.isTabletLandscape ? 'space-y-3.5' : 'space-y-5'}>
      {/* KPI Strip */}
      <div className={`grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 ${viewport.isTabletLandscape ? 'gap-3' : 'gap-4'}`}>
        <div className={`glass-card rounded-2xl ${viewport.isTabletLandscape ? 'p-3.5' : 'p-5'} space-y-1`}>
          <p className="text-xs font-medium text-slate-500">Total Dealers</p>
          <p className="text-2xl font-bold text-slate-900 font-mono tabular-nums">
            {totalCount ?? filtered.length}
          </p>
          <p className="text-xs text-slate-500">
            {totalCount !== null ? `Showing ${filtered.length} loaded` : 'Unique Dealer ID profiles'}
          </p>
        </div>

        <div className={`glass-card rounded-2xl ${viewport.isTabletLandscape ? 'p-3.5' : 'p-5'} space-y-1`}>
          <p className="text-xs font-medium text-slate-500">Active Dealers</p>
          <p className="text-2xl font-bold text-emerald-700 font-mono tabular-nums">
            {activeCount ?? filtered.filter((c) => c.isActive).length}
          </p>
          <p className="text-xs text-slate-500">Selectable in Sales Orders</p>
        </div>

        <div className={`glass-card rounded-2xl ${viewport.isTabletLandscape ? 'p-3.5' : 'p-5'} space-y-1`}>
          <p className="text-xs font-medium text-slate-500">Inactive Dealers</p>
          <p className="text-2xl font-bold text-slate-700 font-mono tabular-nums">
            {totalCount !== null && activeCount !== null
              ? Math.max(0, totalCount - activeCount)
              : filtered.filter((c) => !c.isActive).length}
          </p>
          <p className="text-xs text-slate-500">Retained for historical orders</p>
        </div>

        <div className={`glass-card rounded-2xl ${viewport.isTabletLandscape ? 'p-3.5' : 'p-5'} space-y-1`}>
          <p className="text-xs font-medium text-slate-500">Regions / Clusters</p>
          <p className="text-2xl font-bold text-slate-900 font-mono tabular-nums">
            {filterOptions.regions.length} / {filterOptions.clusters.length}
          </p>
          <p className="text-xs text-slate-500">
            {canEditCustomers ? 'Edit access enabled' : 'Read-only directory access'}
          </p>
        </div>
      </div>

      {!canEditCustomers && (
        <div className="px-4 py-3 rounded-xl bg-slate-100 border border-slate-200 flex items-center gap-2.5 text-xs text-slate-700">
          <Lock className="w-4 h-4 text-slate-500 shrink-0" />
          <span>
            <span className="font-semibold text-slate-900">Read-Only Customer Master Access:</span> You can search, filter, view individual dealer profiles, and select active dealers on Sales Orders. Only the Super User ({SUPER_ADMIN_EMAIL}) or explicitly authorized users can create, import, edit, or deactivate dealers.
          </span>
        </div>
      )}

      {actionBanner && (
        <div className="p-3.5 rounded-lg bg-emerald-50 border border-emerald-200 text-xs text-emerald-900 flex items-center justify-between gap-4">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
            <span>{actionBanner}</span>
          </div>
          <button type="button" onClick={() => setActionBanner(null)} className="font-medium shrink-0">
            Dismiss
          </button>
        </div>
      )}

      {(actionError || listError) && (
        <div className="p-3.5 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700 flex items-center justify-between gap-4">
          <span>{actionError || listError}</span>
          {actionError && (
            <button type="button" onClick={() => setActionError(null)} className="font-medium shrink-0">
              Dismiss
            </button>
          )}
        </div>
      )}

      {/* Search, Filter & Action Toolbar */}
      <div className="glass-panel rounded-2xl overflow-hidden">
        <div className={`${viewport.isTabletLandscape ? 'p-3' : 'p-4'} border-b border-slate-200 flex flex-col xl:flex-row xl:items-center justify-between gap-3`}>
          <div className="flex flex-wrap items-center gap-2 flex-1 min-w-0">
            <div className="relative flex-1 min-w-[180px] max-w-xs">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search Dealer ID or Dealer Name..."
                className="w-full pl-9 pr-3.5 py-2 text-xs sm:text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <select
              aria-label="Filter by Region"
              value={regionFilter}
              onChange={(e) => setRegionFilter(e.target.value)}
              className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              <option value="all">All Regions</option>
              {filterOptions.regions.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>

            <select
              aria-label="Filter by ASM"
              value={asmFilter}
              onChange={(e) => setAsmFilter(e.target.value)}
              className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              <option value="all">All ASMs</option>
              {filterOptions.asms.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>

            <select
              aria-label="Filter by Cluster"
              value={clusterFilter}
              onChange={(e) => setClusterFilter(e.target.value)}
              className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              <option value="all">All Clusters</option>
              {filterOptions.clusters.map((cl) => (
                <option key={cl} value={cl}>
                  {cl}
                </option>
              ))}
            </select>

            <select
              aria-label="Filter by Active status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as 'all' | 'active' | 'inactive')}
              className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              <option value="all">All Status</option>
              <option value="active">Active</option>
              <option value="inactive">Inactive</option>
            </select>

            {hasActiveFilters && (
              <button
                type="button"
                onClick={handleClearFilters}
                className="px-3 py-2 text-xs font-medium text-slate-600 hover:text-slate-900 bg-slate-100 hover:bg-slate-200 rounded-lg flex items-center gap-1 whitespace-nowrap"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Clear</span>
              </button>
            )}
          </div>

          {canEditCustomers && (
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => void handleDownloadTemplate()}
                className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors flex items-center gap-1.5 whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Excel Template</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setImportRows([]);
                  setImportFileName('');
                  setImportFatalError(null);
                  setImportModalOpen(true);
                }}
                className="px-3.5 py-2 text-xs font-medium text-slate-900 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors flex items-center gap-1.5 whitespace-nowrap"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>Import Excel</span>
              </button>
              <button
                type="button"
                onClick={openAddModal}
                className="btn-sunshine px-3.5 py-2 text-xs font-medium rounded-lg transition-colors flex items-center gap-1.5 whitespace-nowrap"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Dealer</span>
              </button>
            </div>
          )}
        </div>

        {/* Dealer Listing Table — Exact 8 Required Columns */}
        {loading ? (
          <div className="p-6 space-y-3">
            {[1, 2, 3, 4, 5, 6].map((i) => (
              <div key={i} className="h-10 bg-slate-100 rounded animate-pulse" />
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <div className="p-10 text-center space-y-3">
            <p className="text-sm font-medium text-slate-900">
              {(totalCount ?? 0) === 0 && !hasActiveFilters
                ? 'Customer Master is empty'
                : 'No matching dealers found'}
            </p>
            <p className="text-xs text-slate-500 max-w-lg mx-auto">
              {(totalCount ?? 0) === 0 && !hasActiveFilters
                ? 'Import your Customer Master Excel sheet (.xlsx / .csv) with Dealer ID, Dealer Name, Region, MC, ASM, Cluster, Active, and Created Date columns, or add individual dealer profiles.'
                : 'Adjust your Dealer ID / Name search or Region, ASM, Cluster, and Active filters.'}
            </p>
            {(totalCount ?? 0) === 0 && canEditCustomers && (
              <div className="pt-2 flex flex-wrap items-center justify-center gap-2.5">
                <button
                  type="button"
                  onClick={() => {
                    setImportRows([]);
                    setImportFileName('');
                    setImportFatalError(null);
                    setImportModalOpen(true);
                  }}
                  className="btn-sunshine px-4 py-2 text-xs font-medium rounded-lg flex items-center gap-1.5"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>Import Customer Master Excel</span>
                </button>
                <button
                  type="button"
                  onClick={openAddModal}
                  className="px-4 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
                >
                  Add Dealer Manually
                </button>
                <button
                  type="button"
                  disabled={seeding}
                  onClick={() => void handleSeedSampleDealers()}
                  className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 flex items-center gap-1.5"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>{seeding ? 'Loading...' : 'Load Sample Dealers'}</span>
                </button>
              </div>
            )}
          </div>
        ) : (
          <>
            {/* Mobile compact stacked cards (zero horizontal overflow) */}
            <div className="sm:hidden divide-y divide-slate-200/80">
              {filtered.map((c) => {
                const busy = statusBusyId === c.id;
                return (
                  <div key={c.id} className="p-3.5 space-y-1.5 hover:bg-white/60 transition-colors">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <button
                          type="button"
                          onClick={() => setProfileDealer(c)}
                          className="font-mono text-xs font-semibold text-blue-700 hover:underline block"
                        >
                          {c.dealerId}
                        </button>
                        <button
                          type="button"
                          onClick={() => setProfileDealer(c)}
                          className="text-left text-xs font-medium text-slate-900 break-words"
                        >
                          {c.dealerName}
                        </button>
                      </div>
                      <div className="inline-flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => setProfileDealer(c)}
                          title="View Customer Profile"
                          className="p-1.5 text-slate-500 hover:text-slate-900 rounded-md"
                        >
                          <Eye className="w-3.5 h-3.5" />
                        </button>
                        {canEditCustomers && (
                          <>
                            <button
                              type="button"
                              onClick={() => openEditModal(c)}
                              title="Edit Dealer Profile"
                              className="p-1.5 text-slate-500 hover:text-slate-900 rounded-md"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleToggleActiveStatus(c)}
                              title={c.isActive ? 'Deactivate Dealer' : 'Activate Dealer'}
                              className={`p-1.5 rounded-md disabled:opacity-40 ${
                                c.isActive
                                  ? 'text-slate-500 hover:text-amber-700'
                                  : 'text-emerald-700 hover:text-emerald-900'
                              }`}
                            >
                              <Power className="w-3.5 h-3.5" />
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-slate-600">
                      <span>{c.region}</span>
                      <span className="font-mono">{c.mc}</span>
                      <span>ASM: {c.asm}</span>
                      <span>{c.cluster}</span>
                    </div>
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <div className="flex items-center gap-2">
                        <span className={c.isActive ? 'text-emerald-700 font-medium' : 'text-slate-500 font-medium'}>
                          {c.isActive ? 'Active' : 'Inactive'}
                        </span>
                        <span
                          className={`px-1.5 py-0.5 rounded border text-[10px] font-medium ${
                            c.customerLoginStatus === 'active'
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              : 'bg-slate-50 text-slate-500 border-slate-200'
                          }`}
                        >
                          {c.customerLoginStatus === 'active' ? 'Login Active' : 'Login Inactive'}
                        </span>
                      </div>
                      <span className="font-mono text-slate-500 tabular-nums">{c.createdDate || '—'}</span>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Tablet & Desktop full-width fixed table (zero unnecessary horizontal scrollbar) */}
            <div className="hidden sm:block w-full overflow-hidden">
              <table className="w-full table-fixed text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-[11px] lg:text-xs font-medium text-slate-500">
                    <th className="py-2.5 px-2 w-[14%] lg:w-[11%]">Dealer ID</th>
                    <th className="py-2.5 px-2 w-[26%] lg:w-[21%]">Dealer Name</th>
                    <th className="py-2.5 px-1.5 w-[13%] lg:w-[10%]">Region</th>
                    <th className="hidden lg:table-cell py-2.5 px-1.5 w-[7%]">MC</th>
                    <th className="py-2.5 px-1.5 w-[15%] lg:w-[13%]">ASM</th>
                    <th className="py-2.5 px-1.5 w-[13%] lg:w-[12%]">Cluster</th>
                    <th className="py-2.5 px-1.5 w-[9%] lg:w-[7%]">Active</th>
                    <th className="hidden lg:table-cell py-2.5 px-1.5 w-[10%]">Created</th>
                    <th className="py-2.5 px-1.5 text-right w-[10%] lg:w-[9%]">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 text-[11px] lg:text-xs">
                  {filtered.map((c) => {
                    const busy = statusBusyId === c.id;
                    return (
                      <tr key={c.id} className="hover:bg-white/60 transition-colors">
                        <td className="py-2 px-2 font-mono font-semibold truncate" title={c.dealerId}>
                          <button
                            type="button"
                            onClick={() => setProfileDealer(c)}
                            className="text-blue-700 hover:underline tabular-nums truncate block max-w-full"
                          >
                            {c.dealerId}
                          </button>
                        </td>
                        <td className="py-2 px-2 font-medium text-slate-900">
                          <button
                            type="button"
                            onClick={() => setProfileDealer(c)}
                            title={c.dealerName}
                            className="text-left hover:text-blue-700 transition-colors truncate block w-full"
                          >
                            {c.dealerName}
                          </button>
                          <div className="lg:hidden text-[10px] font-mono text-slate-500 truncate">
                            {[c.mc ? `MC: ${c.mc}` : '', c.createdDate || ''].filter(Boolean).join(' · ')}
                          </div>
                        </td>
                        <td className="py-2 px-1.5 text-slate-700 truncate" title={c.region}>
                          {c.region}
                        </td>
                        <td className="hidden lg:table-cell py-2 px-1.5 font-mono text-slate-700 truncate" title={c.mc}>
                          {c.mc}
                        </td>
                        <td className="py-2 px-1.5 text-slate-700 truncate" title={c.asm}>
                          {c.asm}
                        </td>
                        <td className="py-2 px-1.5 text-slate-700 truncate" title={c.cluster}>
                          {c.cluster}
                        </td>
                        <td className="py-2 px-1.5 whitespace-nowrap">
                          <div className="space-y-0.5">
                            <span className={c.isActive ? 'text-emerald-700 font-medium block' : 'text-slate-500 font-medium block'}>
                              {c.isActive ? 'Active' : 'Inactive'}
                            </span>
                            <span
                              className={`text-[10px] font-medium block ${
                                c.customerLoginStatus === 'active' ? 'text-blue-700' : 'text-slate-400'
                              }`}
                            >
                              {c.customerLoginStatus === 'active' ? 'Login On' : 'Login Off'}
                            </span>
                          </div>
                        </td>
                        <td className="hidden lg:table-cell py-2 px-1.5 font-mono text-slate-600 tabular-nums whitespace-nowrap">
                          {c.createdDate || '—'}
                        </td>
                        <td className="py-2 px-1.5 text-right whitespace-nowrap">
                          <div className="inline-flex items-center justify-end gap-0.5">
                            <button
                              type="button"
                              onClick={() => setProfileDealer(c)}
                              title="View Customer Profile"
                              className="p-1 text-slate-500 hover:text-slate-900 rounded-md transition-colors"
                            >
                              <Eye className="w-3.5 h-3.5" />
                            </button>
                            {canEditCustomers && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => openEditModal(c)}
                                  title="Edit Dealer Profile"
                                  className="p-1 text-slate-500 hover:text-slate-900 rounded-md transition-colors"
                                >
                                  <Pencil className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => void handleToggleActiveStatus(c)}
                                  title={c.isActive ? 'Deactivate Dealer' : 'Activate Dealer'}
                                  className={`p-1 rounded-md transition-colors disabled:opacity-40 ${
                                    c.isActive
                                      ? 'text-slate-500 hover:text-amber-700'
                                      : 'text-emerald-700 hover:text-emerald-900'
                                  }`}
                                >
                                  <Power className="w-3.5 h-3.5" />
                                </button>
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* WhatsApp-style infinite scroll sentinel & subtle status bar */}
            <div
              ref={sentinelRef}
              className="px-4 py-3 border-t border-slate-200/70 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 bg-white/40"
            >
              <span className="tabular-nums">
                Showing <span className="font-semibold text-slate-800">{filtered.length}</span>
                {totalCount !== null && !hasActiveFilters ? ` of ${totalCount}` : ''} dealer
                {filtered.length === 1 ? '' : 's'}
                {hasMore ? ' · Scroll for more' : ' · All matching dealers loaded'}
              </span>
              {loadingMore ? (
                <span className="inline-flex items-center gap-1.5 text-blue-700 font-medium">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Loading more dealers...</span>
                </span>
              ) : hasMore ? (
                <button
                  type="button"
                  onClick={() => void loadMore()}
                  className="px-3 py-1 text-xs font-medium text-blue-700 bg-white border border-blue-200 rounded-lg hover:bg-blue-50 transition-colors"
                >
                  Load more
                </button>
              ) : null}
            </div>
          </>
        )}
      </div>

      {/* Customer Master Import History Section */}
      {canEditCustomers && (
        <div className="glass-panel rounded-2xl">
          <div className="p-4 border-b border-slate-200 flex items-center justify-between gap-4">
            <div className="flex items-center gap-2">
              <History className="w-4 h-4 text-slate-600" />
              <div>
                <h3 className="text-sm font-semibold text-slate-900">Import History</h3>
                <p className="text-xs text-slate-500">
                  Audit record of Customer Master Excel bulk imports and smart updates.
                </p>
              </div>
            </div>
            <span className="text-xs font-mono text-slate-500 tabular-nums">
              {importHistory.length} import(s)
            </span>
          </div>

          {importHistoryLoading ? (
            <div className="p-6 space-y-2.5">
              {[1, 2].map((i) => (
                <div key={i} className="h-9 bg-slate-100 rounded animate-pulse" />
              ))}
            </div>
          ) : importHistory.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-500">
              No Customer Master Excel imports have been recorded yet.
            </div>
          ) : (
            <div className="overflow-x-auto lg:overflow-x-hidden">
              <table className="w-full lg:table-fixed text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500 font-medium">
                    <th className="py-2.5 px-2 whitespace-nowrap lg:w-[13%]">Import Ref #</th>
                    <th className="py-2.5 px-2 whitespace-nowrap lg:w-[16%]">File Name</th>
                    <th className="py-2.5 px-2 whitespace-nowrap lg:w-[16%]">Imported By</th>
                    <th className="py-2.5 px-2 whitespace-nowrap lg:w-[14%]">Date & Time</th>
                    <th className="py-2.5 px-1.5 text-right whitespace-nowrap lg:w-[7%]">Total</th>
                    <th className="py-2.5 px-1.5 text-right whitespace-nowrap lg:w-[7%]">New</th>
                    <th className="py-2.5 px-1.5 text-right whitespace-nowrap lg:w-[7%]">Upd.</th>
                    <th className="hidden xl:table-cell py-2.5 px-1.5 text-right whitespace-nowrap w-[7%]">Unch.</th>
                    <th className="py-2.5 px-1.5 text-right whitespace-nowrap lg:w-[6%]">Fail</th>
                    <th className="py-2.5 px-2 whitespace-nowrap lg:w-[8%]">Status</th>
                    <th className="py-2.5 px-2 text-right whitespace-nowrap lg:w-[6%]">View</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {importHistory.map((rec) => (
                    <tr key={rec.id} className="hover:bg-slate-50/80 transition-colors">
                      <td className="py-2 px-2 font-mono font-semibold text-slate-900 truncate" title={rec.importRefNumber}>
                        {rec.importRefNumber}
                      </td>
                      <td className="py-2 px-2 text-slate-700 truncate" title={rec.fileName}>
                        {rec.fileName}
                      </td>
                      <td className="py-2 px-2 text-slate-700 truncate">
                        <div className="truncate">{rec.importedByName}</div>
                        <div className="text-[10px] font-mono text-slate-500 truncate">
                          {rec.importedByEmail}
                        </div>
                      </td>
                      <td className="py-2 px-2 font-mono text-slate-600 tabular-nums truncate" title={formatTimestamp(rec.createdAt)}>
                        {formatTimestamp(rec.createdAt)}
                      </td>
                      <td className="py-2 px-1.5 text-right font-mono tabular-nums text-slate-900">
                        {rec.totalUploaded}
                      </td>
                      <td className="py-2 px-1.5 text-right font-mono tabular-nums text-emerald-700 font-medium">
                        {rec.importedCount}
                      </td>
                      <td className="py-2 px-1.5 text-right font-mono tabular-nums text-blue-700 font-medium">
                        {rec.updatedCount}
                      </td>
                      <td className="hidden xl:table-cell py-2 px-1.5 text-right font-mono tabular-nums text-slate-600">
                        {rec.unchangedCount}
                      </td>
                      <td className="py-2 px-1.5 text-right font-mono tabular-nums text-red-700">
                        {rec.invalidCount + rec.duplicateCount}
                      </td>
                      <td className="py-2 px-2 whitespace-nowrap capitalize truncate">
                        <span
                          className={
                            rec.status === 'completed'
                              ? 'text-emerald-700 font-medium'
                              : rec.status === 'partial'
                                ? 'text-amber-700 font-medium'
                                : 'text-red-700 font-medium'
                          }
                        >
                          {rec.status}
                        </span>
                      </td>
                      <td className="py-2 px-2 text-right whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => setSelectedImportHistory(rec)}
                          title="View Import Summary"
                          className="p-1.5 text-slate-500 hover:text-slate-900 rounded-md transition-colors"
                        >
                          <Eye className="w-3.5 h-3.5" />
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

      {/* Add / Edit Dealer Modal */}
      {modalOpen && canEditCustomers && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-2 sm:p-4 overflow-y-auto">
          <div className="w-full max-w-2xl bg-white border border-slate-200 rounded-xl overflow-hidden my-auto flex flex-col max-h-[calc(var(--app-vh,100dvh)-2rem)]">
            <div className="px-4 sm:px-6 py-3.5 border-b border-slate-200 flex items-center justify-between gap-4 shrink-0">
              <div>
                <h2 className="text-base font-semibold text-slate-900">
                  {editingCustomer
                    ? `Edit Dealer Profile · ${editingCustomer.dealerId}`
                    : 'Create Dealer Profile'}
                </h2>
                <p className="text-xs text-slate-500">
                  All master fields are validated for uniqueness and logged in the audit trail.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleSave(e)} className="p-4 sm:p-6 space-y-5 overflow-y-auto flex-1">
              {formError && (
                <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
                  {formError}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label htmlFor="dlr-id" className="block text-xs font-medium text-slate-700">
                    Dealer ID (Unique)
                  </label>
                  <input
                    id="dlr-id"
                    type="text"
                    required
                    disabled={Boolean(editingCustomer)}
                    value={dealerId}
                    onChange={(e) => setDealerId(sanitizeCode(e.target.value))}
                    placeholder="DLR-WEST-001"
                    className="w-full px-3.5 py-2 text-sm font-mono border border-slate-300 rounded-lg disabled:bg-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="dlr-created" className="block text-xs font-medium text-slate-700">
                    Created Date (Auto-assigned)
                  </label>
                  <input
                    id="dlr-created"
                    type="text"
                    readOnly
                    value={createdDate}
                    className="w-full px-3.5 py-2 text-sm font-mono bg-slate-50 text-slate-600 border border-slate-300 rounded-lg"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="dlr-name" className="block text-xs font-medium text-slate-700">
                    Customer Name *
                  </label>
                  <input
                    id="dlr-name"
                    type="text"
                    required
                    value={dealerName}
                    onChange={(e) => setDealerName(e.target.value)}
                    placeholder="Authorized contact / customer name"
                    className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="dlr-biz-name" className="block text-xs font-medium text-slate-700">
                    Business / Company Name
                  </label>
                  <input
                    id="dlr-biz-name"
                    type="text"
                    value={businessName}
                    onChange={(e) => setBusinessName(e.target.value)}
                    placeholder="Metro Facade & Glazing Systems Pvt Ltd"
                    className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="dlr-region" className="block text-xs font-medium text-slate-700">
                    Assigned Region (R1–R7) *
                  </label>
                  <input
                    id="dlr-region"
                    type="text"
                    list="uconnect-region-codes"
                    required
                    value={region}
                    onChange={(e) => setRegion(e.target.value)}
                    placeholder="R1"
                    className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                  <datalist id="uconnect-region-codes">
                    {REGION_CODES.map((r) => (
                      <option key={r} value={r} />
                    ))}
                  </datalist>
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="dlr-mc" className="block text-xs font-medium text-slate-700">
                    MC *
                  </label>
                  <input
                    id="dlr-mc"
                    type="text"
                    required
                    value={mc}
                    onChange={(e) => setMc(e.target.value)}
                    placeholder="MC-A"
                    className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="dlr-asm" className="block text-xs font-medium text-slate-700">
                    Assigned Area Sales Manager (ASM) *
                  </label>
                  <input
                    id="dlr-asm"
                    type="text"
                    required
                    value={asm}
                    onChange={(e) => setAsm(e.target.value)}
                    placeholder="Rajesh Sharma"
                    className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="dlr-cluster" className="block text-xs font-medium text-slate-700">
                    Cluster *
                  </label>
                  <input
                    id="dlr-cluster"
                    type="text"
                    required
                    value={cluster}
                    onChange={(e) => setCluster(e.target.value)}
                    placeholder="Colombo North"
                    className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="dlr-se-name" className="block text-xs font-medium text-slate-700">
                    Assigned Sales Executive
                  </label>
                  <input
                    id="dlr-se-name"
                    type="text"
                    value={assignedSalesExecName}
                    onChange={(e) => setAssignedSalesExecName(e.target.value)}
                    placeholder="e.g. Kamal Perera"
                    className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="dlr-se-email" className="block text-xs font-medium text-slate-700">
                    Sales Executive Email (Optional)
                  </label>
                  <input
                    id="dlr-se-email"
                    type="email"
                    value={assignedSalesExecEmail}
                    onChange={(e) => setAssignedSalesExecEmail(e.target.value)}
                    placeholder="se@ultraaluminium.com"
                    className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div className="sm:col-span-2 pt-2 border-t border-slate-200 grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-1.5">
                    <label htmlFor="dlr-email" className="block text-xs font-medium text-slate-700">
                      Authorized Email Address
                    </label>
                    <input
                      id="dlr-email"
                      type="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="procurement@dealer.com"
                      className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label htmlFor="dlr-phone" className="block text-xs font-medium text-slate-700">
                      Contact Number
                    </label>
                    <input
                      id="dlr-phone"
                      type="tel"
                      value={phone}
                      onChange={(e) => setPhone(e.target.value)}
                      placeholder="+94 77 123 4567"
                      className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label htmlFor="dlr-addr" className="block text-xs font-medium text-slate-700">
                      Full Business Address
                    </label>
                    <input
                      id="dlr-addr"
                      type="text"
                      value={address}
                      onChange={(e) => setAddress(e.target.value)}
                      placeholder="No. 42, Industrial Estate, Colombo"
                      className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label htmlFor="dlr-tax" className="block text-xs font-medium text-slate-700">
                      Taxation Number (TIN) (Optional)
                    </label>
                    <input
                      id="dlr-tax"
                      type="text"
                      value={taxId}
                      onChange={(e) => setTaxId(e.target.value)}
                      placeholder="Optional TIN number"
                      className="w-full px-3.5 py-2 text-sm font-mono border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                  </div>
                </div>

                {/* Staff-Controlled Customer Portal Login Access */}
                <div className="sm:col-span-2 p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="text-xs font-semibold text-slate-900">
                        Customer Portal OTP Login Access
                      </p>
                      <p className="text-[11px] text-slate-500">
                        Both Authorized Email and Contact Number must be verified before activating customer login.
                      </p>
                    </div>
                    <select
                      aria-label="Customer Login Status"
                      value={customerLoginStatus}
                      onChange={(e) =>
                        setCustomerLoginStatus(e.target.value === 'active' ? 'active' : 'inactive')
                      }
                      className="px-3 py-1.5 text-xs font-semibold border border-slate-300 rounded-lg bg-white"
                    >
                      <option value="inactive">Login Status: Inactive</option>
                      <option value="active">Login Status: Active</option>
                    </select>
                  </div>

                  <div className="flex flex-wrap gap-4 text-xs">
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={emailAuthorized}
                        onChange={(e) => setEmailAuthorized(e.target.checked)}
                        className="rounded border-slate-300 text-emerald-700 focus:ring-emerald-600"
                      />
                      <span className="font-medium text-slate-700">Email Verified / Authorized</span>
                    </label>
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={phoneAuthorized}
                        onChange={(e) => setPhoneAuthorized(e.target.checked)}
                        className="rounded border-slate-300 text-emerald-700 focus:ring-emerald-600"
                      />
                      <span className="font-medium text-slate-700">Contact Number Verified / Authorized</span>
                    </label>
                  </div>
                </div>

                <div className="sm:col-span-2 flex items-center gap-2">
                  <input
                    id="dlr-active"
                    type="checkbox"
                    checked={isActive}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setIsActive(next);
                      if (!next) setCustomerLoginStatus('inactive');
                    }}
                    className="rounded border-slate-300 text-slate-900 focus:ring-blue-600"
                  />
                  <label htmlFor="dlr-active" className="text-xs font-medium text-slate-700">
                    Active Dealer Account (Inactive dealers remain archived and cannot log in or be selected on new Sales Orders)
                  </label>
                </div>
              </div>

              <div className="pt-4 border-t border-slate-200 flex items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50"
                >
                  {saving ? 'Saving...' : editingCustomer ? 'Save Dealer Changes' : 'Create Dealer'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Excel Import Modal */}
      {importModalOpen && canEditCustomers && (
        <div className="fixed inset-0 z-50 bg-slate-900/45 flex items-center justify-center p-2 sm:p-4 overflow-y-auto">
          <div className="w-full max-w-5xl bg-white border border-slate-200 rounded-xl overflow-hidden my-auto flex flex-col max-h-[calc(var(--app-vh,100dvh)-2rem)]">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-4 shrink-0">
              <div>
                <h2 className="text-base font-semibold text-slate-900">
                  Import Customer Master Excel / CSV
                </h2>
                <p className="text-xs text-slate-500">
                  Expected columns: Dealer ID, Dealer Name, Region, MC, ASM, Cluster, Active, Created Date. Duplicates and errors are validated before saving.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setImportModalOpen(false)}
                className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-6 overflow-y-auto space-y-5 flex-1">
              <div className="flex flex-wrap items-center justify-between gap-4 p-4 bg-slate-50 border border-slate-200 rounded-xl">
                <div className="space-y-1">
                  <p className="text-xs font-semibold text-slate-900">
                    {importFileName ? `Selected File: ${importFileName}` : 'Choose a Customer Master .xlsx or .csv file'}
                  </p>
                  <p className="text-xs text-slate-500">
                    Smart Upsert: New Dealer IDs are inserted; existing Dealer IDs are updated without creating duplicates. Blank optional cells preserve existing database values, and historical sales orders remain intact.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleDownloadTemplate()}
                    className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 flex items-center gap-1.5"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Download Template</span>
                  </button>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".xlsx,.csv"
                    onChange={(e) => void handleImportFileSelected(e)}
                    className="hidden"
                  />
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 flex items-center gap-1.5"
                  >
                    <FileSpreadsheet className="w-3.5 h-3.5" />
                    <span>{importFileName ? 'Choose Another File' : 'Select Excel / CSV File'}</span>
                  </button>
                </div>
              </div>

              {importFatalError && (
                <div className="p-3.5 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{importFatalError}</span>
                </div>
              )}

              {importRows.length > 0 && (
                <>
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
                    <div className="p-3 border border-slate-200 rounded-lg bg-white">
                      <p className="text-[11px] text-slate-500">Total Uploaded</p>
                      <p className="text-lg font-semibold font-mono text-slate-900 tabular-nums">
                        {importSummary.total}
                      </p>
                    </div>
                    <div className="p-3 border border-slate-200 rounded-lg bg-white">
                      <p className="text-[11px] text-slate-500">New (Insert)</p>
                      <p className="text-lg font-semibold font-mono text-emerald-700 tabular-nums">
                        {importSummary.newCount}
                      </p>
                    </div>
                    <div className="p-3 border border-slate-200 rounded-lg bg-white">
                      <p className="text-[11px] text-slate-500">Existing (Update)</p>
                      <p className="text-lg font-semibold font-mono text-blue-700 tabular-nums">
                        {importSummary.updateCount}
                      </p>
                    </div>
                    <div className="p-3 border border-slate-200 rounded-lg bg-white">
                      <p className="text-[11px] text-slate-500">Unchanged</p>
                      <p className="text-lg font-semibold font-mono text-slate-600 tabular-nums">
                        {importSummary.unchangedCount}
                      </p>
                    </div>
                    <div className="p-3 border border-slate-200 rounded-lg bg-white">
                      <p className="text-[11px] text-slate-500">Duplicate in File</p>
                      <p className="text-lg font-semibold font-mono text-amber-700 tabular-nums">
                        {importSummary.duplicateCount}
                      </p>
                    </div>
                    <div className="p-3 border border-slate-200 rounded-lg bg-white">
                      <p className="text-[11px] text-slate-500">Invalid</p>
                      <p className="text-lg font-semibold font-mono text-red-700 tabular-nums">
                        {importSummary.errorCount}
                      </p>
                    </div>
                  </div>

                  <div className="border border-slate-200 rounded-lg overflow-x-auto max-h-96">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead className="sticky top-0 bg-slate-50 border-b border-slate-200 text-slate-500">
                        <tr>
                          <th className="py-2 px-3 whitespace-nowrap">Row</th>
                          <th className="py-2 px-3 whitespace-nowrap">Dealer ID</th>
                          <th className="py-2 px-3 whitespace-nowrap">Dealer Name</th>
                          <th className="py-2 px-3 whitespace-nowrap">Existing Status</th>
                          <th className="py-2 px-3 whitespace-nowrap">Import Action</th>
                          <th className="py-2 px-3 whitespace-nowrap">Region</th>
                          <th className="py-2 px-3 whitespace-nowrap">MC</th>
                          <th className="py-2 px-3 whitespace-nowrap">ASM</th>
                          <th className="py-2 px-3 whitespace-nowrap">Cluster</th>
                          <th className="py-2 px-3 whitespace-nowrap">Active</th>
                          <th className="py-2 px-3 whitespace-nowrap">Details / Validation</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200">
                        {importRows.map((r) => (
                          <tr
                            key={`${r.rowNumber}-${r.dealerId}`}
                            className={
                              r.importAction === 'skip'
                                ? 'bg-red-50/50'
                                : r.importAction === 'update'
                                  ? 'bg-blue-50/40'
                                  : r.importAction === 'unchanged'
                                    ? 'bg-slate-50/60'
                                    : ''
                            }
                          >
                            <td className="py-2 px-3 font-mono text-slate-500 tabular-nums whitespace-nowrap">
                              {r.rowNumber}
                            </td>
                            <td className="py-2 px-3 font-mono font-semibold text-slate-900 whitespace-nowrap">
                              {r.dealerId}
                            </td>
                            <td className="py-2 px-3 text-slate-900 min-w-[180px]">
                              {r.dealerName}
                            </td>
                            <td className="py-2 px-3 whitespace-nowrap">
                              <span
                                className={
                                  r.existingStatus === 'existing'
                                    ? 'text-blue-700 font-medium'
                                    : 'text-slate-600'
                                }
                              >
                                {r.existingStatus === 'existing' ? 'Existing' : 'New'}
                              </span>
                            </td>
                            <td className="py-2 px-3 whitespace-nowrap font-medium">
                              {r.importAction === 'insert' && (
                                <span className="text-emerald-700">Insert</span>
                              )}
                              {r.importAction === 'update' && (
                                <span className="text-blue-700">Update</span>
                              )}
                              {r.importAction === 'unchanged' && (
                                <span className="text-slate-500">Unchanged</span>
                              )}
                              {r.importAction === 'skip' && (
                                <span className="text-red-700">Skip</span>
                              )}
                            </td>
                            <td className="py-2 px-3 text-slate-700 whitespace-nowrap">{r.region}</td>
                            <td className="py-2 px-3 font-mono text-slate-700 whitespace-nowrap">{r.mc}</td>
                            <td className="py-2 px-3 text-slate-700 whitespace-nowrap">{r.asm}</td>
                            <td className="py-2 px-3 text-slate-700 whitespace-nowrap">{r.cluster}</td>
                            <td className="py-2 px-3 whitespace-nowrap">{r.isActive ? 'Active' : 'Inactive'}</td>
                            <td className="py-2 px-3 min-w-[220px]">
                              {r.error ? (
                                <span className="text-red-700 font-medium">{r.error}</span>
                              ) : r.importAction === 'update' ? (
                                <span className="text-blue-700">
                                  {r.fieldDiffs.map((d) => `${d.field}: ${d.previousValue} → ${d.updatedValue}`).join('; ')}
                                </span>
                              ) : r.importAction === 'unchanged' ? (
                                <span className="text-slate-500">No changes detected</span>
                              ) : (
                                <span className="text-emerald-700">Ready to insert</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </div>

            <div className="px-6 py-4 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-4 shrink-0">
              <span className="text-xs text-slate-500">
                Duplicate and invalid rows are excluded. Unchanged rows are skipped. Field-level audit diffs are recorded for every update.
              </span>
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => setImportModalOpen(false)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={importing || importSummary.newCount + importSummary.updateCount === 0}
                  onClick={() => void handleConfirmImport()}
                  className="px-5 py-2 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-40"
                >
                  {importing
                    ? 'Saving...'
                    : `Confirm Import (${importSummary.newCount} New, ${importSummary.updateCount} Update)`}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Individual Customer Profile & Super User Modification History Drawer */}
      {profileDealer && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex justify-end">
          <div className="w-full max-w-2xl bg-white h-[var(--app-vh,100dvh)] border-l border-slate-200 flex flex-col">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-4 shrink-0">
              <div>
                <p className="text-xs font-mono text-slate-500">{profileDealer.dealerId}</p>
                <h2 className="text-base font-semibold text-slate-900">
                  {profileDealer.dealerName}
                </h2>
              </div>
              <div className="flex items-center gap-2">
                {canEditCustomers && (
                  <>
                    <button
                      type="button"
                      onClick={() => openEditModal(profileDealer)}
                      className="px-3 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 flex items-center gap-1.5"
                    >
                      <Pencil className="w-3.5 h-3.5" />
                      <span>Edit</span>
                    </button>
                    <button
                      type="button"
                      disabled={statusBusyId === profileDealer.id}
                      onClick={() => void handleToggleActiveStatus(profileDealer)}
                      className={`px-3 py-1.5 text-xs font-medium rounded-lg border ${
                        profileDealer.isActive
                          ? 'text-amber-800 border-amber-200 bg-amber-50 hover:bg-amber-100'
                          : 'text-emerald-700 border-emerald-200 bg-emerald-50 hover:bg-emerald-100'
                      }`}
                    >
                      {profileDealer.isActive ? 'Deactivate' : 'Activate'}
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => setProfileDealer(null)}
                  className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="p-6 overflow-y-auto space-y-6 flex-1">
              {/* All 11 Customer Master Profile Fields */}
              <div className="grid grid-cols-2 gap-4 text-xs border border-slate-200 rounded-xl p-4 bg-slate-50/70">
                <div>
                  <span className="text-slate-500 block">Customer Account Code</span>
                  <span className="font-mono font-semibold text-slate-900">
                    {profileDealer.dealerId}
                  </span>
                </div>
                <div>
                  <span className="text-slate-500 block">Customer Name</span>
                  <span className="font-medium text-slate-900">{profileDealer.dealerName}</span>
                </div>
                <div className="col-span-2">
                  <span className="text-slate-500 block">Business / Company Name</span>
                  <span className="font-medium text-slate-900">
                    {profileDealer.businessName || profileDealer.dealerName}
                  </span>
                </div>
                <div>
                  <span className="text-slate-500 block">Assigned Region</span>
                  <span className="text-slate-900">{profileDealer.region}</span>
                </div>
                <div>
                  <span className="text-slate-500 block">MC</span>
                  <span className="font-mono text-slate-900">{profileDealer.mc}</span>
                </div>
                <div>
                  <span className="text-slate-500 block">Assigned Area Sales Manager</span>
                  <span className="text-slate-900">{profileDealer.asm}</span>
                </div>
                <div>
                  <span className="text-slate-500 block">Cluster</span>
                  <span className="text-slate-900">{profileDealer.cluster}</span>
                </div>
                <div>
                  <span className="text-slate-500 block">Assigned Sales Executive</span>
                  <span className="text-slate-900">
                    {profileDealer.assignedSalesExecName || '—'}
                  </span>
                  {profileDealer.assignedSalesExecEmail && (
                    <span className="block text-[11px] text-slate-500 truncate">
                      {profileDealer.assignedSalesExecEmail}
                    </span>
                  )}
                </div>
                <div>
                  <span className="text-slate-500 block">Created Date</span>
                  <span className="font-mono text-slate-900 tabular-nums">
                    {profileDealer.createdDate || '—'}
                  </span>
                </div>
                <div>
                  <span className="text-slate-500 block">Active Dealer Status</span>
                  <span
                    className={
                      profileDealer.isActive
                        ? 'font-semibold text-emerald-700'
                        : 'font-semibold text-slate-500'
                    }
                  >
                    {profileDealer.isActive ? 'Active' : 'Inactive'}
                  </span>
                </div>
                <div>
                  <span className="text-slate-500 block">Customer Login Status</span>
                  <span
                    className={
                      profileDealer.customerLoginStatus === 'active'
                        ? 'font-semibold text-blue-700'
                        : 'font-semibold text-slate-500'
                    }
                  >
                    {profileDealer.customerLoginStatus === 'active' ? 'Active (OTP Enabled)' : 'Inactive'}
                  </span>
                </div>
              </div>

              <div className="space-y-2 border-t border-slate-200 pt-4 text-xs">
                <p className="font-semibold text-slate-900">Authorized Contact & Tax Details</p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-slate-700">
                  <div>
                    <span className="text-slate-500 block">Authorized Email Address</span>
                    <span className="break-all">{profileDealer.email || '—'}</span>
                    <span
                      className={`block text-[10px] font-medium mt-0.5 ${
                        profileDealer.emailAuthorized ? 'text-emerald-700' : 'text-amber-700'
                      }`}
                    >
                      {profileDealer.emailAuthorized ? 'Email Authorized' : 'Not yet authorized'}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500 block">Contact Number</span>
                    <span>{profileDealer.phone || '—'}</span>
                    <span
                      className={`block text-[10px] font-medium mt-0.5 ${
                        profileDealer.phoneAuthorized ? 'text-emerald-700' : 'text-amber-700'
                      }`}
                    >
                      {profileDealer.phoneAuthorized ? 'Phone Authorized' : 'Not yet authorized'}
                    </span>
                  </div>
                  <div className="sm:col-span-2">
                    <span className="text-slate-500 block">Full Business Address</span>
                    <span>{profileDealer.address || '—'}</span>
                  </div>
                  <div>
                    <span className="text-slate-500 block">Taxation Number (TIN)</span>
                    <span className="font-mono">{profileDealer.taxId || '—'}</span>
                  </div>
                </div>
              </div>

              <div className="text-xs text-slate-500 border-t border-slate-200 pt-4 flex flex-wrap justify-between gap-2">
                <span>Created by: {profileDealer.createdByEmail || '—'}</span>
                <span>
                  Last updated by:{' '}
                  {profileDealer.updatedByEmail || profileDealer.createdByEmail || '—'}
                </span>
              </div>

              {/* Portal Onboarding Link, Temporary Password & Two-Step Verification (Super User & Master User) */}
              {(isSuperAdmin || userProfile.role === 'master_user' || userProfile.role === 'manager') && (
                <div className="border-t border-slate-200 pt-4 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold text-slate-900">
                      One-Time Link, Temporary Password &amp; 2-Step Verification
                    </h3>
                  </div>
                  {portalProfileLoading ? (
                    <div className="p-4 rounded-xl border border-slate-200 bg-slate-50 text-xs text-slate-500">
                      Loading portal onboarding and verification details...
                    </div>
                  ) : portalProfileError ? (
                    <div className="p-3 rounded-xl border border-red-200 bg-red-50 text-xs text-red-700">
                      {portalProfileError}
                    </div>
                  ) : portalProfile ? (
                    <CustomerPortalProfilePanel
                      compact
                      firebaseUser={auth.currentUser}
                      userProfile={userProfile}
                      isSuperAdmin={isSuperAdmin}
                      customer={portalProfile}
                      onCustomerUpdated={(updated) => {
                        setPortalProfile(updated);
                        upsertLocal({
                          ...profileDealer,
                          email: updated.email || profileDealer.email,
                          phone: updated.phone || profileDealer.phone,
                          emailAuthorized: Boolean(updated.emailAuthorized),
                          phoneAuthorized: Boolean(updated.phoneAuthorized),
                        });
                      }}
                      onStatusToast={(msg) => setActionBanner(msg)}
                      onErrorToast={(msg) => setActionError(msg)}
                    />
                  ) : null}
                </div>
              )}

              {/* Super User Modification History */}
              {isSuperAdmin && (
                <div className="border-t border-slate-200 pt-4 space-y-3">
                  <div className="flex items-center gap-2">
                    <History className="w-4 h-4 text-slate-600" />
                    <h3 className="text-sm font-semibold text-slate-900">
                      Customer Modification History (Super User Audit)
                    </h3>
                  </div>

                  {historyLoading ? (
                    <div className="text-xs text-slate-500">Loading modification history...</div>
                  ) : profileHistory.length === 0 ? (
                    <div className="text-xs text-slate-500">
                      No audit modification events recorded for this dealer yet.
                    </div>
                  ) : (
                    <div className="border border-slate-200 rounded-lg overflow-x-auto">
                      <table className="w-full text-left border-collapse text-xs">
                        <thead>
                          <tr className="bg-slate-50 border-b border-slate-200 text-slate-500">
                            <th className="py-2 px-3 whitespace-nowrap">Timestamp</th>
                            <th className="py-2 px-3 whitespace-nowrap">Dealer ID</th>
                            <th className="py-2 px-3 whitespace-nowrap">Field Modified</th>
                            <th className="py-2 px-3 whitespace-nowrap">Previous → Updated</th>
                            <th className="py-2 px-3 whitespace-nowrap">Modified By</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-200">
                          {profileHistory.map((log) => (
                            <tr key={log.id}>
                              <td className="py-2 px-3 font-mono text-slate-500 whitespace-nowrap tabular-nums">
                                {formatTimestamp(log.createdAt)}
                              </td>
                              <td className="py-2 px-3 font-mono text-slate-800 whitespace-nowrap">
                                {log.dealerId || profileDealer.dealerId}
                              </td>
                              <td className="py-2 px-3 font-medium text-slate-900 whitespace-nowrap">
                                {log.fieldModified || log.action}
                              </td>
                              <td className="py-2 px-3 text-slate-700">
                                {log.previousValue || log.updatedValue ? (
                                  <span>
                                    <span className="text-slate-500">{log.previousValue || '—'}</span>{' '}
                                    →{' '}
                                    <span className="font-medium text-slate-900">
                                      {log.updatedValue || '—'}
                                    </span>
                                  </span>
                                ) : (
                                  log.summary
                                )}
                              </td>
                              <td className="py-2 px-3 text-slate-700 whitespace-nowrap">
                                <div>{log.actorName || log.actorEmail}</div>
                                <div className="font-mono text-[10px] text-slate-500">
                                  {log.actorUid}
                                </div>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Customer Import History Summary Modal */}
      {selectedImportHistory && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div className="w-full max-w-lg bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-4">
              <div>
                <p className="text-xs font-mono text-slate-500">
                  {selectedImportHistory.importRefNumber}
                </p>
                <h2 className="text-base font-semibold text-slate-900">Import Summary</h2>
              </div>
              <button
                type="button"
                onClick={() => setSelectedImportHistory(null)}
                className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-6 space-y-4 text-xs">
              <div className="grid grid-cols-2 gap-3 p-4 bg-slate-50 border border-slate-200 rounded-lg">
                <div>
                  <span className="text-slate-500 block">File Name</span>
                  <span className="font-medium text-slate-900 break-all">
                    {selectedImportHistory.fileName}
                  </span>
                </div>
                <div>
                  <span className="text-slate-500 block">Import Status</span>
                  <span className="font-semibold capitalize text-slate-900">
                    {selectedImportHistory.status}
                  </span>
                </div>
                <div>
                  <span className="text-slate-500 block">Imported By</span>
                  <span className="font-medium text-slate-900">
                    {selectedImportHistory.importedByName}
                  </span>
                  <span className="block font-mono text-[10px] text-slate-500">
                    {selectedImportHistory.importedByEmail}
                  </span>
                </div>
                <div>
                  <span className="text-slate-500 block">Import Date & Time</span>
                  <span className="font-mono text-slate-900">
                    {formatTimestamp(selectedImportHistory.createdAt)}
                  </span>
                </div>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
                <div className="p-3 border border-slate-200 rounded-lg">
                  <span className="text-slate-500 block">Uploaded</span>
                  <span className="text-base font-semibold font-mono tabular-nums text-slate-900">
                    {selectedImportHistory.totalUploaded}
                  </span>
                </div>
                <div className="p-3 border border-slate-200 rounded-lg">
                  <span className="text-slate-500 block">Created</span>
                  <span className="text-base font-semibold font-mono tabular-nums text-emerald-700">
                    {selectedImportHistory.importedCount}
                  </span>
                </div>
                <div className="p-3 border border-slate-200 rounded-lg">
                  <span className="text-slate-500 block">Updated</span>
                  <span className="text-base font-semibold font-mono tabular-nums text-blue-700">
                    {selectedImportHistory.updatedCount}
                  </span>
                </div>
                <div className="p-3 border border-slate-200 rounded-lg">
                  <span className="text-slate-500 block">Unchanged</span>
                  <span className="text-base font-semibold font-mono tabular-nums text-slate-600">
                    {selectedImportHistory.unchangedCount}
                  </span>
                </div>
                <div className="p-3 border border-slate-200 rounded-lg">
                  <span className="text-slate-500 block">Failed</span>
                  <span className="text-base font-semibold font-mono tabular-nums text-red-700">
                    {selectedImportHistory.invalidCount + selectedImportHistory.duplicateCount}
                  </span>
                </div>
              </div>
              {selectedImportHistory.notes && (
                <p className="text-slate-600 border-t border-slate-200 pt-3">
                  {selectedImportHistory.notes}
                </p>
              )}
              <div className="flex justify-end pt-2">
                <button
                  type="button"
                  onClick={() => setSelectedImportHistory(null)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
