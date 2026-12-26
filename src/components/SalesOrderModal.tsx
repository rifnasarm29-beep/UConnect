import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  where,
  writeBatch,
} from '../lib/awsDbClient';
import { AlertTriangle, CheckCircle2, Plus, Tag, Trash2, X } from 'lucide-react';
import { buildAuditPayload, createUniqueAuditLogId } from '../lib/audit';
import { apiUrl } from '../lib/apiUrl';
import { auth, db, handleDatabaseError, OperationType } from '../lib/dbClient';
import {
  calculateStockMetrics,
  formatStockQty,
  roundQty,
} from '../lib/stockService';
import {
  computeLineItem,
  formatSeriesNumber,
  formatWeight,
  generateDraftOrderNumber,
  getCompetitorCodesForItem,
  getEffectiveStockItemName,
  getItemStockMatchNames,
  isLineBlank,
  isLineCompleted,
  normalizeStockItemName,
  resolveItemCodeForOrder,
  sanitizeOrderDiscountPercentage,
  todayIsoDate,
  validateOrderLineSeriesMatch,
  validateSalesOrderSubmission,
  type OrderHeaderInput,
} from '../lib/validation';
import {
  DEFAULT_ASSIGNED_STAFF_NAME,
  FIELD_LIMITS,
  ORDER_CATEGORIES,
  SPECIAL_ORDER_TAGS,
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
import { SearchableCombobox, type ComboboxOption } from './SearchableCombobox';

interface SalesOrderModalProps {
  open: boolean;
  initialSeries: OrderSeries;
  editingOrder: OrderRecord | null;
  userProfile: UserAccount;
  isSalesAdmin: boolean;
  itemsCatalog: ItemMasterRecord[];
  customersCatalog: CustomerMasterRecord[];
  conversionsCatalog: ItemCodeConversionRecord[];
  stockBalances?: StockBalanceRecord[];
  stockItems?: StockItemRecord[];
  teamUsers: UserAccount[];
  onClose: () => void;
  onSaved?: () => void;
  onOrderConfirmed: (info: {
    orderNumber: string;
    notificationMessage: string;
    orderPayload: OrderRecord;
    lines: OrderLineItem[];
  }) => void;
}

const LINES_PER_PAGE = 25;

function createEmptyLine(lineNumber: number): OrderLineItem {
  return {
    lineNumber,
    itemCode: '',
    itemName: '',
    quantity: 0,
    masterWeight: 0,
    totalWeight: 0,
  };
}

const DEFAULT_VISIBLE_ROWS = 5;

function createDefaultEmptyLines(count = DEFAULT_VISIBLE_ROWS): OrderLineItem[] {
  return Array.from({ length: count }, (_, idx) => createEmptyLine(idx + 1));
}

export const SalesOrderModal: React.FC<SalesOrderModalProps> = ({
  open,
  initialSeries,
  editingOrder,
  userProfile,
  isSalesAdmin,
  itemsCatalog,
  customersCatalog,
  conversionsCatalog,
  stockBalances = [],
  stockItems = [],
  teamUsers,
  onClose,
  onSaved,
  onOrderConfirmed,
}) => {
  const [series, setSeries] = useState<OrderSeries>(initialSeries);
  const [header, setHeader] = useState<OrderHeaderInput>({
    orderNumber: generateDraftOrderNumber('PR'),
    series: 'PR',
    orderDate: todayIsoDate(),
    deliveryDate: '',
    customerCode: '',
    customerName: '',
    customerEmail: '',
    customerPhone: '',
    shippingAddress: '',
    salesExecutiveId: userProfile.uid,
    salesExecutiveName: userProfile.displayName,
    narration: '',
    category: 'Aluminium Extrusions',
    status: 'draft',
    priority: 'standard',
    notes: '',
    assignedTo: '',
    assignedStaffName: DEFAULT_ASSIGNED_STAFF_NAME,
    specialTag: '',
    convertShortStockToPr: false,
    discountPercentage: 0,
  });

  const [discountInput, setDiscountInput] = useState<string>('0');
  const [customTagMode, setCustomTagMode] = useState(false);
  const [lines, setLines] = useState<OrderLineItem[]>(() => createDefaultEmptyLines());
  const [loadingLines, setLoadingLines] = useState(false);
  const [page, setPage] = useState(1);
  const [savingMode, setSavingMode] = useState<'draft' | 'confirm' | null>(null);
  const [pendingNbSaveMode, setPendingNbSaveMode] = useState<'draft' | 'confirm' | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [lineFeedback, setLineFeedback] = useState<
    Record<number, { type: 'converted' | 'error'; message: string }>
  >({});
  const quantityRefs = useRef<Record<number, HTMLInputElement | null>>({});

  const defaultStaffUser = useMemo(() => {
    return (
      teamUsers.find((u) => {
        const name = (u.displayName || '').toLowerCase();
        const email = (u.email || '').toLowerCase();
        return name.includes('mamthooh') || email.includes('mamthooh');
      }) || null
    );
  }, [teamUsers]);

  useEffect(() => {
    if (!open) return;
    setFormError(null);
    setLineFeedback({});
    setPendingNbSaveMode(null);
    setPage(1);

    if (editingOrder) {
      const ordSeries: OrderSeries = editingOrder.series || 'PR';
      const existingDiscount =
        typeof editingOrder.discountPercentage === 'number'
          ? editingOrder.discountPercentage
          : 0;
      const existingTag = (editingOrder.specialTag || '').trim();
      const matchedAssigned = editingOrder.assignedTo
        ? teamUsers.find((u) => u.uid === editingOrder.assignedTo)
        : defaultStaffUser;
      setSeries(ordSeries);
      setDiscountInput(String(existingDiscount));
      setCustomTagMode(Boolean(existingTag) && !SPECIAL_ORDER_TAGS.includes(existingTag));
      setHeader({
        orderNumber: editingOrder.orderNumber,
        series: ordSeries,
        orderDate: editingOrder.orderDate || todayIsoDate(),
        deliveryDate: editingOrder.deliveryDate || '',
        customerCode: editingOrder.customerCode || '',
        customerName: editingOrder.customerName,
        customerEmail: editingOrder.customerEmail,
        customerPhone: editingOrder.customerPhone || '',
        shippingAddress: editingOrder.shippingAddress,
        salesExecutiveId: editingOrder.salesExecutiveId || editingOrder.createdBy,
        salesExecutiveName: editingOrder.salesExecutiveName || editingOrder.createdByEmail,
        narration: editingOrder.narration || '',
        category: editingOrder.category || 'Aluminium Extrusions',
        status: editingOrder.status,
        priority: editingOrder.priority,
        notes: editingOrder.notes || '',
        assignedTo: editingOrder.assignedTo || defaultStaffUser?.uid || '',
        assignedStaffName:
          editingOrder.assignedStaffName ||
          matchedAssigned?.displayName ||
          DEFAULT_ASSIGNED_STAFF_NAME,
        specialTag: existingTag,
        convertShortStockToPr: Boolean(editingOrder.convertShortStockToPr),
        discountPercentage: existingDiscount,
      });

      setLoadingLines(true);
      void getDocs(
        query(
          collection(db, 'orders', editingOrder.id, 'items'),
          where('lineNumber', '>=', 1),
          orderBy('lineNumber', 'asc')
        )
      )
        .then((snap) => {
          let loaded: OrderLineItem[];
          if (snap.empty) {
            loaded = [
              computeLineItem({
                lineNumber: 1,
                itemCode: 'ITEM',
                itemName: editingOrder.itemSummary,
                quantity: editingOrder.quantity,
                masterWeight:
                  editingOrder.quantity > 0
                    ? Number(((editingOrder.totalWeight || 0) / editingOrder.quantity).toFixed(4))
                    : 0,
              }),
            ];
          } else {
            loaded = snap.docs.map((d) => {
              const data = d.data() as Omit<OrderLineItem, 'id'>;
              return computeLineItem({
                lineNumber: data.lineNumber,
                itemCode: data.itemCode,
                itemName: data.itemName,
                quantity: data.quantity,
                masterWeight: data.masterWeight,
                sourceOtherItemCode: data.sourceOtherItemCode,
              });
            });
          }
          if (
            loaded.length > 0 &&
            loaded.length < FIELD_LIMITS.maxLineItems &&
            isLineCompleted(loaded[loaded.length - 1])
          ) {
            loaded.push(createEmptyLine(loaded.length + 1));
          }
          while (loaded.length < DEFAULT_VISIBLE_ROWS) {
            loaded.push(createEmptyLine(loaded.length + 1));
          }
          setLines(loaded);
        })
        .catch(() => {
          setLines(createDefaultEmptyLines());
        })
        .finally(() => setLoadingLines(false));
    } else {
      setSeries(initialSeries);
      setDiscountInput('0');
      setCustomTagMode(false);
      setHeader({
        orderNumber: generateDraftOrderNumber(initialSeries),
        series: initialSeries,
        orderDate: todayIsoDate(),
        deliveryDate: '',
        customerCode: '',
        customerName: '',
        customerEmail: '',
        customerPhone: '',
        shippingAddress: '',
        salesExecutiveId: userProfile.uid,
        salesExecutiveName: userProfile.displayName,
        narration: '',
        category: 'Aluminium Extrusions',
        status: 'draft',
        priority: 'standard',
        notes: '',
        assignedTo: defaultStaffUser?.uid || '',
        assignedStaffName: defaultStaffUser?.displayName || DEFAULT_ASSIGNED_STAFF_NAME,
        specialTag: '',
        convertShortStockToPr: false,
        discountPercentage: 0,
      });
      setLines(createDefaultEmptyLines());
    }
  }, [open, initialSeries, editingOrder, userProfile, defaultStaffUser, teamUsers]);

  // If Mamthooh's user profile finishes loading after the modal opens, attach UID automatically
  useEffect(() => {
    if (!open || editingOrder || !defaultStaffUser) return;
    setHeader((prev) => {
      if (prev.assignedTo) return prev;
      return {
        ...prev,
        assignedTo: defaultStaffUser.uid,
        assignedStaffName: defaultStaffUser.displayName || DEFAULT_ASSIGNED_STAFF_NAME,
      };
    });
  }, [open, editingOrder, defaultStaffUser]);

  const customerOptions = useMemo<ComboboxOption<CustomerMasterRecord>[]>(() => {
    return customersCatalog
      .filter((c) => c.isActive)
      .map((c) => ({
        id: c.id,
        primaryText: `${c.dealerName} (${c.dealerId})`,
        secondaryText: `${c.region} · MC: ${c.mc} · ASM: ${c.asm} · Cluster: ${c.cluster}`,
        searchText: `${c.dealerId} ${c.dealerName} ${c.region} ${c.asm} ${c.cluster}`,
        data: c,
      }));
  }, [customersCatalog]);

  const selectedMasterDealer = useMemo(() => {
    if (!header.customerCode) return null;
    return (
      customersCatalog.find(
        (c) => c.dealerId.toUpperCase() === header.customerCode.toUpperCase()
      ) || null
    );
  }, [customersCatalog, header.customerCode]);

  const itemOptions = useMemo<ComboboxOption<ItemMasterRecord>[]>(() => {
    return itemsCatalog
      .filter((i) => i.isActive && String(i.itemSeries || '').trim().toUpperCase() === series)
      .map((i) => {
        const compCodes = getCompetitorCodesForItem(i.itemCode, i, conversionsCatalog);
        const altSuffix =
          compCodes.length > 0
            ? ` · ${compCodes.map((c) => `${c.label}: ${c.code}`).join(' · ')}`
            : '';
        const compSearchText = compCodes.map((c) => c.code).join(' ');
        return {
          id: i.id,
          primaryText: `${i.itemCode} — ${i.itemName || i.description}`,
          secondaryText: `${i.itemSeries} Series · ${i.unitWeight.toFixed(3)} ${i.unitOfMeasurement || i.weightUnit} · ${i.category}${altSuffix}`,
          searchText: `${i.itemCode} ${compSearchText} ${i.itemName || ''} ${i.description}`,
          data: i,
        };
      });
  }, [itemsCatalog, conversionsCatalog, series]);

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

  const totalOrderQtyByCode = useMemo(() => {
    const map = new Map<string, number>();
    for (const l of lines) {
      const code = (l.itemCode || '').trim().toUpperCase();
      if (!code) continue;
      map.set(code, roundQty((map.get(code) || 0) + (Number(l.quantity) || 0)));
    }
    return map;
  }, [lines]);

  const stockItemByNormName = useMemo(() => {
    const map = new Map<string, StockItemRecord>();
    for (const s of stockItems) {
      const key = s.normalizedName || normalizeStockItemName(s.itemName);
      if (key) map.set(key, s);
    }
    return map;
  }, [stockItems]);

  const resolveLinkedStockItem = (master?: ItemMasterRecord): StockItemRecord | undefined => {
    if (!master) return undefined;
    for (const norm of getItemStockMatchNames(master)) {
      const found = stockItemByNormName.get(norm);
      if (found) return found;
    }
    return undefined;
  };

  const totalOrderQtyByStockKey = useMemo(() => {
    const map = new Map<string, number>();
    for (const l of lines) {
      const code = (l.itemCode || '').trim().toUpperCase();
      if (!code) continue;
      const master = itemByCode.get(code);
      let st: StockItemRecord | undefined;
      for (const norm of getItemStockMatchNames(master)) {
        st = stockItemByNormName.get(norm);
        if (st) break;
      }
      if (!st) continue;
      map.set(st.stockKey, roundQty((map.get(st.stockKey) || 0) + (Number(l.quantity) || 0)));
    }
    return map;
  }, [lines, itemByCode, stockItemByNormName]);

  const getLinkedStockInfo = (itemCode: string) => {
    const code = (itemCode || '').trim().toUpperCase();
    const master = itemByCode.get(code);
    const effectiveName = getEffectiveStockItemName(master);
    if (!effectiveName) {
      return { linked: false as const, reason: 'unlinked' as const };
    }
    const stockItem = resolveLinkedStockItem(master);
    if (!stockItem) {
      return {
        linked: false as const,
        reason: 'missing_stock_item' as const,
        stockItemName: effectiveName,
      };
    }
    // Reference-only stock availability (no reservation subtraction, never blocks saving)
    const availableQty = roundQty(stockItem.stockQty);
    const aggOrderQty = totalOrderQtyByStockKey.get(stockItem.stockKey) || 0;
    const exceedsStock = aggOrderQty > 0 && aggOrderQty > availableQty;
    return {
      linked: true as const,
      stockItem,
      availableQty,
      aggOrderQty,
      exceedsStock,
    };
  };

  const exceedsStockIssues = useMemo(() => {
    const seen = new Set<string>();
    const issues: {
      stockKey: string;
      itemCode: string;
      stockItemName: string;
      grade: OrderSeries;
      orderQty: number;
      availableQty: number;
    }[] = [];
    for (const l of lines) {
      const code = (l.itemCode || '').trim().toUpperCase();
      if (!code || (Number(l.quantity) || 0) <= 0) continue;
      const master = itemByCode.get(code);
      let stockItem: StockItemRecord | undefined;
      for (const norm of getItemStockMatchNames(master)) {
        stockItem = stockItemByNormName.get(norm);
        if (stockItem) break;
      }
      if (!stockItem || seen.has(stockItem.stockKey)) continue;
      const availableQty = roundQty(stockItem.stockQty);
      const aggOrderQty = totalOrderQtyByStockKey.get(stockItem.stockKey) || 0;
      if (aggOrderQty > availableQty) {
        seen.add(stockItem.stockKey);
        issues.push({
          stockKey: stockItem.stockKey,
          itemCode: code,
          stockItemName: stockItem.itemName,
          grade: stockItem.grade,
          orderQty: aggOrderQty,
          availableQty,
        });
      }
    }
    return issues;
  }, [lines, itemByCode, stockItemByNormName, totalOrderQtyByStockKey]);

  const shortStockLineCount = useMemo(() => {
    let count = 0;
    for (const l of lines) {
      const code = (l.itemCode || '').trim().toUpperCase();
      if (!code || (Number(l.quantity) || 0) <= 0) continue;
      const master = itemByCode.get(code);
      let linkedStock: StockItemRecord | undefined;
      for (const norm of getItemStockMatchNames(master)) {
        linkedStock = stockItemByNormName.get(norm);
        if (linkedStock) break;
      }
      if (linkedStock) {
        const avail = roundQty(linkedStock.stockQty);
        const aggQty = totalOrderQtyByStockKey.get(linkedStock.stockKey) || 0;
        if (aggQty > avail) count += 1;
        continue;
      }
      if (!getEffectiveStockItemName(master)) continue;
      const bal = stockByCode.get(code);
      const calc = calculateStockMetrics({
        physicalStock: bal?.physicalStock ?? 0,
        currentOrderQty: totalOrderQtyByCode.get(code) ?? (Number(l.quantity) || 0),
        lowStockThreshold: bal?.lowStockThreshold,
      });
      if (calc.currentOrderQty > calc.availableStock) count += 1;
    }
    return count;
  }, [
    lines,
    itemByCode,
    stockItemByNormName,
    totalOrderQtyByStockKey,
    stockByCode,
    totalOrderQtyByCode,
  ]);

  const unclassifiedCount = useMemo(
    () =>
      itemsCatalog.filter((i) => {
        const s = String(i.itemSeries || '').trim().toUpperCase();
        return i.isActive && s !== 'PR' && s !== 'NB';
      }).length,
    [itemsCatalog]
  );

  const totals = useMemo(() => {
    const completedLines = lines.filter((l) => isLineCompleted(l));
    const totalQty = completedLines.reduce((s, l) => s + (Number(l.quantity) || 0), 0);
    const totalWeight = completedLines.reduce((s, l) => s + (Number(l.totalWeight) || 0), 0);
    return {
      completedCount: completedLines.length,
      totalQty,
      totalWeight,
      discountPercentage: sanitizeOrderDiscountPercentage(header.discountPercentage),
    };
  }, [lines, header.discountPercentage]);

  if (!open) return null;

  const totalPages = Math.max(1, Math.ceil(lines.length / LINES_PER_PAGE));
  const currentPage = Math.min(page, totalPages);
  const startIdx = (currentPage - 1) * LINES_PER_PAGE;
  const visibleLines = lines.slice(startIdx, startIdx + LINES_PER_PAGE);
  const lastLineIsBlank = lines.length > 0 && isLineBlank(lines[lines.length - 1]);

  const handleSelectCustomer = (opt: ComboboxOption<CustomerMasterRecord>) => {
    const c = opt.data;
    const safeEmail =
      c.email && c.email.includes('@')
        ? c.email
        : `${c.dealerId.toLowerCase()}@dealer.ultraaluminium.local`;
    const safeAddress =
      c.address && c.address.trim().length >= 5
        ? c.address
        : `${c.region} Region · ${c.cluster} Cluster (ASM: ${c.asm})`;
    setHeader((prev) => ({
      ...prev,
      customerCode: c.dealerId,
      customerName: c.dealerName,
      customerEmail: safeEmail,
      customerPhone: c.phone || '',
      shippingAddress: safeAddress,
    }));
  };

  const maybeAppendAutoLine = (draft: OrderLineItem[], editedIdx: number): OrderLineItem[] => {
    const isLastRow = editedIdx === draft.length - 1;
    if (
      isLastRow &&
      isLineCompleted(draft[editedIdx]) &&
      draft.length < FIELD_LIMITS.maxLineItems
    ) {
      return [...draft, createEmptyLine(draft.length + 1)];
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

  const handleSelectItemForLine = (lineIdx: number, opt: ComboboxOption<ItemMasterRecord>) => {
    const item = opt.data;
    const lineNum = lines[lineIdx]?.lineNumber;
    setLines((prev) => {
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

  const handleEnterItemCode = (
    lineIdx: number,
    rawValue: string,
    hasFilteredMatch = false
  ): boolean => {
    const lineNum = lines[lineIdx]?.lineNumber;
    if (lineNum === undefined) return false;

    const result = resolveItemCodeForOrder({
      rawInput: rawValue,
      orderSeries: series,
      itemsCatalog,
      conversionsCatalog,
    });

    if (!result.ok) {
      if (hasFilteredMatch) {
        return false;
      }
      setLineFeedback((prev) => ({
        ...prev,
        [lineNum]: { type: 'error', message: result.error },
      }));
      return true;
    }

    const { item, matchedVia, sourceOtherItemCode } = result;
    setLines((prev) => {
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
    setLines((prev) => {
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

  const handleAddLines = (count: number) => {
    setLines((prev) => {
      if (count === 1 && prev.length > 0 && isLineBlank(prev[prev.length - 1])) {
        return prev;
      }
      const remaining = FIELD_LIMITS.maxLineItems - prev.length;
      const toAdd = Math.min(count, remaining);
      if (toAdd <= 0) return prev;
      const additions = Array.from({ length: toAdd }, (_, idx) =>
        createEmptyLine(prev.length + idx + 1)
      );
      const updated = [...prev, ...additions];
      setPage(Math.ceil(updated.length / LINES_PER_PAGE));
      return updated;
    });
  };

  const handleRemoveLine = (lineIdx: number) => {
    setLines((prev) => {
      if (prev.length <= 1) return prev;
      const filtered = prev.filter((_, idx) => idx !== lineIdx);
      return filtered.map((l, idx) => ({ ...l, lineNumber: idx + 1 }));
    });
  };

  const allocateSequentialOrderNumber = async (chosenSeries: OrderSeries): Promise<string> => {
    const counterRef = doc(db, 'seriesCounters', chosenSeries);
    const currentYear = new Date().getFullYear();

    const nextSeq = await runTransaction(db, async (tx) => {
      const snap = await tx.get(counterRef);
      if (!snap.exists()) {
        tx.set(counterRef, {
          seriesCode: chosenSeries,
          lastNumber: 1,
          year: currentYear,
          updatedAt: serverTimestamp(),
        });
        return 1;
      }
      const prev = Number(snap.data().lastNumber || 0);
      const next = prev + 1;
      tx.update(counterRef, {
        lastNumber: next,
        year: currentYear,
        updatedAt: serverTimestamp(),
      });
      return next;
    });

    return formatSeriesNumber(chosenSeries, nextSeq, currentYear);
  };

  const buildOrderLineOps = (
    orderId: string,
    sanitizedLines: OrderLineItem[],
    previousLineCount: number
  ): { type: 'set' | 'delete'; ref: ReturnType<typeof doc>; data?: OrderLineItem }[] => {
    const ops: { type: 'set' | 'delete'; ref: ReturnType<typeof doc>; data?: OrderLineItem }[] = [];

    for (const line of sanitizedLines) {
      const lineDocId = `line_${String(line.lineNumber).padStart(3, '0')}`;
      ops.push({
        type: 'set',
        ref: doc(db, 'orders', orderId, 'items', lineDocId),
        data: line,
      });
    }

    if (previousLineCount > sanitizedLines.length) {
      for (let i = sanitizedLines.length + 1; i <= previousLineCount; i++) {
        const lineDocId = `line_${String(i).padStart(3, '0')}`;
        ops.push({
          type: 'delete',
          ref: doc(db, 'orders', orderId, 'items', lineDocId),
        });
      }
    }

    return ops;
  };

  const handleSubmitOrder = async (mode: 'draft' | 'confirm') => {
    const validation = validateSalesOrderSubmission(
      { ...header, series },
      lines
    );

    if (validation.error) {
      setFormError(validation.error);
      return;
    }

    const seriesError = validateOrderLineSeriesMatch(
      series,
      validation.sanitizedLines,
      itemsCatalog,
      editingOrder && editingOrder.isLocked
        ? new Set(lines.map((l) => l.itemCode.trim().toUpperCase()).filter(Boolean))
        : undefined
    );
    if (seriesError) {
      setFormError(seriesError);
      return;
    }

    // Stock availability is informational only — orders exceeding available stock are always allowed.

    // For NB series orders, prompt whether unavailable / short-stock items can convert to PR
    if (series === 'NB') {
      setPendingNbSaveMode(mode);
      return;
    }

    await executeSaveOrder(mode, false);
  };

  const executeSaveOrder = async (
    mode: 'draft' | 'confirm',
    convertShortStockToPr: boolean
  ) => {
    setPendingNbSaveMode(null);
    const isAlreadyNumbered =
      editingOrder &&
      (editingOrder.orderNumber.startsWith('PR-') || editingOrder.orderNumber.startsWith('NB-'));

    const validation = validateSalesOrderSubmission(
      { ...header, series, convertShortStockToPr },
      lines
    );

    if (validation.error) {
      setFormError(validation.error);
      return;
    }

    setSavingMode(mode);
    setFormError(null);

    try {
      const { sanitizedHeader, sanitizedLines } = validation;
      let finalOrderNumber = sanitizedHeader.orderNumber;

      if (mode === 'confirm' && !isAlreadyNumbered) {
        finalOrderNumber = await allocateSequentialOrderNumber(series);
      }

      const targetStatus: OrderStatus =
        mode === 'draft'
          ? 'draft'
          : editingOrder && editingOrder.status !== 'draft'
            ? sanitizedHeader.status
            : 'confirmed_pending_admin';

      const orderDocRef = editingOrder
        ? doc(db, 'orders', editingOrder.id)
        : doc(collection(db, 'orders'));

      const resolvedAssignedTo = isSalesAdmin
        ? sanitizedHeader.assignedTo
        : editingOrder
          ? editingOrder.assignedTo || defaultStaffUser?.uid || ''
          : defaultStaffUser?.uid || '';

      const selectedStaffObj = resolvedAssignedTo
        ? teamUsers.find((u) => u.uid === resolvedAssignedTo)
        : null;

      const resolvedAssignedStaffName =
        selectedStaffObj?.displayName ||
        sanitizedHeader.assignedStaffName ||
        editingOrder?.assignedStaffName ||
        DEFAULT_ASSIGNED_STAFF_NAME;

      const nbConversionFlag = series === 'NB' ? Boolean(convertShortStockToPr) : false;

      const orderPayloadFields = {
        orderNumber: finalOrderNumber,
        series,
        orderDate: sanitizedHeader.orderDate,
        deliveryDate: isSalesAdmin ? sanitizedHeader.deliveryDate : editingOrder?.deliveryDate || '',
        customerCode: sanitizedHeader.customerCode,
        customerName: sanitizedHeader.customerName,
        customerEmail: sanitizedHeader.customerEmail,
        customerPhone: sanitizedHeader.customerPhone,
        shippingAddress: sanitizedHeader.shippingAddress,
        salesExecutiveId: editingOrder ? sanitizedHeader.salesExecutiveId : userProfile.uid,
        salesExecutiveName: editingOrder ? sanitizedHeader.salesExecutiveName : userProfile.displayName,
        narration: sanitizedHeader.narration,
        itemSummary: sanitizedHeader.itemSummary,
        category: sanitizedHeader.category,
        lineItemCount: sanitizedHeader.lineItemCount,
        quantity: sanitizedHeader.quantity,
        totalWeight: sanitizedHeader.totalWeight,
        discountPercentage: sanitizedHeader.discountPercentage,
        status: targetStatus,
        isLocked: editingOrder?.isLocked ?? false,
        priority: sanitizedHeader.priority,
        notes: sanitizedHeader.notes,
        adminConfirmedBy: editingOrder?.adminConfirmedBy ?? '',
        adminConfirmedAt: editingOrder?.adminConfirmedAt ?? '',
        assignedTo: resolvedAssignedTo,
        assignedStaffName: resolvedAssignedStaffName,
        specialTag: sanitizedHeader.specialTag || '',
        convertShortStockToPr: nbConversionFlag,
        updatedAt: serverTimestamp(),
      };

      const tagNote = orderPayloadFields.specialTag
        ? ` · Tag: ${orderPayloadFields.specialTag}`
        : '';
      const nbPrNote =
        series === 'NB'
          ? ` · Short stock → PR: ${nbConversionFlag ? 'Yes' : 'No'}`
          : '';

      const lineOps = buildOrderLineOps(
        orderDocRef.id,
        sanitizedLines,
        editingOrder?.lineItemCount || 0
      );
      const FIRST_BATCH_LINE_LIMIT = 440;
      const OVERFLOW_BATCH_LIMIT = 450;

      const primaryBatch = writeBatch(db);
      if (editingOrder) {
        primaryBatch.update(orderDocRef, orderPayloadFields);
      } else {
        primaryBatch.set(orderDocRef, {
          ...orderPayloadFields,
          createdBy: userProfile.uid,
          createdByEmail: userProfile.email,
          createdAt: serverTimestamp(),
        });
      }

      const auditRef = doc(collection(db, 'auditLogs'), createUniqueAuditLogId());
      primaryBatch.set(
        auditRef,
        buildAuditPayload({
          actorUid: userProfile.uid,
          actorEmail: userProfile.email,
          action:
            mode === 'confirm'
              ? 'ORDER_CONFIRMED_SE'
              : editingOrder
                ? 'ORDER_UPDATED'
                : 'ORDER_CREATED',
          targetType: 'order',
          targetId: orderDocRef.id,
          summary:
            mode === 'confirm'
              ? `Confirmed Sales Order ${finalOrderNumber} (${sanitizedLines.length} lines, ${formatWeight(sanitizedHeader.totalWeight)})${tagNote}${nbPrNote}`
              : `Saved draft Sales Order ${finalOrderNumber} for ${sanitizedHeader.customerName}${tagNote}${nbPrNote}`,
        })
      );

      for (const op of lineOps.slice(0, FIRST_BATCH_LINE_LIMIT)) {
        if (op.type === 'set' && op.data) {
          primaryBatch.set(op.ref, {
            lineNumber: op.data.lineNumber,
            itemCode: op.data.itemCode,
            itemName: op.data.itemName,
            quantity: op.data.quantity,
            masterWeight: op.data.masterWeight,
            totalWeight: op.data.totalWeight,
            ...(op.data.sourceOtherItemCode
              ? { sourceOtherItemCode: op.data.sourceOtherItemCode }
              : {}),
          });
        } else if (op.type === 'delete') {
          primaryBatch.delete(op.ref);
        }
      }
      await primaryBatch.commit();

      for (let i = FIRST_BATCH_LINE_LIMIT; i < lineOps.length; i += OVERFLOW_BATCH_LIMIT) {
        const overflowBatch = writeBatch(db);
        for (const op of lineOps.slice(i, i + OVERFLOW_BATCH_LIMIT)) {
          if (op.type === 'set' && op.data) {
            overflowBatch.set(op.ref, {
              lineNumber: op.data.lineNumber,
              itemCode: op.data.itemCode,
              itemName: op.data.itemName,
              quantity: op.data.quantity,
              masterWeight: op.data.masterWeight,
              totalWeight: op.data.totalWeight,
              ...(op.data.sourceOtherItemCode
                ? { sourceOtherItemCode: op.data.sourceOtherItemCode }
                : {}),
            });
          } else if (op.type === 'delete') {
            overflowBatch.delete(op.ref);
          }
        }
        await overflowBatch.commit();
      }

      if (mode === 'confirm') {
        // Dispatch PDF & Excel notification via backend
        let notificationMessage = `Sales Order ${finalOrderNumber} confirmed and saved.`;
        try {
          const idToken = await auth.currentUser?.getIdToken();
          const notifyRes = await fetch(apiUrl('/api/orders/notify'), {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
            },
            body: JSON.stringify({
              order: {
                ...orderPayloadFields,
                createdByEmail: editingOrder?.createdByEmail || userProfile.email,
              },
              lines: sanitizedLines,
            }),
          });
          const notifyData = await notifyRes.json();
          if (notifyRes.ok && notifyData.notified) {
            notificationMessage = `Sales Order ${finalOrderNumber} confirmed. PDF emailed to ${notifyData.recipients.salesExecutive} and PDF + Excel emailed to Sales Admin (${notifyData.recipients.salesAdmin}).`;
          } else {
            notificationMessage = `Sales Order ${finalOrderNumber} confirmed & PDF/Excel generated. (Configure SMTP_* env vars to enable outbound email dispatch.)`;
          }
        } catch {
          notificationMessage = `Sales Order ${finalOrderNumber} confirmed & saved. Ready for PDF/Excel download.`;
        }

        onOrderConfirmed({
          orderNumber: finalOrderNumber,
          notificationMessage,
          orderPayload: {
            id: orderDocRef.id,
            ...orderPayloadFields,
            createdBy: editingOrder?.createdBy || userProfile.uid,
            createdByEmail: editingOrder?.createdByEmail || userProfile.email,
            createdAt: null,
            updatedAt: null,
          },
          lines: sanitizedLines,
        });
      }

      onSaved?.();
      onClose();
    } catch (err) {
      try {
        handleDatabaseError(
          err,
          editingOrder ? OperationType.UPDATE : OperationType.CREATE,
          editingOrder ? `orders/${editingOrder.id}` : 'orders'
        );
      } catch (wrapped) {
        setFormError(wrapped instanceof Error ? wrapped.message : 'Unable to save sales order.');
      }
    } finally {
      setSavingMode(null);
    }
  };

  const isExistingNumbered = Boolean(
    editingOrder &&
      (editingOrder.orderNumber.startsWith('PR-') || editingOrder.orderNumber.startsWith('NB-'))
  );

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/45 flex items-center justify-center p-2 sm:p-4 overflow-y-auto">
      <div className="w-full max-w-[96vw] xl:max-w-[1600px] bg-white border border-slate-200 rounded-xl overflow-hidden my-auto flex flex-col max-h-[calc(var(--app-vh,100dvh)-1.5rem)]">
        {/* Modal Header */}
        <div className="px-4 sm:px-6 py-3 sm:py-4 border-b border-slate-200 flex items-center justify-between gap-4 shrink-0">
          <div>
            <h2 className="text-base font-semibold text-slate-900 flex flex-wrap items-center gap-2">
              <span>
                {editingOrder
                  ? `Edit ${series} Sales Order · ${editingOrder.orderNumber}`
                  : `Create ${series} Sales Order`}
              </span>
              <span className="px-2 py-0.5 text-[11px] font-mono font-semibold bg-slate-100 text-slate-800 border border-slate-300 rounded">
                {series} Series
              </span>
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Ultra Aluminium Pvt Ltd · Only active {series}-classified items can be selected · Up to {FIELD_LIMITS.maxLineItems} item lines
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="px-5 py-4 overflow-y-auto space-y-4 flex-1">
          {formError && (
            <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
              {formError}
            </div>
          )}

          {/* Section A: Sales Order Header Details (compact) */}
          <div className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-600">
              Sales Order Header Details
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
              <div className="space-y-1">
                <label htmlFor="so-date" className="block text-[11px] font-medium text-slate-600">
                  Date
                </label>
                <input
                  id="so-date"
                  type="date"
                  value={header.orderDate}
                  onChange={(e) => setHeader({ ...header, orderDate: e.target.value })}
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              <div className="space-y-1">
                <label htmlFor="so-series" className="block text-[11px] font-medium text-slate-600">
                  Order Series (Locked)
                </label>
                <input
                  id="so-series"
                  type="text"
                  readOnly
                  value={`${series} Series (${series}-YYYY-XXXX)`}
                  className="w-full px-2.5 py-1.5 text-xs font-medium bg-slate-50 text-slate-800 border border-slate-300 rounded-md"
                />
              </div>

              <div className="space-y-1">
                <label htmlFor="so-serial" className="block text-[11px] font-medium text-slate-600">
                  Serial Number
                </label>
                <input
                  id="so-serial"
                  type="text"
                  readOnly
                  value={isExistingNumbered ? header.orderNumber : `Auto (${series} on Confirm)`}
                  className="w-full px-2.5 py-1.5 text-xs font-mono bg-slate-50 text-slate-700 border border-slate-300 rounded-md"
                />
              </div>

              <div className="space-y-1">
                <label htmlFor="so-exec" className="block text-[11px] font-medium text-slate-600">
                  Sales Executive (Auto)
                </label>
                <input
                  id="so-exec"
                  type="text"
                  readOnly
                  value={`${header.salesExecutiveName} (${header.salesExecutiveId.slice(0, 8)})`}
                  className="w-full px-2.5 py-1.5 text-xs bg-slate-50 text-slate-700 border border-slate-300 rounded-md"
                />
              </div>

              <div className="sm:col-span-2 space-y-1">
                <label htmlFor="so-customer" className="block text-[11px] font-medium text-slate-600">
                  Customer / Dealer (Search Active Customer Master)
                </label>
                <SearchableCombobox
                  id="so-customer"
                  options={customerOptions}
                  valueLabel={
                    header.customerName
                      ? `${header.customerName}${header.customerCode ? ` (${header.customerCode})` : ''}`
                      : ''
                  }
                  placeholder="Type Dealer Name or Dealer ID..."
                  onSelect={handleSelectCustomer}
                  emptyMessage="No active dealers found in Customer Master."
                />
                {selectedMasterDealer && (
                  <p className="text-[10px] text-slate-500 font-mono leading-tight">
                    ID: {selectedMasterDealer.dealerId} · Region: {selectedMasterDealer.region} · MC: {selectedMasterDealer.mc} · ASM: {selectedMasterDealer.asm} · Cluster: {selectedMasterDealer.cluster}
                  </p>
                )}
              </div>

              <div className="space-y-1">
                <label htmlFor="so-category" className="block text-[11px] font-medium text-slate-600">
                  Primary Category
                </label>
                <select
                  id="so-category"
                  value={header.category}
                  onChange={(e) => setHeader({ ...header, category: e.target.value })}
                  className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                >
                  {ORDER_CATEGORIES.map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1">
                <label htmlFor="so-priority" className="block text-[11px] font-medium text-slate-600">
                  Priority
                </label>
                <select
                  id="so-priority"
                  value={header.priority}
                  onChange={(e) =>
                    setHeader({ ...header, priority: e.target.value as OrderPriority })
                  }
                  className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                >
                  <option value="standard">Standard</option>
                  <option value="express">Express</option>
                  <option value="urgent">Urgent</option>
                </select>
              </div>

              <div className="sm:col-span-2 space-y-1">
                <label htmlFor="so-address" className="block text-[11px] font-medium text-slate-600">
                  Delivery Address (Auto-filled from Customer Master)
                </label>
                <input
                  id="so-address"
                  type="text"
                  value={header.shippingAddress}
                  onChange={(e) => setHeader({ ...header, shippingAddress: e.target.value })}
                  placeholder="Select customer above or enter delivery address..."
                  className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              <div className="sm:col-span-2 space-y-1">
                <label htmlFor="so-narration" className="block text-[11px] font-medium text-slate-600">
                  Narration / Order Remarks
                </label>
                <input
                  id="so-narration"
                  type="text"
                  maxLength={FIELD_LIMITS.narrationMax}
                  value={header.narration}
                  onChange={(e) => setHeader({ ...header, narration: e.target.value })}
                  placeholder="Project reference, finish specs, packing instructions..."
                  className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              <div className="space-y-1">
                <label htmlFor="so-assign" className="block text-[11px] font-medium text-slate-600">
                  Assigned Staff
                </label>
                {isSalesAdmin ? (
                  <select
                    id="so-assign"
                    value={header.assignedTo}
                    onChange={(e) => {
                      const nextUid = e.target.value;
                      const match = teamUsers.find((u) => u.uid === nextUid);
                      setHeader({
                        ...header,
                        assignedTo: nextUid,
                        assignedStaffName: match?.displayName || DEFAULT_ASSIGNED_STAFF_NAME,
                      });
                    }}
                    className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  >
                    {!defaultStaffUser && (
                      <option value="">{DEFAULT_ASSIGNED_STAFF_NAME} (Default)</option>
                    )}
                    {teamUsers.map((u) => (
                      <option key={u.uid} value={u.uid}>
                        {u.displayName} ({u.email})
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    id="so-assign"
                    type="text"
                    readOnly
                    value={header.assignedStaffName || DEFAULT_ASSIGNED_STAFF_NAME}
                    className="w-full px-2.5 py-1.5 text-xs font-medium bg-slate-50 text-slate-800 border border-slate-300 rounded-md"
                  />
                )}
              </div>

              <div className="space-y-1">
                <label htmlFor="so-special-tag" className="flex items-center gap-1 text-[11px] font-medium text-slate-600">
                  <Tag className="w-3 h-3 text-slate-400" />
                  <span>Special Tag</span>
                </label>
                <div className="flex flex-col gap-1.5">
                  <select
                    id="so-special-tag"
                    value={
                      customTagMode
                        ? '__custom__'
                        : SPECIAL_ORDER_TAGS.includes(header.specialTag || '')
                          ? header.specialTag || ''
                          : header.specialTag
                            ? '__custom__'
                            : ''
                    }
                    onChange={(e) => {
                      const val = e.target.value;
                      if (val === '__custom__') {
                        setCustomTagMode(true);
                        if (SPECIAL_ORDER_TAGS.includes(header.specialTag || '')) {
                          setHeader({ ...header, specialTag: '' });
                        }
                      } else {
                        setCustomTagMode(false);
                        setHeader({ ...header, specialTag: val });
                      }
                    }}
                    className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  >
                    <option value="">None (Standard)</option>
                    {SPECIAL_ORDER_TAGS.map((tag) => (
                      <option key={tag} value={tag}>
                        {tag}
                      </option>
                    ))}
                    <option value="__custom__">Custom tag...</option>
                  </select>
                  {customTagMode && (
                    <input
                      type="text"
                      maxLength={60}
                      value={header.specialTag || ''}
                      onChange={(e) => setHeader({ ...header, specialTag: e.target.value })}
                      placeholder="Enter custom special tag..."
                      className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                  )}
                </div>
              </div>

              {isSalesAdmin && (
                <div className="space-y-1">
                  <label htmlFor="so-delivery" className="block text-[11px] font-medium text-slate-600">
                    Expected Delivery Date (Sales Admin)
                  </label>
                  <input
                    id="so-delivery"
                    type="date"
                    value={header.deliveryDate}
                    onChange={(e) => setHeader({ ...header, deliveryDate: e.target.value })}
                    className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>
              )}

              {series === 'NB' && editingOrder && typeof editingOrder.convertShortStockToPr === 'boolean' && (
                <div className="space-y-1">
                  <span className="block text-[11px] font-medium text-slate-600">
                    Short Stock → PR Option
                  </span>
                  <div className="px-2.5 py-1.5 text-xs font-medium bg-amber-50 text-amber-800 border border-amber-200 rounded-md">
                    {header.convertShortStockToPr ? 'Yes — Convert to PR' : 'No — Keep NB Only'}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Section B: Sales Order Item Details (expanded, 5 default rows visible) */}
          <div className="space-y-3 pt-3 border-t border-slate-200 min-h-[240px] sm:min-h-[320px]">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  Sales Order Item Lines ({totals.completedCount} completed · {lines.length} / {FIELD_LIMITS.maxLineItems} rows)
                </h3>
                <p className="text-xs text-slate-500">
                  Showing only active <span className="font-semibold text-slate-800">{series}</span>-series items ({itemOptions.length} available). Enter an alternative code and press <kbd className="px-1 py-0.5 text-[10px] font-mono bg-slate-100 border border-slate-300 rounded">Enter</kbd> to auto-convert.
                  {unclassifiedCount > 0 && (
                    <span className="text-amber-700 ml-1">
                      ({unclassifiedCount} active item{unclassifiedCount === 1 ? '' : 's'} unclassified in Item Master and excluded.)
                    </span>
                  )}
                </p>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={lines.length >= FIELD_LIMITS.maxLineItems || lastLineIsBlank}
                  onClick={() => handleAddLines(1)}
                  className="px-3.5 py-2 text-xs font-medium text-slate-900 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-40 flex items-center gap-1 whitespace-nowrap"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add Item Line</span>
                </button>
              </div>
            </div>

            {loadingLines ? (
              <div className="p-8 text-center text-xs text-slate-500">Loading order lines...</div>
            ) : (
              <div className="border border-slate-200 rounded-lg overflow-visible">
                <div className="overflow-x-auto lg:overflow-x-visible overflow-y-visible">
                  <table className="w-full min-w-[920px] xl:min-w-0 text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                        <th className="py-3 px-2 lg:px-2.5 w-9 text-right whitespace-nowrap">#</th>
                        <th className="py-3 px-2 lg:px-2.5 w-[24%]">Ultra / Alias Code ({series} Only)</th>
                        <th className="py-3 px-2 lg:px-2.5 w-[24%]">Ultra Item Name &amp; Details</th>
                        <th className="py-3 px-2 lg:px-2.5 min-w-[88px] text-right whitespace-nowrap">Quantity</th>
                        <th className="py-3 px-2 lg:px-2.5 w-[24%] whitespace-nowrap">Stock Availability</th>
                        <th className="py-3 px-2 lg:px-2.5 w-28 lg:w-36 text-right whitespace-nowrap">Item Weight (kg)</th>
                        <th className="py-3 px-1.5 w-8"></th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 text-sm">
                      {visibleLines.map((line, localIdx) => {
                        const globalIdx = startIdx + localIdx;
                        const rowCompleted = isLineCompleted(line);
                        const rowBlank = isLineBlank(line);
                        const masterItem = line.itemCode
                          ? itemByCode.get(line.itemCode.trim().toUpperCase())
                          : undefined;
                        const displayItemName =
                          masterItem?.itemName || line.itemName || masterItem?.description || '';
                        const distinctDescription =
                          masterItem?.description &&
                          masterItem.description.trim().toLowerCase() !==
                            displayItemName.trim().toLowerCase()
                            ? masterItem.description.trim()
                            : '';
                        const specParts: string[] = [];
                        if (masterItem?.colour) specParts.push(`Colour: ${masterItem.colour}`);
                        if (masterItem?.lengthSize) specParts.push(`Size: ${masterItem.lengthSize}`);
                        if (masterItem?.unitOfMeasurement || masterItem?.weightUnit) {
                          specParts.push(
                            `UOM: ${masterItem.unitOfMeasurement || masterItem.weightUnit}`
                          );
                        }
                        const competitorCodes = line.itemCode
                          ? getCompetitorCodesForItem(
                              line.itemCode,
                              masterItem,
                              conversionsCatalog
                            )
                          : [];
                        return (
                          <tr
                            key={line.lineNumber}
                            className={`align-top transition-colors ${
                              !rowCompleted && !rowBlank
                                ? 'bg-amber-50/40'
                                : 'hover:bg-slate-50/50'
                            }`}
                          >
                            <td className="py-3.5 px-3 text-right font-mono text-xs text-slate-500 tabular-nums pt-5">
                              {line.lineNumber}
                            </td>
                            <td className="py-3 px-3 space-y-1">
                              <SearchableCombobox
                                id={`so-item-line-${line.lineNumber}`}
                                options={itemOptions}
                                valueLabel={line.itemCode || ''}
                                placeholder="Ultra, Alumex, or Swisstek code..."
                                onSelect={(opt) => handleSelectItemForLine(globalIdx, opt)}
                                onEnterRaw={(raw, hasFilteredMatch) =>
                                  handleEnterItemCode(globalIdx, raw, hasFilteredMatch)
                                }
                                emptyMessage={`No direct ${series} match — press Enter to check Alumex, Swisstek, or conversion codes.`}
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
                                  Mapped from: {line.sourceOtherItemCode}
                                </p>
                              )}
                            </td>
                            <td className="py-3.5 px-3 text-sm text-slate-800 whitespace-normal break-words leading-snug pt-3.5">
                              {displayItemName ? (
                                <div className="space-y-0.5">
                                  <div className="font-medium text-slate-900 leading-snug">
                                    {displayItemName}
                                  </div>
                                  {distinctDescription && (
                                    <div className="text-xs text-slate-600 leading-snug">
                                      {distinctDescription}
                                    </div>
                                  )}
                                  {specParts.length > 0 && (
                                    <div className="text-[11px] text-slate-500 font-mono">
                                      {specParts.join(' · ')}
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
                                  Select or enter a {series} Ultra, Alumex, or Swisstek code...
                                </span>
                              )}
                            </td>
                            <td className="py-3 px-3 text-right whitespace-nowrap">
                              {(() => {
                                const qtyText = line.quantity > 0 ? String(line.quantity) : '';
                                const charCount = Math.max(4, qtyText.length + 1);
                                return (
                                  <input
                                    ref={(el) => {
                                      quantityRefs.current[line.lineNumber] = el;
                                    }}
                                    type="number"
                                    inputMode="decimal"
                                    min={0}
                                    step="any"
                                    max={FIELD_LIMITS.quantityMax}
                                    placeholder="0"
                                    value={qtyText}
                                    onChange={(e) =>
                                      handleUpdateLineQuantity(
                                        globalIdx,
                                        e.target.value === '' ? 0 : Number(e.target.value)
                                      )
                                    }
                                    style={{
                                      width: `calc(${charCount}ch + 1.75rem)`,
                                    }}
                                    className="no-number-spinners min-w-[78px] max-w-[160px] xl:max-w-[220px] px-2.5 py-2.5 text-sm text-right font-mono tabular-nums border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600 transition-[width] duration-100"
                                  />
                                );
                              })()}
                            </td>
                            <td className="py-2.5 px-2 lg:px-2.5 align-top">
                              {(() => {
                                const code = (line.itemCode || '').trim().toUpperCase();
                                if (!code) {
                                  return (
                                    <span className="text-[11px] text-slate-400">
                                      Select item to check stock
                                    </span>
                                  );
                                }
                                const linkedInfo = getLinkedStockInfo(code);
                                if (!linkedInfo.linked) {
                                  return (
                                    <div className="rounded-lg border border-amber-200 bg-amber-50/80 px-2 py-1.5 text-[11px] leading-tight space-y-0.5 text-amber-900">
                                      <div className="inline-flex items-center gap-1 font-semibold">
                                        <AlertTriangle className="w-3 h-3 text-amber-600 shrink-0" />
                                        <span>Pending Verification</span>
                                      </div>
                                      <div className="text-[10px] text-amber-800/80 leading-snug">
                                        {linkedInfo.reason === 'unlinked'
                                          ? 'Missing Item Name in Item Master'
                                          : `Not in stock upload: ${linkedInfo.stockItemName}`}
                                      </div>
                                    </div>
                                  );
                                }

                                const { stockItem, availableQty, exceedsStock } = linkedInfo;
                                const toneClass = exceedsStock || availableQty <= 0
                                  ? 'bg-amber-50/95 border-amber-300 text-amber-900'
                                  : 'bg-emerald-50/90 border-emerald-200 text-emerald-900';
                                const gradeBadgeClass =
                                  stockItem.grade === 'PR'
                                    ? 'bg-emerald-600 text-white'
                                    : 'bg-blue-600 text-white';

                                return (
                                  <div className={`rounded-lg border px-2 py-1.5 text-[11px] leading-tight space-y-1 ${toneClass}`}>
                                    <div className="flex items-start justify-between gap-1.5">
                                      <span className="font-semibold text-[10px] leading-snug break-words min-w-0">
                                        {stockItem.itemName}
                                      </span>
                                      <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold shrink-0 ${gradeBadgeClass}`}>
                                        {stockItem.grade}
                                      </span>
                                    </div>
                                    <div className="grid grid-cols-2 gap-x-2 gap-y-0.5 font-mono tabular-nums text-[10px]">
                                      <div className="flex justify-between gap-1">
                                        <span className="font-sans opacity-75">Avail.</span>
                                        <span className="font-bold">
                                          {formatStockQty(availableQty)}
                                        </span>
                                      </div>
                                      <div className="flex justify-between gap-1">
                                        <span className="font-sans opacity-75">Date</span>
                                        <span className="font-medium truncate">{stockItem.stockDate || '—'}</span>
                                      </div>
                                    </div>
                                    {exceedsStock && (
                                      <div className="pt-0.5 text-[10px] font-semibold text-amber-800 flex items-start gap-1 leading-snug">
                                        <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5 text-amber-600" />
                                        <span>Exceeds available stock (order will still save)</span>
                                      </div>
                                    )}
                                  </div>
                                );
                              })()}
                            </td>
                            <td className="py-3.5 px-3 text-right font-mono tabular-nums pt-4">
                              <div className="text-sm font-medium text-slate-900 whitespace-nowrap">
                                {line.totalWeight.toFixed(3)} kg
                              </div>
                              <div className="text-xs text-slate-500 whitespace-nowrap">
                                Unit: {line.masterWeight.toFixed(3)} kg
                              </div>
                            </td>
                            <td className="py-3.5 px-2 text-center pt-4">
                              <button
                                type="button"
                                disabled={lines.length <= 1}
                                onClick={() => handleRemoveLine(globalIdx)}
                                title="Remove line"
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
                  <div className="px-4 py-2.5 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
                    <span>
                      Showing lines {startIdx + 1}–{Math.min(startIdx + LINES_PER_PAGE, lines.length)} of {lines.length}
                    </span>
                    <div className="flex items-center gap-2">
                      {currentPage < totalPages && (
                        <button
                          type="button"
                          onClick={() => setPage(totalPages)}
                          className="px-2.5 py-1 text-blue-700 hover:underline font-medium"
                        >
                          Jump to Line #{lines.length}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={currentPage <= 1}
                        onClick={() => setPage((p) => Math.max(1, p - 1))}
                        className="px-2.5 py-1 border border-slate-300 rounded bg-white disabled:opacity-40"
                      >
                        Prev
                      </button>
                      <span className="font-mono tabular-nums">
                        {currentPage} / {totalPages}
                      </span>
                      <button
                        type="button"
                        disabled={currentPage >= totalPages}
                        onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                        className="px-2.5 py-1 border border-slate-300 rounded bg-white disabled:opacity-40"
                      >
                        Next
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Section C: Sales Order Summary & Order-wise Discount */}
          <div className="pt-4 border-t border-slate-200">
            <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900">Sales Order Summary</h3>
                  <p className="text-xs text-slate-500">
                    Order-level quantity, weight, and single order-wise discount percentage.
                  </p>
                </div>
                <span className="text-xs font-mono text-slate-500 tabular-nums">
                  {totals.completedCount} completed item line{totals.completedCount === 1 ? '' : 's'}
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
                <div className="bg-white border border-slate-200 rounded-lg p-3.5 space-y-1">
                  <p className="text-slate-500">Completed Item Lines</p>
                  <p className="text-base font-semibold font-mono text-slate-900 tabular-nums">
                    {totals.completedCount}
                  </p>
                </div>

                <div className="bg-white border border-slate-200 rounded-lg p-3.5 space-y-1">
                  <p className="text-slate-500">Total Item Quantity</p>
                  <p className="text-base font-semibold font-mono text-slate-900 tabular-nums">
                    {totals.totalQty.toLocaleString()}
                  </p>
                </div>

                <div className="bg-white border border-slate-200 rounded-lg p-3.5 space-y-1">
                  <p className="text-slate-500">Total Item Weight</p>
                  <p className="text-base font-semibold font-mono text-slate-900 tabular-nums">
                    {formatWeight(totals.totalWeight)}
                  </p>
                </div>

                <div className="bg-white border border-slate-200 rounded-lg p-3.5 space-y-1.5">
                  <label
                    htmlFor="so-order-discount"
                    className="block font-medium text-slate-700"
                  >
                    Order-wise Discount Percentage (%)
                  </label>
                  <input
                    id="so-order-discount"
                    type="number"
                    min={0}
                    max={100}
                    step="0.01"
                    value={discountInput}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setDiscountInput(raw);
                      const parsed = raw.trim() === '' ? 0 : Number(raw);
                      setHeader((prev) => ({ ...prev, discountPercentage: parsed }));
                    }}
                    onBlur={() => {
                      if (discountInput.trim() === '') {
                        setDiscountInput('0');
                        setHeader((prev) => ({ ...prev, discountPercentage: 0 }));
                      }
                    }}
                    className={`w-full px-3 py-1.5 text-sm font-mono tabular-nums border rounded-lg focus:outline-none focus:ring-2 ${
                      Number.isNaN(header.discountPercentage) ||
                      header.discountPercentage < 0 ||
                      header.discountPercentage > 100
                        ? 'border-red-400 focus:ring-red-500 text-red-700'
                        : 'border-slate-300 focus:ring-blue-600 text-slate-900'
                    }`}
                  />
                  {(Number.isNaN(header.discountPercentage) ||
                    header.discountPercentage < 0 ||
                    header.discountPercentage > 100) && (
                    <p className="text-[11px] text-red-600">
                      Must be between 0% and 100%.
                    </p>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Sticky Totals & Action Footer */}
        <div className="px-6 py-4 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-4 shrink-0">
          <div className="flex flex-wrap items-center gap-5 text-xs">
            <div>
              <span className="text-slate-500">Total Qty: </span>
              <span className="font-mono font-semibold text-slate-900 tabular-nums">
                {totals.totalQty.toLocaleString()}
              </span>
            </div>
            <div>
              <span className="text-slate-500">Total Weight: </span>
              <span className="font-mono text-sm font-semibold text-slate-900 tabular-nums">
                {formatWeight(totals.totalWeight)}
              </span>
            </div>
            <div>
              <span className="text-slate-500">Order Discount: </span>
              <span className="font-mono font-semibold text-slate-900 tabular-nums">
                {totals.discountPercentage}%
              </span>
            </div>
            {exceedsStockIssues.length > 0 ? (
              <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-amber-50 border border-amber-300 text-amber-900 font-medium">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-amber-600" />
                <span>
                  {exceedsStockIssues.length} item{exceedsStockIssues.length === 1 ? '' : 's'} exceed available stock — full qty will be saved
                </span>
              </div>
            ) : (
              shortStockLineCount > 0 && (
                <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-amber-50 border border-amber-200 text-amber-800 font-medium">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    {shortStockLineCount} line{shortStockLineCount === 1 ? '' : 's'} exceed available stock — full qty will be saved
                  </span>
                </div>
              )
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={onClose}
              disabled={savingMode !== null}
              className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 whitespace-nowrap"
            >
              Cancel
            </button>
            {(!editingOrder || editingOrder.status === 'draft') && (
              <button
                type="button"
                disabled={savingMode !== null}
                onClick={() => void handleSubmitOrder('draft')}
                className="px-4 py-2 text-xs font-medium text-slate-900 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 disabled:opacity-50 whitespace-nowrap"
              >
                {savingMode === 'draft' ? 'Saving Draft...' : 'Save Draft'}
              </button>
            )}
            <button
              type="button"
              disabled={savingMode !== null}
              onClick={() => void handleSubmitOrder('confirm')}
              className="px-5 py-2 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 flex items-center gap-1.5 whitespace-nowrap"
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              <span>
                {savingMode === 'confirm'
                  ? 'Confirming & Generating PDF...'
                  : 'Confirm & Save'}
              </span>
            </button>
          </div>
        </div>
      </div>

      {/* NB Series Short-Stock Conversion Confirmation Modal */}
      {pendingNbSaveMode && (
        <div
          className="fixed inset-0 z-[60] bg-slate-900/50 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="nb-pr-prompt-title"
        >
          <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl shadow-xl p-5 sm:p-6 space-y-4 max-h-[calc(var(--app-vh,100dvh)-2rem)] overflow-y-auto">
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-lg bg-amber-50 border border-amber-200 flex items-center justify-center shrink-0">
                <AlertTriangle className="w-4.5 h-4.5 text-amber-700" />
              </div>
              <div className="space-y-1">
                <h3
                  id="nb-pr-prompt-title"
                  className="text-sm font-semibold text-slate-900"
                >
                  Convert Short-Stock Items to PR?
                </h3>
                <p className="text-xs text-slate-600 leading-relaxed">
                  This is an <span className="font-semibold text-slate-900">NB series</span> sales order. If any item is short or unavailable in stock, can the non-available stock item be converted to the <span className="font-semibold text-slate-900">PR series</span>?
                </p>
              </div>
            </div>

            <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setPendingNbSaveMode(null)}
                className="px-3.5 py-2 text-xs font-medium text-slate-600 bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void executeSaveOrder(pendingNbSaveMode, false)}
                className="px-3.5 py-2 text-xs font-medium text-slate-900 bg-white border border-slate-300 rounded-lg hover:bg-slate-100"
              >
                No, Keep NB Only
              </button>
              <button
                type="button"
                onClick={() => void executeSaveOrder(pendingNbSaveMode, true)}
                className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800"
              >
                Yes, Convert to PR
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
