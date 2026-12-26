import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  collection,
  doc,
  getDocs,
  orderBy,
  query,
  serverTimestamp,
  where,
  writeBatch,
} from '../lib/awsDbClient';
import {
  ArrowRight,
  ArrowRightLeft,
  Calendar,
  CheckCircle2,
  ChevronDown,
  Clock,
  Download,
  FileSpreadsheet,
  FileText,
  Lock,
  Package,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Tag,
  Trash2,
  Truck,
  X,
  XCircle,
} from 'lucide-react';
import { buildAuditPayload, createUniqueAuditLogId } from '../lib/audit';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import {
  buildCombinedOrdersPdfArrayBuffer,
  buildOrdersExcelArrayBuffer,
  buildSingleOrderPdfArrayBuffer,
  type OrderDocumentPayload,
} from '../lib/orderDocBuilder';
import {
  canAccessItemMasterModule,
  canCreateOrEditSalesOrders,
} from '../lib/permissions';
import {
  calculateStockMetrics,
  dispatchOrderStock,
  formatStockQty,
} from '../lib/stockService';
import {
  formatTimestamp,
  formatWeight,
  getCompetitorCodesForItem,
} from '../lib/validation';
import {
  DEFAULT_ASSIGNED_STAFF_NAME,
  LOCKED_ORDER_STATUSES,
  SALES_ORDER_STATUSES,
  TERMINAL_ORDER_STATUSES,
  type CustomerMasterRecord,
  type ItemCodeConversionRecord,
  type ItemMasterRecord,
  type OrderLineItem,
  type OrderPriority,
  type OrderRecord,
  type OrderSeries,
  type OrderStatus,
  type StockBalanceRecord,
  type StockItemRecord,
  type UserAccount,
} from '../types';
import { CreateOrderMenuButton } from './CreateOrderMenuButton';
import { ItemCodeConversionView } from './ItemCodeConversionView';
import { SalesOrderModal } from './SalesOrderModal';
import { SearchableCombobox, type ComboboxOption } from './SearchableCombobox';

interface OrdersViewProps {
  orders: OrderRecord[];
  ordersLoading: boolean;
  ordersTotalCount?: number | null;
  hasMoreOrders?: boolean;
  loadingMoreOrders?: boolean;
  onLoadMoreOrders?: () => void;
  onRefreshOrders?: () => void;
  onRefreshCatalogs?: () => void;
  userProfile: UserAccount;
  isSuperAdmin: boolean;
  teamUsers: UserAccount[];
  itemsCatalog: ItemMasterRecord[];
  customersCatalog: CustomerMasterRecord[];
  conversionsCatalog: ItemCodeConversionRecord[];
  stockBalances?: StockBalanceRecord[];
  stockItems?: StockItemRecord[];
  externalCreateTrigger: { nonce: number; series: OrderSeries };
}

const STATUS_META: Record<
  OrderStatus,
  {
    label: string;
    shortLabel: string;
    colorClass: string;
    icon: React.ComponentType<{ className?: string }>;
  }
> = {
  draft: { label: 'Draft', shortLabel: 'Draft', colorClass: 'text-slate-600', icon: Clock },
  confirmed_pending_admin: {
    label: 'Confirmed / Pending Sales Admin Review',
    shortLabel: 'Pending Review',
    colorClass: 'text-amber-700',
    icon: Clock,
  },
  sales_admin_confirmed: {
    label: 'Sales Admin Confirmed',
    shortLabel: 'Confirmed',
    colorClass: 'text-blue-700',
    icon: ShieldCheck,
  },
  processing: {
    label: 'Processing',
    shortLabel: 'Processing',
    colorClass: 'text-indigo-700',
    icon: Package,
  },
  ready_for_delivery: {
    label: 'Ready for Delivery',
    shortLabel: 'Ready',
    colorClass: 'text-cyan-700',
    icon: Package,
  },
  dispatched: {
    label: 'Dispatched',
    shortLabel: 'Dispatched',
    colorClass: 'text-sky-700',
    icon: Truck,
  },
  delivered: {
    label: 'Delivered',
    shortLabel: 'Delivered',
    colorClass: 'text-emerald-700',
    icon: CheckCircle2,
  },
  cancelled: {
    label: 'Cancelled',
    shortLabel: 'Cancelled',
    colorClass: 'text-red-700',
    icon: XCircle,
  },
  // Legacy status fallbacks
  pending: {
    label: 'Confirmed / Pending Sales Admin Review',
    shortLabel: 'Pending Review',
    colorClass: 'text-amber-700',
    icon: Clock,
  },
  confirmed: {
    label: 'Sales Admin Confirmed',
    shortLabel: 'Confirmed',
    colorClass: 'text-blue-700',
    icon: CheckCircle2,
  },
  shipped: {
    label: 'Dispatched',
    shortLabel: 'Dispatched',
    colorClass: 'text-sky-700',
    icon: Truck,
  },
};

const NEXT_STATUS: Partial<Record<OrderStatus, OrderStatus>> = {
  sales_admin_confirmed: 'processing',
  processing: 'ready_for_delivery',
  ready_for_delivery: 'dispatched',
  dispatched: 'delivered',
  // Legacy progression
  confirmed: 'processing',
  shipped: 'delivered',
};

function triggerBrowserDownload(buffer: ArrayBuffer, filename: string, mimeType: string) {
  const blob = new Blob([buffer], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

function getOrderDateString(order: OrderRecord): string {
  if (order.orderDate && /^\d{4}-\d{2}-\d{2}$/.test(order.orderDate)) {
    return order.orderDate;
  }
  if (order.createdAt && typeof order.createdAt.toDate === 'function') {
    return order.createdAt.toDate().toISOString().slice(0, 10);
  }
  return '';
}

export const OrdersView: React.FC<OrdersViewProps> = ({
  orders,
  ordersLoading,
  ordersTotalCount = null,
  hasMoreOrders = false,
  loadingMoreOrders = false,
  onLoadMoreOrders,
  onRefreshOrders,
  onRefreshCatalogs,
  userProfile,
  isSuperAdmin,
  teamUsers,
  itemsCatalog,
  customersCatalog,
  conversionsCatalog,
  stockBalances = [],
  stockItems = [],
  externalCreateTrigger,
}) => {
  // Dashboard Filters
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | OrderStatus>('all');
  const [priorityFilter, setPriorityFilter] = useState<'all' | OrderPriority>('all');
  const [tagFilter, setTagFilter] = useState<string>('all');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [selectedExecIds, setSelectedExecIds] = useState<string[]>([]);
  const [execPopoverOpen, setExecPopoverOpen] = useState(false);
  const [customerFilter, setCustomerFilter] = useState('');

  // Modal, Drawer, Bulk Selection & Admin Confirmation State
  const [modalOpen, setModalOpen] = useState(false);
  const [modalInitialSeries, setModalInitialSeries] = useState<OrderSeries>('PR');
  const [editingOrder, setEditingOrder] = useState<OrderRecord | null>(null);
  const [selectedOrder, setSelectedOrder] = useState<OrderRecord | null>(null);
  const [drawerLines, setDrawerLines] = useState<OrderLineItem[]>([]);
  const [drawerLinesLoading, setDrawerLinesLoading] = useState(false);
  const [drawerDeliveryDate, setDrawerDeliveryDate] = useState('');
  const [adminActionBusy, setAdminActionBusy] = useState(false);

  const [selectedOrderIds, setSelectedOrderIds] = useState<string[]>([]);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmBanner, setConfirmBanner] = useState<{
    message: string;
    orderPayload: OrderRecord;
    lines: OrderLineItem[];
  } | null>(null);
  const [exportBusy, setExportBusy] = useState(false);
  const [conversionsModalOpen, setConversionsModalOpen] = useState(false);

  const execDropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (execDropdownRef.current && !execDropdownRef.current.contains(e.target as Node)) {
        setExecPopoverOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const isSalesAdmin = isSuperAdmin || userProfile.role === 'manager';
  const canWriteOrders = canCreateOrEditSalesOrders(userProfile, isSuperAdmin);
  const canManageConversions = canAccessItemMasterModule(userProfile, isSuperAdmin);

  const lastTriggerRef = useRef(externalCreateTrigger.nonce);
  useEffect(() => {
    if (externalCreateTrigger.nonce !== lastTriggerRef.current) {
      lastTriggerRef.current = externalCreateTrigger.nonce;
      if (canWriteOrders) {
        setEditingOrder(null);
        setModalInitialSeries(externalCreateTrigger.series);
        setModalOpen(true);
      }
    }
  }, [externalCreateTrigger, canWriteOrders]);

  // Load line items when inspecting an order in the Side Drawer
  useEffect(() => {
    if (!selectedOrder) {
      setDrawerLines([]);
      setDrawerDeliveryDate('');
      return;
    }
    setDrawerDeliveryDate(selectedOrder.deliveryDate || '');
    setDrawerLinesLoading(true);
    void getDocs(
      query(
        collection(db, 'orders', selectedOrder.id, 'items'),
        where('lineNumber', '>=', 1),
        orderBy('lineNumber', 'asc')
      )
    )
      .then((snap) => {
        setDrawerLines(
          snap.docs.map((d) => ({
            id: d.id,
            ...(d.data() as Omit<OrderLineItem, 'id'>),
          }))
        );
      })
      .catch(() => setDrawerLines([]))
      .finally(() => setDrawerLinesLoading(false));
  }, [selectedOrder]);

  // Distinct Sales Executives list from teamUsers + orders
  const salesExecutives = useMemo(() => {
    const map = new Map<string, string>();
    for (const u of teamUsers) {
      map.set(u.uid, `${u.displayName} (${u.email})`);
    }
    for (const o of orders) {
      const uid = o.salesExecutiveId || o.createdBy;
      const label = o.salesExecutiveName
        ? `${o.salesExecutiveName} (${o.createdByEmail})`
        : o.createdByEmail;
      if (uid && !map.has(uid)) {
        map.set(uid, label);
      }
    }
    return Array.from(map.entries()).map(([uid, label]) => ({ uid, label }));
  }, [teamUsers, orders]);

  // Customer filter options from Customer Master + orders
  const customerFilterOptions = useMemo<ComboboxOption<string>[]>(() => {
    const map = new Map<string, { name: string; code: string }>();
    for (const c of customersCatalog) {
      const name = c.dealerName || c.customerName;
      const code = c.dealerId || c.customerCode;
      map.set(name.toLowerCase(), { name, code });
    }
    for (const o of orders) {
      const key = o.customerName.toLowerCase();
      if (!map.has(key)) {
        map.set(key, { name: o.customerName, code: o.customerCode || '' });
      }
    }
    return Array.from(map.values()).map((c) => ({
      id: c.name,
      primaryText: c.code ? `${c.name} (${c.code})` : c.name,
      searchText: `${c.code} ${c.name}`,
      data: c.name,
    }));
  }, [customersCatalog, orders]);

  const itemByCode = useMemo(() => {
    const map = new Map<string, ItemMasterRecord>();
    for (const item of itemsCatalog) {
      map.set(item.itemCode.trim().toUpperCase(), item);
    }
    return map;
  }, [itemsCatalog]);

  const stockByCode = useMemo(() => {
    const map = new Map<string, StockBalanceRecord>();
    for (const b of stockBalances) {
      map.set(b.itemCode.trim().toUpperCase(), b);
    }
    return map;
  }, [stockBalances]);

  const availableTags = useMemo(() => {
    const set = new Set<string>();
    for (const o of orders) {
      if (o.specialTag && o.specialTag.trim()) set.add(o.specialTag.trim());
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [orders]);

  const filteredOrders = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return orders.filter((order) => {
      if (statusFilter !== 'all' && order.status !== statusFilter) return false;
      if (priorityFilter !== 'all' && order.priority !== priorityFilter) return false;
      if (tagFilter !== 'all') {
        if (tagFilter === '__none__' && order.specialTag) return false;
        if (tagFilter !== '__none__' && (order.specialTag || '') !== tagFilter) return false;
      }

      const ordDate = getOrderDateString(order);
      if (dateFrom && ordDate && ordDate < dateFrom) return false;
      if (dateTo && ordDate && ordDate > dateTo) return false;

      if (selectedExecIds.length > 0) {
        const execId = order.salesExecutiveId || order.createdBy;
        if (!selectedExecIds.includes(execId)) return false;
      }

      if (
        customerFilter &&
        (order.customerName || '').toLowerCase() !== customerFilter.toLowerCase()
      ) {
        return false;
      }

      if (!q) return true;
      return (
        (order.orderNumber || '').toLowerCase().includes(q) ||
        (order.customerName || '').toLowerCase().includes(q) ||
        (order.customerEmail || '').toLowerCase().includes(q) ||
        (order.itemSummary || '').toLowerCase().includes(q) ||
        (order.salesExecutiveName || '').toLowerCase().includes(q) ||
        (order.specialTag || '').toLowerCase().includes(q) ||
        (order.assignedStaffName || '').toLowerCase().includes(q)
      );
    });
  }, [
    orders,
    searchQuery,
    statusFilter,
    priorityFilter,
    tagFilter,
    dateFrom,
    dateTo,
    selectedExecIds,
    customerFilter,
  ]);

  const hasActiveFilters = Boolean(
    searchQuery ||
      statusFilter !== 'all' ||
      priorityFilter !== 'all' ||
      tagFilter !== 'all' ||
      dateFrom ||
      dateTo ||
      selectedExecIds.length > 0 ||
      customerFilter
  );

  const handleClearFilters = () => {
    setSearchQuery('');
    setStatusFilter('all');
    setPriorityFilter('all');
    setTagFilter('all');
    setDateFrom('');
    setDateTo('');
    setSelectedExecIds([]);
    setCustomerFilter('');
  };

  // KPIs reflect filtered Sales Orders dynamically per Requirement 3
  const kpis = useMemo(() => {
    const totalCount = filteredOrders.length;
    const activeOrders = filteredOrders.filter((o) => !TERMINAL_ORDER_STATUSES.includes(o.status));
    const totalQty = activeOrders.reduce((sum, o) => sum + (Number(o.quantity) || 0), 0);
    const totalWeightKg = activeOrders.reduce((sum, o) => sum + (Number(o.totalWeight) || 0), 0);
    const pendingAdminCount = filteredOrders.filter(
      (o) => o.status === 'confirmed_pending_admin' || o.status === 'pending'
    ).length;
    const deliveredCount = filteredOrders.filter((o) => o.status === 'delivered').length;
    const completionRate = totalCount > 0 ? Math.round((deliveredCount / totalCount) * 100) : 0;

    return {
      totalCount,
      activeCount: activeOrders.length,
      totalQty,
      totalWeightKg,
      pendingAdminCount,
      completionRate,
    };
  }, [filteredOrders]);

  const fetchOrderPayloads = async (targetOrders: OrderRecord[]): Promise<OrderDocumentPayload[]> => {
    return Promise.all(
      targetOrders.map(async (order) => {
        const snap = await getDocs(
          query(
            collection(db, 'orders', order.id, 'items'),
            where('lineNumber', '>=', 1),
            orderBy('lineNumber', 'asc')
          )
        );
        const lines: OrderLineItem[] = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<OrderLineItem, 'id'>),
        }));
        return { order, lines };
      })
    );
  };

  const handleDownloadSinglePdf = async (order: OrderRecord, knownLines?: OrderLineItem[]) => {
    setExportBusy(true);
    setActionError(null);
    try {
      const payloads = knownLines
        ? [{ order, lines: knownLines }]
        : await fetchOrderPayloads([order]);
      const buf = buildSingleOrderPdfArrayBuffer(payloads[0]);
      triggerBrowserDownload(buf, `SalesOrder_${order.orderNumber}.pdf`, 'application/pdf');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to generate Sales Order PDF.');
    } finally {
      setExportBusy(false);
    }
  };

  const handleDownloadSingleExcel = async (order: OrderRecord, knownLines?: OrderLineItem[]) => {
    setExportBusy(true);
    setActionError(null);
    try {
      const payloads = knownLines
        ? [{ order, lines: knownLines }]
        : await fetchOrderPayloads([order]);
      const buf = await buildOrdersExcelArrayBuffer(payloads);
      triggerBrowserDownload(
        buf,
        `SalesOrder_${order.orderNumber}.xlsx`,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to generate Sales Order Excel.');
    } finally {
      setExportBusy(false);
    }
  };

  const handleBulkExport = async (format: 'excel' | 'combined_pdf' | 'individual_pdfs') => {
    const selected = filteredOrders.filter((o) => selectedOrderIds.includes(o.id));
    if (selected.length === 0) return;
    setExportBusy(true);
    setActionError(null);
    try {
      const payloads = await fetchOrderPayloads(selected);
      if (format === 'excel') {
        const buf = await buildOrdersExcelArrayBuffer(payloads);
        triggerBrowserDownload(
          buf,
          `UltraAluminium_SalesOrders_${new Date().toISOString().slice(0, 10)}.xlsx`,
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        );
      } else if (format === 'combined_pdf') {
        const buf = buildCombinedOrdersPdfArrayBuffer(payloads);
        triggerBrowserDownload(
          buf,
          `UltraAluminium_SalesOrders_Combined_${new Date().toISOString().slice(0, 10)}.pdf`,
          'application/pdf'
        );
      } else {
        for (const p of payloads) {
          const buf = buildSingleOrderPdfArrayBuffer(p);
          triggerBrowserDownload(
            buf,
            `SalesOrder_${p.order.orderNumber}.pdf`,
            'application/pdf'
          );
        }
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Bulk export failed.');
    } finally {
      setExportBusy(false);
    }
  };

  const handleSalesAdminConfirmOrder = async (order: OrderRecord, deliveryDate: string) => {
    if (!isSalesAdmin) return;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(deliveryDate)) {
      setActionError('Please enter a valid expected Delivery Date before confirming.');
      return;
    }

    setAdminActionBusy(true);
    setActionError(null);
    try {
      const confirmedAtIso = new Date().toISOString();
      const batch = writeBatch(db);
      batch.update(doc(db, 'orders', order.id), {
        deliveryDate,
        status: 'sales_admin_confirmed',
        isLocked: true,
        adminConfirmedBy: userProfile.email,
        adminConfirmedAt: confirmedAtIso,
        updatedAt: serverTimestamp(),
      });
      batch.set(
        doc(collection(db, 'auditLogs'), createUniqueAuditLogId()),
        buildAuditPayload({
          actorUid: userProfile.uid,
          actorEmail: userProfile.email,
          action: 'ORDER_CONFIRMED_ADMIN',
          targetType: 'order',
          targetId: order.id,
          summary: `Sales Admin confirmed & locked ${order.orderNumber} with Delivery Date ${deliveryDate}`,
        })
      );
      await batch.commit();

      if (selectedOrder?.id === order.id) {
        setSelectedOrder({
          ...order,
          deliveryDate,
          status: 'sales_admin_confirmed',
          isLocked: true,
          adminConfirmedBy: userProfile.email,
          adminConfirmedAt: confirmedAtIso,
        });
      }
      onRefreshOrders?.();
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.UPDATE, `orders/${order.id}`);
      } catch (wrapped) {
        setActionError(wrapped instanceof Error ? wrapped.message : 'Unable to confirm order.');
      }
    } finally {
      setAdminActionBusy(false);
    }
  };

  const handleUpdateDeliveryDate = async (order: OrderRecord, deliveryDate: string) => {
    if (!isSalesAdmin || !/^\d{4}-\d{2}-\d{2}$/.test(deliveryDate)) return;
    setAdminActionBusy(true);
    setActionError(null);
    try {
      const batch = writeBatch(db);
      batch.update(doc(db, 'orders', order.id), {
        deliveryDate,
        updatedAt: serverTimestamp(),
      });
      batch.set(
        doc(collection(db, 'auditLogs'), createUniqueAuditLogId()),
        buildAuditPayload({
          actorUid: userProfile.uid,
          actorEmail: userProfile.email,
          action: 'ORDER_DELIVERY_UPDATED',
          targetType: 'order',
          targetId: order.id,
          summary: `Updated Delivery Date for ${order.orderNumber} to ${deliveryDate}`,
        })
      );
      await batch.commit();
      if (selectedOrder?.id === order.id) {
        setSelectedOrder({ ...order, deliveryDate });
      }
      onRefreshOrders?.();
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.UPDATE, `orders/${order.id}`);
      } catch (wrapped) {
        setActionError(wrapped instanceof Error ? wrapped.message : 'Unable to update delivery date.');
      }
    } finally {
      setAdminActionBusy(false);
    }
  };

  const handleAdvanceStatus = async (order: OrderRecord, nextStatus: OrderStatus) => {
    if (!isSalesAdmin) return;
    setActionError(null);
    try {
      const batch = writeBatch(db);
      batch.update(doc(db, 'orders', order.id), {
        status: nextStatus,
        updatedAt: serverTimestamp(),
      });
      batch.set(
        doc(collection(db, 'auditLogs'), createUniqueAuditLogId()),
        buildAuditPayload({
          actorUid: userProfile.uid,
          actorEmail: userProfile.email,
          action: 'ORDER_STATUS_CHANGED',
          targetType: 'order',
          targetId: order.id,
          summary: `Changed Sales Order ${order.orderNumber} status from ${order.status} to ${nextStatus}`,
        })
      );
      await batch.commit();

      // Automatically sync stock on dispatch or delivery (if skipped)
      const needsDispatchDeduction =
        (nextStatus === 'dispatched' || nextStatus === 'delivered' || nextStatus === 'shipped') &&
        order.status !== 'dispatched' &&
        order.status !== 'delivered' &&
        order.status !== 'shipped';

      if (needsDispatchDeduction) {
        try {
          const payloads = await fetchOrderPayloads([order]);
          const orderLines = payloads[0]?.lines || [];
          if (orderLines.length > 0) {
            await dispatchOrderStock({
              orderId: order.id,
              orderNumber: order.orderNumber,
              customerCode: order.customerCode || '',
              customerName: order.customerName,
              orderDate: getOrderDateString(order),
              lines: orderLines,
              itemsCatalog,
              actor: {
                uid: userProfile.uid,
                email: userProfile.email,
                displayName: userProfile.displayName,
              },
            });
            onRefreshCatalogs?.();
          }
        } catch (stockErr) {
          console.error('Status stock sync warning:', stockErr);
        }
      }

      if (selectedOrder?.id === order.id) {
        setSelectedOrder({ ...order, status: nextStatus });
      }
      onRefreshOrders?.();
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.UPDATE, `orders/${order.id}`);
      } catch (wrapped) {
        setActionError(wrapped instanceof Error ? wrapped.message : 'Failed to update status.');
      }
    }
  };

  const handleDeleteOrder = async (order: OrderRecord) => {
    setActionError(null);
    try {
      const linesSnap = await getDocs(collection(db, 'orders', order.id, 'items'));
      const itemRefs = linesSnap.docs.map((d) => d.ref);
      const CHUNK_LIMIT = 440;

      if (itemRefs.length <= CHUNK_LIMIT) {
        const batch = writeBatch(db);
        for (const ref of itemRefs) {
          batch.delete(ref);
        }
        batch.delete(doc(db, 'orders', order.id));
        batch.set(
          doc(collection(db, 'auditLogs'), createUniqueAuditLogId()),
          buildAuditPayload({
            actorUid: userProfile.uid,
            actorEmail: userProfile.email,
            action: 'ORDER_DELETED',
            targetType: 'order',
            targetId: order.id,
            summary: `Deleted Sales Order ${order.orderNumber} (${order.customerName})`,
          })
        );
        await batch.commit();
      } else {
        for (let i = 0; i < itemRefs.length; i += CHUNK_LIMIT) {
          const slice = itemRefs.slice(i, i + CHUNK_LIMIT);
          const isFinalChunk = i + CHUNK_LIMIT >= itemRefs.length;
          const batch = writeBatch(db);
          for (const ref of slice) {
            batch.delete(ref);
          }
          if (isFinalChunk) {
            batch.delete(doc(db, 'orders', order.id));
            batch.set(
              doc(collection(db, 'auditLogs'), createUniqueAuditLogId()),
              buildAuditPayload({
                actorUid: userProfile.uid,
                actorEmail: userProfile.email,
                action: 'ORDER_DELETED',
                targetType: 'order',
                targetId: order.id,
                summary: `Deleted Sales Order ${order.orderNumber} (${order.customerName})`,
              })
            );
          }
          await batch.commit();
        }
      }

      setConfirmDeleteId(null);
      if (selectedOrder?.id === order.id) setSelectedOrder(null);
      onRefreshOrders?.();
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.DELETE, `orders/${order.id}`);
      } catch (wrapped) {
        setActionError(wrapped instanceof Error ? wrapped.message : 'Unable to delete sales order.');
      }
    }
  };

  const toggleOrderSelected = (id: string) => {
    setSelectedOrderIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const allFilteredSelected =
    filteredOrders.length > 0 && filteredOrders.every((o) => selectedOrderIds.includes(o.id));

  const toggleSelectAllFiltered = () => {
    if (allFilteredSelected) {
      setSelectedOrderIds([]);
    } else {
      setSelectedOrderIds(filteredOrders.map((o) => o.id));
    }
  };

  return (
    <div className="space-y-6">
      {/* KPI Strip — Botanical Frosted Glass Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="glass-card rounded-2xl p-5 flex items-start justify-between gap-3">
          <div className="space-y-1 min-w-0">
            <p className="text-xs font-medium text-slate-500">Total Sales Orders</p>
            <p className="text-2xl font-bold text-slate-900 font-mono tabular-nums">
              {hasActiveFilters ? kpis.totalCount : (ordersTotalCount ?? kpis.totalCount)}
            </p>
            <p className="text-xs text-slate-500 tabular-nums">
              {kpis.activeCount} active in loaded view
            </p>
          </div>
          <div className="w-10 h-10 rounded-full glass-icon-orb flex items-center justify-center shrink-0">
            <FileText className="w-4 h-4" />
          </div>
        </div>

        <div className="glass-card rounded-2xl p-5 flex items-start justify-between gap-3">
          <div className="space-y-1 min-w-0">
            <p className="text-xs font-medium text-slate-500">Active Tonnage & Units</p>
            <p className="text-2xl font-bold text-slate-900 font-mono tabular-nums">
              {formatWeight(kpis.totalWeightKg)}
            </p>
            <p className="text-xs text-slate-500 font-mono tabular-nums">
              {kpis.totalQty.toLocaleString()} total units
            </p>
          </div>
          <div className="w-10 h-10 rounded-full glass-icon-orb flex items-center justify-center shrink-0">
            <Package className="w-4 h-4" />
          </div>
        </div>

        <div className="glass-card rounded-2xl p-5 flex items-start justify-between gap-3">
          <div className="space-y-1 min-w-0">
            <p className="text-xs font-medium text-slate-500">Pending Sales Admin Review</p>
            <p className="text-2xl font-bold text-amber-700 font-mono tabular-nums">
              {kpis.pendingAdminCount}
            </p>
            <p className="text-xs text-slate-500">Awaiting delivery date & lock</p>
          </div>
          <div className="w-10 h-10 rounded-full glass-icon-orb flex items-center justify-center shrink-0">
            <Clock className="w-4 h-4 text-amber-700" />
          </div>
        </div>

        <div className="glass-card rounded-2xl p-5 flex items-start justify-between gap-3">
          <div className="space-y-1 min-w-0">
            <p className="text-xs font-medium text-slate-500">Delivered Rate</p>
            <p className="text-2xl font-bold text-emerald-700 font-mono tabular-nums">
              {kpis.completionRate}%
            </p>
            <p className="text-xs text-slate-500">Completed vs filtered orders</p>
          </div>
          <div className="w-10 h-10 rounded-full glass-icon-orb flex items-center justify-center shrink-0">
            <CheckCircle2 className="w-4 h-4 text-emerald-700" />
          </div>
        </div>
      </div>

      {confirmBanner && (
        <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-start gap-2.5 text-xs text-emerald-900">
            <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
            <span>{confirmBanner.message}</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() =>
                void handleDownloadSinglePdf(confirmBanner.orderPayload, confirmBanner.lines)
              }
              className="px-3 py-1.5 text-xs font-medium text-slate-900 bg-white border border-emerald-300 rounded-lg hover:bg-emerald-100 flex items-center gap-1.5"
            >
              <FileText className="w-3.5 h-3.5" />
              <span>Download PDF</span>
            </button>
            <button
              type="button"
              onClick={() =>
                void handleDownloadSingleExcel(confirmBanner.orderPayload, confirmBanner.lines)
              }
              className="px-3 py-1.5 text-xs font-medium text-slate-900 bg-white border border-emerald-300 rounded-lg hover:bg-emerald-100 flex items-center gap-1.5"
            >
              <FileSpreadsheet className="w-3.5 h-3.5" />
              <span>Download Excel</span>
            </button>
            <button
              type="button"
              onClick={() => setConfirmBanner(null)}
              className="p-1.5 text-emerald-800 hover:text-emerald-950"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {actionError && (
        <div className="p-3.5 rounded-lg bg-red-50 border border-red-200 flex items-center justify-between gap-4 text-xs text-red-700">
          <span>{actionError}</span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="text-red-700 hover:text-red-900 font-medium whitespace-nowrap"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Workspace Toolbar & Multi-Filter Controls */}
      <div className="glass-panel rounded-2xl">
        <div className="p-4 border-b border-slate-200 space-y-3">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2.5 flex-1">
              <div className="relative flex-1 min-w-[160px] w-full sm:w-auto max-w-xs">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search serial #, customer, item..."
                  className="w-full pl-9 pr-3.5 py-2 text-xs sm:text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              {/* Date Range Filter */}
              <div className="flex items-center gap-1.5">
                <input
                  type="date"
                  aria-label="From Date"
                  title="From Date"
                  value={dateFrom}
                  onChange={(e) => setDateFrom(e.target.value)}
                  className="px-2.5 py-2 text-xs font-mono border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
                <span className="text-xs text-slate-400">to</span>
                <input
                  type="date"
                  aria-label="To Date"
                  title="To Date"
                  value={dateTo}
                  onChange={(e) => setDateTo(e.target.value)}
                  className="px-2.5 py-2 text-xs font-mono border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              {/* Sales Executive Multi-Select Filter */}
              <div ref={execDropdownRef} className="relative">
                <button
                  type="button"
                  onClick={() => setExecPopoverOpen((v) => !v)}
                  className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 flex items-center gap-2 whitespace-nowrap"
                >
                  <span>
                    {selectedExecIds.length === 0
                      ? 'All Sales Executives'
                      : selectedExecIds.length === 1
                        ? '1 Sales Executive'
                        : `${selectedExecIds.length} Sales Executives`}
                  </span>
                  <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
                </button>

                {execPopoverOpen && (
                  <div className="absolute z-40 mt-1 w-72 bg-white border border-slate-200 rounded-lg shadow-lg p-2 space-y-1 max-h-64 overflow-y-auto">
                    <button
                      type="button"
                      onClick={() => setSelectedExecIds([])}
                      className="w-full text-left px-2.5 py-1.5 text-xs font-medium text-blue-700 hover:bg-slate-50 rounded"
                    >
                      All Sales Executives
                    </button>
                    <div className="border-t border-slate-100 my-1" />
                    {salesExecutives.map((exec) => {
                      const checked = selectedExecIds.includes(exec.uid);
                      return (
                        <label
                          key={exec.uid}
                          className="flex items-center gap-2 px-2.5 py-1.5 text-xs text-slate-700 hover:bg-slate-50 rounded cursor-pointer"
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() =>
                              setSelectedExecIds((prev) =>
                                checked ? prev.filter((id) => id !== exec.uid) : [...prev, exec.uid]
                              )
                            }
                            className="rounded border-slate-300 text-slate-900"
                          />
                          <span className="truncate">{exec.label}</span>
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Customer-wise Searchable Filter */}
              <div className="min-w-[170px] flex-1 sm:flex-none sm:max-w-xs">
                <SearchableCombobox
                  options={customerFilterOptions}
                  valueLabel={customerFilter}
                  placeholder="Filter by customer..."
                  onSelect={(opt) => setCustomerFilter(opt.data)}
                  onClear={() => setCustomerFilter('')}
                  emptyMessage="No matching customers"
                />
              </div>

              <select
                aria-label="Filter by priority"
                value={priorityFilter}
                onChange={(e) => setPriorityFilter(e.target.value as 'all' | OrderPriority)}
                className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
              >
                <option value="all">All Priorities</option>
                <option value="standard">Standard</option>
                <option value="express">Express</option>
                <option value="urgent">Urgent</option>
              </select>

              {availableTags.length > 0 && (
                <select
                  aria-label="Filter by special tag"
                  value={tagFilter}
                  onChange={(e) => setTagFilter(e.target.value)}
                  className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                >
                  <option value="all">All Tags</option>
                  <option value="__none__">No Special Tag</option>
                  {availableTags.map((tag) => (
                    <option key={tag} value={tag}>
                      {tag}
                    </option>
                  ))}
                </select>
              )}

              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={handleClearFilters}
                  className="px-3 py-2 text-xs font-medium text-slate-600 hover:text-slate-900 bg-slate-100 hover:bg-slate-200 rounded-lg flex items-center gap-1 whitespace-nowrap"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Clear Filters</span>
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setConversionsModalOpen(true)}
                className="px-3 py-2 text-xs font-medium text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg hover:bg-emerald-100 transition-colors flex items-center gap-1.5 whitespace-nowrap"
              >
                <ArrowRightLeft className="w-3.5 h-3.5" />
                <span>Item Conversions</span>
              </button>
              {canWriteOrders && (
                <CreateOrderMenuButton
                  label="Create Sales Order"
                  align="right"
                  onSelectSeries={(chosenSeries) => {
                    setEditingOrder(null);
                    setModalInitialSeries(chosenSeries);
                    setModalOpen(true);
                  }}
                />
              )}
            </div>
          </div>

          {/* Selective Bulk Download Action Bar */}
          {selectedOrderIds.length > 0 && (
            <div className="px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-lg flex flex-wrap items-center justify-between gap-3">
              <span className="text-xs font-medium text-slate-800">
                {selectedOrderIds.length} sales order{selectedOrderIds.length > 1 ? 's' : ''} selected
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={exportBusy}
                  onClick={() => void handleBulkExport('excel')}
                  className="px-3 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-md hover:bg-slate-100 flex items-center gap-1.5 whitespace-nowrap"
                >
                  <FileSpreadsheet className="w-3.5 h-3.5" />
                  <span>Download Excel</span>
                </button>
                <button
                  type="button"
                  disabled={exportBusy}
                  onClick={() => void handleBulkExport('combined_pdf')}
                  className="px-3 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-md hover:bg-slate-100 flex items-center gap-1.5 whitespace-nowrap"
                >
                  <FileText className="w-3.5 h-3.5" />
                  <span>Combined PDF</span>
                </button>
                <button
                  type="button"
                  disabled={exportBusy}
                  onClick={() => void handleBulkExport('individual_pdfs')}
                  className="px-3 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-md hover:bg-slate-100 flex items-center gap-1.5 whitespace-nowrap"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Individual PDFs</span>
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedOrderIds([])}
                  className="px-2.5 py-1.5 text-xs text-slate-500 hover:text-slate-900"
                >
                  Clear
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Status Dropdown Filter Bar */}
        <div className="px-4 py-2.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 bg-slate-50/40">
          <div className="flex items-center gap-2.5">
            <label
              htmlFor="orders-status-filter"
              className="text-xs font-medium text-slate-600 whitespace-nowrap"
            >
              Status
            </label>
            <div className="relative">
              <select
                id="orders-status-filter"
                aria-label="Filter by order status"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as 'all' | OrderStatus)}
                className="pl-3 pr-8 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600 min-w-0 w-full sm:min-w-[200px] sm:w-auto appearance-none cursor-pointer"
              >
                <option value="all">All Sales Orders ({orders.length})</option>
                {SALES_ORDER_STATUSES.map((st) => {
                  const count = orders.filter((o) => o.status === st).length;
                  return (
                    <option key={st} value={st}>
                      {STATUS_META[st].label} ({count})
                    </option>
                  );
                })}
              </select>
              <ChevronDown className="w-3.5 h-3.5 text-slate-400 pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2" />
            </div>
          </div>

          <div className="flex items-center gap-2.5 text-xs text-slate-500 font-mono tabular-nums whitespace-nowrap">
            <span>
              Showing {filteredOrders.length} of {orders.length} loaded
              {ordersTotalCount != null ? ` (${ordersTotalCount} total)` : ''}
            </span>
            {onRefreshOrders && (
              <button
                type="button"
                disabled={ordersLoading}
                onClick={onRefreshOrders}
                className="px-2.5 py-1 text-xs font-sans font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-50 inline-flex items-center gap-1"
              >
                <RefreshCw className={`w-3 h-3 ${ordersLoading ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
            )}
          </div>
        </div>

        {/* Sales Orders Table */}
        {ordersLoading ? (
          <div className="p-6 space-y-3">
            {[1, 2, 3, 4, 5].map((i) => (
              <div key={i} className="h-10 bg-slate-100 rounded animate-pulse" />
            ))}
          </div>
        ) : filteredOrders.length === 0 ? (
          <div className="p-12 text-center space-y-3">
            <p className="text-sm font-medium text-slate-900">
              {orders.length === 0 ? 'No sales orders created yet' : 'No sales orders match your filters'}
            </p>
            <p className="text-xs text-slate-500 max-w-md mx-auto">
              {orders.length === 0
                ? 'Create your first Sales Order using centralized Item Master and Customer Master records.'
                : 'Reset or adjust your date range, Sales Executive, customer, or status filters.'}
            </p>
            {orders.length === 0 && canWriteOrders && (
              <div className="pt-2 flex justify-center">
                <CreateOrderMenuButton
                  label="Create First Sales Order"
                  align="left"
                  onSelectSeries={(chosenSeries) => {
                    setEditingOrder(null);
                    setModalInitialSeries(chosenSeries);
                    setModalOpen(true);
                  }}
                />
              </div>
            )}
          </div>
        ) : (
          <div className="w-full overflow-x-auto lg:overflow-x-hidden">
            <table className="w-full min-w-[780px] lg:min-w-0 table-fixed text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                  <th className="py-2.5 px-2 w-8">
                    <input
                      type="checkbox"
                      aria-label="Select all filtered sales orders"
                      checked={allFilteredSelected}
                      onChange={toggleSelectAllFiltered}
                      className="rounded border-slate-300 text-slate-900"
                    />
                  </th>
                  <th className="py-2.5 px-2 w-[13%] whitespace-nowrap">Serial # & Date</th>
                  <th className="py-2.5 px-2 w-[17%] whitespace-nowrap">Customer</th>
                  <th className="py-2.5 px-2 w-[18%] whitespace-nowrap">Items & Exec</th>
                  <th className="py-2.5 px-2 w-[7%] text-right whitespace-nowrap">Qty</th>
                  <th className="py-2.5 px-2 w-[8%] text-right whitespace-nowrap">Weight</th>
                  <th className="py-2.5 px-2 w-[9%] whitespace-nowrap">Delivery</th>
                  <th className="py-2.5 px-2 w-[11%] whitespace-nowrap">Status</th>
                  <th className="py-2.5 px-2 w-[17%] text-right whitespace-nowrap">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 text-xs">
                {filteredOrders.map((order) => {
                  const meta = STATUS_META[order.status] || STATUS_META.draft;
                  const StatusIcon = meta.icon;
                  const isLocked =
                    Boolean(order.isLocked) || LOCKED_ORDER_STATUSES.includes(order.status);
                  const canEditRow = canWriteOrders && (!isLocked || isSalesAdmin);
                  const nextStatus = NEXT_STATUS[order.status];
                  const isChecked = selectedOrderIds.includes(order.id);

                  return (
                    <tr key={order.id} className="hover:bg-slate-50/80 transition-colors">
                      <td className="py-2 px-2">
                        <input
                          type="checkbox"
                          aria-label={`Select ${order.orderNumber}`}
                          checked={isChecked}
                          onChange={() => toggleOrderSelected(order.id)}
                          className="rounded border-slate-300 text-slate-900"
                        />
                      </td>
                      <td className="py-2 px-2">
                        <button
                          type="button"
                          onClick={() => setSelectedOrder(order)}
                          className="font-mono text-xs font-semibold text-blue-700 hover:underline tabular-nums inline-flex items-center gap-1 max-w-full"
                        >
                          <span className="truncate">{order.orderNumber}</span>
                          {isLocked && <Lock className="w-3 h-3 text-slate-400 shrink-0" />}
                        </button>
                        <div className="text-[11px] font-mono text-slate-500 tabular-nums truncate">
                          {getOrderDateString(order) || '—'}
                        </div>
                        {(order.specialTag || (order.series === 'NB' && order.convertShortStockToPr)) && (
                          <div className="flex flex-wrap items-center gap-1.5 mt-0.5 text-[10px] leading-tight">
                            {order.specialTag && (
                              <span
                                className="inline-flex items-center gap-0.5 font-medium text-indigo-700 truncate max-w-full"
                                title={`Special Tag: ${order.specialTag}`}
                              >
                                <Tag className="w-2.5 h-2.5 shrink-0" />
                                <span className="truncate">{order.specialTag}</span>
                              </span>
                            )}
                            {order.series === 'NB' && order.convertShortStockToPr && (
                              <span
                                className="font-mono font-medium text-amber-700 whitespace-nowrap"
                                title="Unavailable NB stock items may be converted to PR"
                              >
                                NB→PR
                              </span>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="py-2 px-2">
                        <div
                          className="text-xs font-medium text-slate-900 truncate"
                          title={order.customerName}
                        >
                          {order.customerName}
                        </div>
                        <div
                          className="text-[11px] text-slate-500 truncate"
                          title={`${order.customerCode ? `${order.customerCode} · ` : ''}${order.customerEmail}`}
                        >
                          {order.customerCode ? `${order.customerCode} · ` : ''}
                          {order.customerEmail}
                        </div>
                      </td>
                      <td className="py-2 px-2">
                        <div className="text-xs text-slate-900 truncate" title={order.itemSummary}>
                          {order.itemSummary}
                        </div>
                        <div
                          className="text-[11px] text-slate-500 truncate"
                          title={order.salesExecutiveName || order.createdByEmail}
                        >
                          {order.lineItemCount || 1} line{(order.lineItemCount || 1) > 1 ? 's' : ''} ·{' '}
                          {order.salesExecutiveName || order.createdByEmail}
                        </div>
                      </td>
                      <td className="py-2 px-2 text-right font-mono text-xs font-medium text-slate-900 tabular-nums whitespace-nowrap">
                        {order.quantity.toLocaleString()}
                      </td>
                      <td className="py-2 px-2 text-right font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap">
                        {formatWeight(order.totalWeight)}
                      </td>
                      <td className="py-2 px-2 font-mono text-xs whitespace-nowrap tabular-nums truncate">
                        {order.deliveryDate ? (
                          <span className="text-slate-900 font-medium">{order.deliveryDate}</span>
                        ) : (
                          <span className="text-slate-400">Pending</span>
                        )}
                      </td>
                      <td className="py-2 px-2" title={meta.label}>
                        <span className={`inline-flex items-center gap-1 text-[11px] font-medium max-w-full ${meta.colorClass}`}>
                          <StatusIcon className="w-3.5 h-3.5 shrink-0" />
                          <span className="truncate">{meta.shortLabel}</span>
                        </span>
                      </td>
                      <td className="py-2 px-2 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-0.5 max-w-full">
                          {isSalesAdmin &&
                            (order.status === 'confirmed_pending_admin' || order.status === 'pending') && (
                              <button
                                type="button"
                                onClick={() => setSelectedOrder(order)}
                                className="px-1.5 py-1 text-[11px] font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded hover:bg-blue-100 whitespace-nowrap"
                              >
                                Review
                              </button>
                            )}

                          {isSalesAdmin && nextStatus && (
                            <button
                              type="button"
                              onClick={() => void handleAdvanceStatus(order, nextStatus)}
                              title={`Advance to ${STATUS_META[nextStatus].label}`}
                              className="px-1.5 py-1 text-[11px] font-medium text-slate-700 bg-white border border-slate-200 rounded hover:bg-slate-100 inline-flex items-center gap-0.5 whitespace-nowrap"
                            >
                              <span>{STATUS_META[nextStatus].shortLabel}</span>
                              <ArrowRight className="w-3 h-3 shrink-0" />
                            </button>
                          )}

                          <button
                            type="button"
                            disabled={exportBusy}
                            onClick={() => void handleDownloadSinglePdf(order)}
                            title="Download Sales Order PDF"
                            className="p-1.5 text-slate-500 hover:text-slate-900 rounded-md transition-colors"
                          >
                            <FileText className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={exportBusy}
                            onClick={() => void handleDownloadSingleExcel(order)}
                            title="Download Sales Order Excel"
                            className="p-1.5 text-slate-500 hover:text-slate-900 rounded-md transition-colors"
                          >
                            <FileSpreadsheet className="w-3.5 h-3.5" />
                          </button>

                          {canEditRow && (
                            <button
                              type="button"
                              onClick={() => {
                                setEditingOrder(order);
                                setModalOpen(true);
                              }}
                              title={isLocked ? 'Admin Amendment' : 'Edit Sales Order'}
                              className="p-1.5 text-slate-500 hover:text-slate-900 rounded-md transition-colors"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                          )}

                          {isSuperAdmin &&
                            (confirmDeleteId === order.id ? (
                              <div className="inline-flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => void handleDeleteOrder(order)}
                                  className="px-2 py-1 text-xs font-medium text-white bg-red-600 rounded hover:bg-red-700"
                                >
                                  Confirm
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteId(null)}
                                  className="px-2 py-1 text-xs font-medium text-slate-600 hover:text-slate-900"
                                >
                                  Cancel
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(order.id)}
                                title="Delete Sales Order"
                                className="p-1.5 text-slate-400 hover:text-red-700 rounded-md transition-colors"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            ))}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {hasMoreOrders && onLoadMoreOrders && (
          <div className="px-4 py-3 border-t border-slate-200 bg-slate-50/50 flex items-center justify-between gap-3 text-xs">
            <span className="text-slate-500 font-mono tabular-nums">
              Loaded {orders.length}
              {ordersTotalCount != null ? ` of ${ordersTotalCount}` : ''} sales orders
            </span>
            <button
              type="button"
              disabled={loadingMoreOrders}
              onClick={onLoadMoreOrders}
              className="px-3.5 py-1.5 font-medium text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50"
            >
              {loadingMoreOrders ? 'Loading...' : 'Load Older Orders'}
            </button>
          </div>
        )}
      </div>

      {/* Sales Order Detail & Sales Admin Confirmation Drawer */}
      {selectedOrder && (
        <div className="fixed inset-0 z-40 bg-slate-900/35 flex justify-end">
          <div className="w-full max-w-2xl bg-white h-[var(--app-vh,100dvh)] border-l border-slate-200 flex flex-col justify-between overflow-y-auto">
            <div className="p-6 space-y-6">
              <div className="flex items-start justify-between gap-4 pb-4 border-b border-slate-200">
                <div>
                  <div className="flex items-center gap-2">
                    <p className="font-mono text-xs font-semibold text-blue-700 tabular-nums">
                      {selectedOrder.orderNumber}
                    </p>
                    {(selectedOrder.isLocked ||
                      LOCKED_ORDER_STATUSES.includes(selectedOrder.status)) && (
                      <span className="inline-flex items-center gap-1 text-xs text-slate-600">
                        <Lock className="w-3 h-3" />
                        <span>Locked</span>
                      </span>
                    )}
                  </div>
                  <h2 className="text-lg font-semibold text-slate-900 mt-0.5">
                    {selectedOrder.customerName}
                  </h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Date: {getOrderDateString(selectedOrder) || '—'} · Executive:{' '}
                    {selectedOrder.salesExecutiveName || selectedOrder.createdByEmail}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedOrder(null)}
                  className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {/* Sales Admin Delivery Date & Final Confirmation Control */}
              {isSalesAdmin && (
                <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs font-semibold text-slate-900">
                      <Calendar className="w-4 h-4 text-blue-700" />
                      <span>Sales Administrator Delivery Scheduling & Confirmation</span>
                    </div>
                    {selectedOrder.adminConfirmedBy && (
                      <span className="text-xs text-emerald-700 font-medium">
                        Confirmed by {selectedOrder.adminConfirmedBy}
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-end gap-3">
                    <div className="space-y-1 flex-1 min-w-[180px]">
                      <label htmlFor="admin-delivery-date" className="block text-xs text-slate-600">
                        Expected Delivery Date
                      </label>
                      <input
                        id="admin-delivery-date"
                        type="date"
                        value={drawerDeliveryDate}
                        onChange={(e) => setDrawerDeliveryDate(e.target.value)}
                        className="w-full px-3 py-2 text-xs font-mono border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                      />
                    </div>

                    {selectedOrder.status === 'confirmed_pending_admin' ||
                    selectedOrder.status === 'pending' ||
                    selectedOrder.status === 'draft' ? (
                      <button
                        type="button"
                        disabled={adminActionBusy || !drawerDeliveryDate}
                        onClick={() =>
                          void handleSalesAdminConfirmOrder(selectedOrder, drawerDeliveryDate)
                        }
                        className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap"
                      >
                        {adminActionBusy ? 'Confirming...' : 'Confirmed & Lock Order'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={adminActionBusy || !drawerDeliveryDate}
                        onClick={() =>
                          void handleUpdateDeliveryDate(selectedOrder, drawerDeliveryDate)
                        }
                        className="px-4 py-2 text-xs font-medium text-slate-900 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 disabled:opacity-50 whitespace-nowrap"
                      >
                        {adminActionBusy ? 'Updating...' : 'Update Delivery Date'}
                      </button>
                    )}
                  </div>
                </div>
              )}

              <div className="grid grid-cols-2 sm:grid-cols-3 gap-4 text-xs">
                <div className="space-y-1">
                  <p className="text-slate-500">Customer Email</p>
                  <p className="text-slate-900 font-medium break-all">{selectedOrder.customerEmail}</p>
                </div>
                <div className="space-y-1">
                  <p className="text-slate-500">Customer Phone</p>
                  <p className="text-slate-900 font-medium">{selectedOrder.customerPhone || '—'}</p>
                </div>
                <div className="space-y-1">
                  <p className="text-slate-500">Expected Delivery</p>
                  <p className="text-slate-900 font-mono font-semibold tabular-nums">
                    {selectedOrder.deliveryDate || 'Pending Admin Schedule'}
                  </p>
                </div>
                <div className="col-span-2 sm:col-span-3 space-y-1">
                  <p className="text-slate-500">Shipping Address</p>
                  <p className="text-slate-900">{selectedOrder.shippingAddress}</p>
                </div>
                {selectedOrder.narration && (
                  <div className="col-span-2 sm:col-span-3 space-y-1">
                    <p className="text-slate-500">Narration / Remarks</p>
                    <p className="text-slate-900">{selectedOrder.narration}</p>
                  </div>
                )}
                <div className="space-y-1">
                  <p className="text-slate-500">Total Qty</p>
                  <p className="text-slate-900 font-mono tabular-nums">
                    {selectedOrder.quantity.toLocaleString()}
                  </p>
                </div>
                <div className="space-y-1">
                  <p className="text-slate-500">Total Weight</p>
                  <p className="text-slate-900 font-mono tabular-nums">
                    {formatWeight(selectedOrder.totalWeight)}
                  </p>
                </div>
                <div className="space-y-1">
                  <p className="text-slate-500">Line Items</p>
                  <p className="text-slate-900 font-mono font-semibold tabular-nums">
                    {drawerLines.length || selectedOrder.lineItemCount || 1}
                  </p>
                </div>
                <div className="space-y-1">
                  <p className="text-slate-500">Order Discount (%)</p>
                  <p className="text-slate-900 font-mono font-semibold tabular-nums">
                    {Number(selectedOrder.discountPercentage || 0).toFixed(2)}%
                  </p>
                </div>
                <div className="space-y-1">
                  <p className="text-slate-500">Assigned Staff</p>
                  <p className="text-slate-900 font-medium">
                    {selectedOrder.assignedStaffName || DEFAULT_ASSIGNED_STAFF_NAME}
                  </p>
                </div>
                <div className="space-y-1">
                  <p className="text-slate-500">Special Tag</p>
                  <p className="text-slate-900 font-medium inline-flex items-center gap-1">
                    {selectedOrder.specialTag ? (
                      <>
                        <Tag className="w-3 h-3 text-indigo-600 shrink-0" />
                        <span className="text-indigo-700">{selectedOrder.specialTag}</span>
                      </>
                    ) : (
                      <span className="text-slate-400">None</span>
                    )}
                  </p>
                </div>
                {selectedOrder.series === 'NB' && (
                  <div className="space-y-1">
                    <p className="text-slate-500">Short Stock → PR</p>
                    <p
                      className={`font-medium ${
                        selectedOrder.convertShortStockToPr ? 'text-amber-700' : 'text-slate-700'
                      }`}
                    >
                      {selectedOrder.convertShortStockToPr
                        ? 'Yes — Convert to PR'
                        : 'No — Keep NB Only'}
                    </p>
                  </div>
                )}
              </div>

              {/* Line Items Breakdown */}
              <div className="space-y-2">
                <h3 className="text-xs font-semibold text-slate-900">
                  Order Line Items ({drawerLines.length || selectedOrder.lineItemCount || 1})
                </h3>
                {drawerLinesLoading ? (
                  <div className="p-4 text-xs text-slate-500 border border-slate-200 rounded-lg">
                    Loading item lines...
                  </div>
                ) : drawerLines.length === 0 ? (
                  <div className="p-4 text-xs text-slate-600 border border-slate-200 rounded-lg">
                    {selectedOrder.itemSummary}
                  </div>
                ) : (
                  <div className="border border-slate-200 rounded-lg overflow-x-auto">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="bg-slate-50 border-b border-slate-200 text-slate-500">
                          <th className="py-2 px-3 text-right">#</th>
                          <th className="py-2 px-3">Item Code</th>
                          <th className="py-2 px-3">Item Description</th>
                          <th className="py-2 px-3 text-right">Qty</th>
                          <th className="py-2 px-3 text-right">Stock Avail</th>
                          <th className="py-2 px-3 text-right">Item Weight</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200">
                        {drawerLines.map((line) => {
                          const masterItem = line.itemCode
                            ? itemByCode.get(line.itemCode.trim().toUpperCase())
                            : undefined;
                          const bal = line.itemCode
                            ? stockByCode.get(line.itemCode.trim().toUpperCase())
                            : undefined;
                          const stockCalc = calculateStockMetrics({
                            physicalStock: bal?.physicalStock ?? 0,
                            currentOrderQty: 0,
                            lowStockThreshold: bal?.lowStockThreshold,
                          });
                          const competitorCodes = getCompetitorCodesForItem(
                            line.itemCode,
                            masterItem,
                            conversionsCatalog
                          );
                          return (
                          <tr key={line.lineNumber}>
                            <td className="py-2 px-3 text-right font-mono text-slate-500 tabular-nums">
                              {line.lineNumber}
                            </td>
                            <td className="py-2 px-3 font-mono font-medium text-slate-900 whitespace-nowrap">
                              {line.itemCode}
                            </td>
                            <td className="py-2 px-3 text-slate-700">
                              <div>{line.itemName}</div>
                              {competitorCodes.length > 0 && (
                                <div className="text-[11px] font-mono text-slate-500 mt-0.5 flex flex-wrap gap-x-2.5 gap-y-0.5">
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
                            </td>
                            <td className="py-2 px-3 text-right font-mono tabular-nums">
                              {line.quantity}
                            </td>
                            <td className="py-2 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                              <span
                                className={`inline-flex px-1.5 py-0.5 text-[11px] font-semibold rounded border ${
                                  stockCalc.availableStock < 0
                                    ? 'text-red-700 bg-red-50 border-red-200'
                                    : stockCalc.level === 'yellow'
                                      ? 'text-amber-800 bg-amber-50 border-amber-200'
                                      : 'text-emerald-700 bg-emerald-50 border-emerald-200'
                                }`}
                              >
                                {formatStockQty(stockCalc.availableStock)}
                              </span>
                            </td>
                            <td className="py-2 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                              <div className="font-medium text-slate-900">
                                {line.totalWeight.toFixed(3)} kg
                              </div>
                              <div className="text-[11px] text-slate-500">
                                Unit: {line.masterWeight.toFixed(3)} kg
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

            <div className="p-6 border-t border-slate-200 flex flex-wrap items-center justify-between gap-3">
              <span className="text-xs text-slate-500">
                Updated {formatTimestamp(selectedOrder.updatedAt)}
              </span>

              <div className="flex flex-wrap items-center gap-2">
                {isSalesAdmin && !TERMINAL_ORDER_STATUSES.includes(selectedOrder.status) && (
                  <button
                    type="button"
                    disabled={adminActionBusy}
                    onClick={() => void handleAdvanceStatus(selectedOrder, 'cancelled')}
                    className="px-3 py-2 text-xs font-medium text-red-700 bg-red-50 border border-red-200 rounded-lg hover:bg-red-100 flex items-center gap-1.5 whitespace-nowrap"
                  >
                    <XCircle className="w-3.5 h-3.5" />
                    <span>Cancel Order</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={exportBusy}
                  onClick={() => void handleDownloadSinglePdf(selectedOrder, drawerLines)}
                  className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 flex items-center gap-1.5"
                >
                  <FileText className="w-3.5 h-3.5" />
                  <span>PDF</span>
                </button>
                <button
                  type="button"
                  disabled={exportBusy}
                  onClick={() => void handleDownloadSingleExcel(selectedOrder, drawerLines)}
                  className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 flex items-center gap-1.5"
                >
                  <FileSpreadsheet className="w-3.5 h-3.5" />
                  <span>Excel</span>
                </button>
                {canWriteOrders &&
                  (!(
                    selectedOrder.isLocked || LOCKED_ORDER_STATUSES.includes(selectedOrder.status)
                  ) ||
                    isSalesAdmin) && (
                    <button
                      type="button"
                      onClick={() => {
                        const target = selectedOrder;
                        setSelectedOrder(null);
                        setEditingOrder(target);
                        setModalOpen(true);
                      }}
                      className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 whitespace-nowrap"
                    >
                      {selectedOrder.isLocked ? 'Admin Amendment' : 'Edit Sales Order'}
                    </button>
                  )}
              </div>
            </div>
          </div>
        </div>
      )}

      <SalesOrderModal
        open={modalOpen}
        initialSeries={modalInitialSeries}
        editingOrder={editingOrder}
        userProfile={userProfile}
        isSalesAdmin={isSalesAdmin}
        itemsCatalog={itemsCatalog}
        customersCatalog={customersCatalog}
        conversionsCatalog={conversionsCatalog}
        stockBalances={stockBalances}
        stockItems={stockItems}
        teamUsers={teamUsers}
        onClose={() => setModalOpen(false)}
        onSaved={() => onRefreshOrders?.()}
        onOrderConfirmed={(info) => {
          setConfirmBanner({
            message: info.notificationMessage,
            orderPayload: info.orderPayload,
            lines: info.lines,
          });
        }}
      />

      {conversionsModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-2 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Item Code Conversions"
        >
          <div className="w-full max-w-6xl bg-white border border-slate-200 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[calc(var(--app-vh,100dvh)-2rem)]">
            <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between gap-3 shrink-0 bg-slate-50/70">
              <div className="flex items-center gap-2 min-w-0">
                <ArrowRightLeft className="w-4 h-4 text-emerald-700 shrink-0" />
                <div className="min-w-0">
                  <h2 className="text-sm font-semibold text-slate-900 truncate">
                    Item Code Conversion
                  </h2>
                  <p className="text-[11px] text-slate-500 truncate">
                    Convert competitor codes (Alumex / Swisstek / Other) to Ultra Aluminium item codes.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setConversionsModalOpen(false);
                  onRefreshCatalogs?.();
                }}
                className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg hover:bg-slate-200/70 transition-colors"
                aria-label="Close Item Code Conversions"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 sm:p-5 overflow-y-auto flex-1 bg-slate-50/40">
              <ItemCodeConversionView
                conversions={conversionsCatalog}
                conversionsLoading={false}
                itemsCatalog={itemsCatalog}
                userProfile={userProfile}
                isSuperAdmin={isSuperAdmin}
                canManageConversions={canManageConversions}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
