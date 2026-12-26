import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  collection,
  documentId,
  getDocs,
  limit,
  orderBy,
  query,
  startAfter,
  where,
  type DocumentData,
  type QueryConstraint,
  type QueryDocumentSnapshot,
} from '../lib/awsDbClient';
import {
  AlertTriangle,
  Boxes,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  History,
  Pencil,
  Search,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import { useViewport } from '../hooks/useViewport';
import {
  db,
  extractErrorMessage,
  handleFirestoreError,
  OperationType,
} from '../lib/firebase';
import {
  buildGradeStockCsvTemplate,
  buildGradeStockTemplateBuffer,
  buildStockTemplateExcelBuffer,
  generateStockUploadRefNumber,
  parseGradeStockExcelFile,
  parseStockImportFile,
  type GradeStockParseResult,
  type GradeStockRowStatus,
  type StockImportParseResult,
} from '../lib/stockImport';
import {
  applyGradeStockUpload,
  applyManualStockAdjustment,
  applyStockExcelUpload,
  calculateStockMetrics,
  DEFAULT_LOW_STOCK_THRESHOLD,
  formatStockQty,
  roundQty,
} from '../lib/stockService';
import {
  formatTimestamp,
  getCompetitorCodesForItem,
  getItemStockMatchNames,
  normalizeStockItemName,
} from '../lib/validation';
import type {
  ItemCodeConversionRecord,
  ItemMasterRecord,
  OrderSeries,
  StockBalanceRecord,
  StockItemRecord,
  StockMovementRecord,
  StockMovementType,
  StockUploadHistoryRecord,
  UserAccount,
} from '../types';

interface StockManagementViewProps {
  userProfile: UserAccount;
  isSuperAdmin: boolean;
  canManageStock: boolean;
  itemsCatalog: ItemMasterRecord[];
  itemsLoading: boolean;
  conversionsCatalog: ItemCodeConversionRecord[];
  stockBalances: StockBalanceRecord[];
  stockBalancesLoading: boolean;
  stockItems?: StockItemRecord[];
  stockItemsLoading?: boolean;
  onRefreshStock?: () => void;
}

type StockSubTab = 'gradeStock' | 'balances' | 'history';
type StockLevelFilter = 'all' | 'tracked' | 'sufficient' | 'low' | 'negative';

const MOVEMENT_LABELS: Record<StockMovementType, { label: string; className: string }> = {
  excel_upload: { label: 'Excel Upload', className: 'text-emerald-700 bg-emerald-50 border-emerald-200' },
  manual_adjustment: { label: 'Manual Adj.', className: 'text-sky-700 bg-sky-50 border-sky-200' },
  order_reserved: { label: 'Order Reserved', className: 'text-amber-800 bg-amber-50 border-amber-200' },
  order_adjusted: { label: 'Order Adjusted', className: 'text-amber-700 bg-amber-50 border-amber-200' },
  order_released: { label: 'Order Released', className: 'text-slate-700 bg-slate-100 border-slate-200' },
  order_dispatched: { label: 'Dispatched', className: 'text-indigo-700 bg-indigo-50 border-indigo-200' },
};

function triggerExcelDownload(buffer: ArrayBuffer, filename: string) {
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

function triggerCsvDownload(csvContent: string, filename: string) {
  const blob = new Blob([`\uFEFF${csvContent}`], {
    type: 'text/csv;charset=utf-8;',
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

interface MergedStockRow {
  itemCode: string;
  itemName: string;
  category: string;
  itemSeries: string;
  uom: string;
  competitorCodes: { label: string; code: string }[];
  hasBalanceDoc: boolean;
  physicalStock: number;
  reservedQuantity: number;
  availableStock: number;
  lowStockThreshold: number;
  lastUpdatedDate: string;
  updatedByEmail: string;
  level: 'green' | 'yellow' | 'red';
  label: string;
  linkedStockKey?: string;
  grade?: OrderSeries;
}

export const StockManagementView: React.FC<StockManagementViewProps> = ({
  userProfile,
  isSuperAdmin,
  canManageStock,
  itemsCatalog,
  itemsLoading,
  conversionsCatalog,
  stockBalances,
  stockBalancesLoading,
  stockItems = [],
  stockItemsLoading = false,
  onRefreshStock,
}) => {
  const viewport = useViewport();
  const isSalesAdmin = isSuperAdmin || userProfile.role === 'manager';
  const [activeSubTab, setActiveSubTab] = useState<StockSubTab>('gradeStock');

  // Lazy paginated Firestore history (only fetched when activeSubTab === 'history')
  const UPLOAD_HISTORY_PAGE_SIZE = 25;
  const MOVEMENTS_PAGE_SIZE = 40;
  const [uploadHistory, setUploadHistory] = useState<StockUploadHistoryRecord[]>([]);
  const [uploadHistoryLoading, setUploadHistoryLoading] = useState(false);
  const [loadingMoreUploads, setLoadingMoreUploads] = useState(false);
  const [hasMoreUploads, setHasMoreUploads] = useState(false);
  const uploadsCursorRef = useRef<QueryDocumentSnapshot<DocumentData> | null>(null);

  const [movements, setMovements] = useState<StockMovementRecord[]>([]);
  const [movementsLoading, setMovementsLoading] = useState(false);
  const [loadingMoreMovements, setLoadingMoreMovements] = useState(false);
  const [hasMoreMovements, setHasMoreMovements] = useState(false);
  const movementsCursorRef = useRef<QueryDocumentSnapshot<DocumentData> | null>(null);

  const historyDirtyRef = useRef(true);
  const [dataError, setDataError] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);

  // Stock Balances filters
  const [stockSearch, setStockSearch] = useState('');
  const [levelFilter, setLevelFilter] = useState<StockLevelFilter>('all');

  // History filters
  const [movSearch, setMovSearch] = useState('');
  const [movTypeFilter, setMovTypeFilter] = useState<'all' | StockMovementType>('all');
  const [inspectUploadRef, setInspectUploadRef] = useState<StockUploadHistoryRecord | null>(null);

  // Excel Upload modal state
  const [uploadModalOpen, setUploadModalOpen] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [parseResult, setParseResult] = useState<StockImportParseResult | null>(null);
  const [parsing, setParsing] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Manual Adjustment modal state
  const [adjustTarget, setAdjustTarget] = useState<MergedStockRow | null>(null);
  const [adjustQtyInput, setAdjustQtyInput] = useState('');
  const [adjustThresholdInput, setAdjustThresholdInput] = useState(String(DEFAULT_LOW_STOCK_THRESHOLD));
  const [adjustReason, setAdjustReason] = useState('');
  const [adjustBusy, setAdjustBusy] = useState(false);
  const [adjustError, setAdjustError] = useState<string | null>(null);

  // PR / NB Grade Stock filters
  const [gradeSearch, setGradeSearch] = useState('');
  const [gradeFilter, setGradeFilter] = useState<'all' | OrderSeries>('all');
  const [gradeVerifyFilter, setGradeVerifyFilter] = useState<'all' | 'verified' | 'pending_verification'>('all');

  // PR / NB Grade Stock Upload modal state (Sales Admin only)
  const [gradeUploadGrade, setGradeUploadGrade] = useState<OrderSeries | null>(null);
  const [gradeUploadFile, setGradeUploadFile] = useState<File | null>(null);
  const [gradeParseResult, setGradeParseResult] = useState<GradeStockParseResult | null>(null);
  const [gradeParsing, setGradeParsing] = useState(false);
  const [gradeUploading, setGradeUploading] = useState(false);
  const [gradeUploadError, setGradeUploadError] = useState<string | null>(null);
  const [gradePreviewFilter, setGradePreviewFilter] = useState<'all' | GradeStockRowStatus>('all');
  const gradeFileInputRef = useRef<HTMLInputElement>(null);

  const fetchUploadHistoryPage = useCallback(
    async (mode: 'initial' | 'more') => {
      if (!canManageStock && !isSalesAdmin) {
        setUploadHistory([]);
        setUploadHistoryLoading(false);
        setHasMoreUploads(false);
        return;
      }
      if (mode === 'more' && (!uploadsCursorRef.current || loadingMoreUploads)) return;
      if (mode === 'initial') {
        setUploadHistoryLoading(true);
        uploadsCursorRef.current = null;
      } else {
        setLoadingMoreUploads(true);
      }

      try {
        const scopeConstraints: QueryConstraint[] = isSuperAdmin
          ? []
          : [where('uploadedByUid', '==', userProfile.uid)];
        const q = query(
          collection(db, 'stockUploadHistory'),
          ...scopeConstraints,
          orderBy('createdAt', 'desc'),
          orderBy(documentId(), 'desc'),
          ...(mode === 'more' && uploadsCursorRef.current
            ? [startAfter(uploadsCursorRef.current)]
            : []),
          limit(UPLOAD_HISTORY_PAGE_SIZE)
        );
        const snap = await getDocs(q);
        const list = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<StockUploadHistoryRecord, 'id'>),
        }));
        uploadsCursorRef.current = snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null;
        setHasMoreUploads(snap.docs.length === UPLOAD_HISTORY_PAGE_SIZE);
        setUploadHistory((prev) => {
          if (mode === 'initial') return list;
          const seen = new Set(prev.map((item) => item.id));
          return [...prev, ...list.filter((item) => !seen.has(item.id))];
        });
      } catch (err) {
        try {
          handleFirestoreError(err, OperationType.LIST, 'stockUploadHistory');
        } catch (wrapped) {
          setDataError(extractErrorMessage(wrapped, 'Failed to load stock upload history.'));
        }
      } finally {
        setUploadHistoryLoading(false);
        setLoadingMoreUploads(false);
      }
    },
    [canManageStock, isSalesAdmin, isSuperAdmin, userProfile.uid, loadingMoreUploads]
  );

  const fetchMovementsPage = useCallback(
    async (mode: 'initial' | 'more') => {
      if (mode === 'more' && (!movementsCursorRef.current || loadingMoreMovements)) return;
      if (mode === 'initial') {
        setMovementsLoading(true);
        movementsCursorRef.current = null;
      } else {
        setLoadingMoreMovements(true);
      }

      try {
        const scopeConstraints: QueryConstraint[] = isSuperAdmin
          ? []
          : [where('actorUid', '==', userProfile.uid)];
        const q = query(
          collection(db, 'stockMovements'),
          ...scopeConstraints,
          orderBy('createdAt', 'desc'),
          orderBy(documentId(), 'desc'),
          ...(mode === 'more' && movementsCursorRef.current
            ? [startAfter(movementsCursorRef.current)]
            : []),
          limit(MOVEMENTS_PAGE_SIZE)
        );
        const snap = await getDocs(q);
        const list = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<StockMovementRecord, 'id'>),
        }));
        movementsCursorRef.current = snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null;
        setHasMoreMovements(snap.docs.length === MOVEMENTS_PAGE_SIZE);
        setMovements((prev) => {
          if (mode === 'initial') return list;
          const seen = new Set(prev.map((item) => item.id));
          return [...prev, ...list.filter((item) => !seen.has(item.id))];
        });
      } catch (err) {
        try {
          handleFirestoreError(err, OperationType.LIST, 'stockMovements');
        } catch (wrapped) {
          setDataError(extractErrorMessage(wrapped, 'Failed to load stock movements.'));
        }
      } finally {
        setMovementsLoading(false);
        setLoadingMoreMovements(false);
      }
    },
    [isSuperAdmin, userProfile.uid, loadingMoreMovements]
  );

  useEffect(() => {
    if (activeSubTab !== 'history') return;
    if (!historyDirtyRef.current && (uploadHistory.length > 0 || movements.length > 0)) {
      return;
    }
    historyDirtyRef.current = false;
    void fetchUploadHistoryPage('initial');
    void fetchMovementsPage('initial');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSubTab, canManageStock, isSalesAdmin, isSuperAdmin, userProfile.uid]);

  const balancesMap = useMemo(() => {
    const map = new Map<string, StockBalanceRecord>();
    for (const b of stockBalances) {
      map.set(b.itemCode.trim().toUpperCase(), b);
    }
    return map;
  }, [stockBalances]);

  // Only include stock items matched to Item Master — omit non-master entries
  const masterStockItems = useMemo(
    () =>
      stockItems.filter(
        (s) => s.verificationStatus === 'verified' && Boolean(s.linkedItemCode)
      ),
    [stockItems]
  );

  const stockItemsByNormName = useMemo(() => {
    const map = new Map<string, StockItemRecord>();
    for (const s of masterStockItems) {
      const key = s.normalizedName || normalizeStockItemName(s.itemName);
      if (key) map.set(key, s);
    }
    return map;
  }, [masterStockItems]);

  const mergedRows = useMemo<MergedStockRow[]>(() => {
    const seen = new Set<string>();
    const list: MergedStockRow[] = [];

    for (const item of itemsCatalog) {
      const code = item.itemCode.trim().toUpperCase();
      seen.add(code);
      const bal = balancesMap.get(code);
      let linkedStock: StockItemRecord | undefined;
      for (const norm of getItemStockMatchNames(item)) {
        linkedStock = stockItemsByNormName.get(norm);
        if (linkedStock) break;
      }

      const isTracked = Boolean(linkedStock || bal);
      // System stock from PR/NB uploads is treated as Physical / Available Stock on an item-code basis
      const physical = linkedStock
        ? roundQty(linkedStock.stockQty)
        : bal
          ? roundQty(bal.physicalStock)
          : 0;
      const threshold = bal?.lowStockThreshold ?? DEFAULT_LOW_STOCK_THRESHOLD;
      const calc = calculateStockMetrics({
        physicalStock: physical,
        currentOrderQty: 0,
        lowStockThreshold: threshold,
      });

      list.push({
        itemCode: code,
        itemName: item.itemName || item.description || linkedStock?.itemName || bal?.itemName || code,
        category: item.category || 'Aluminium Extrusions',
        itemSeries: item.itemSeries || linkedStock?.grade || '',
        uom: linkedStock?.unit || item.unitOfMeasurement || item.weightUnit || 'units',
        competitorCodes: getCompetitorCodesForItem(code, item, conversionsCatalog),
        hasBalanceDoc: isTracked,
        physicalStock: physical,
        reservedQuantity: 0,
        availableStock: calc.availableStock,
        lowStockThreshold: threshold,
        lastUpdatedDate: linkedStock?.stockDate || bal?.lastUpdatedDate || '—',
        updatedByEmail: linkedStock?.updatedByEmail || bal?.updatedByEmail || '',
        level: isTracked ? calc.level : 'yellow',
        label: isTracked ? calc.label : 'Not Initialized',
        linkedStockKey: linkedStock?.stockKey,
        grade: linkedStock?.grade,
      });
    }

    // Include any stock balance doc whose item isn't in the active catalog filter
    for (const bal of stockBalances) {
      const code = bal.itemCode.trim().toUpperCase();
      if (seen.has(code)) continue;
      const threshold = bal.lowStockThreshold ?? DEFAULT_LOW_STOCK_THRESHOLD;
      const calc = calculateStockMetrics({
        physicalStock: bal.physicalStock,
        currentOrderQty: 0,
        lowStockThreshold: threshold,
      });
      list.push({
        itemCode: code,
        itemName: bal.itemName || code,
        category: 'Tracked',
        itemSeries: '',
        uom: 'units',
        competitorCodes: [],
        hasBalanceDoc: true,
        physicalStock: roundQty(bal.physicalStock),
        reservedQuantity: 0,
        availableStock: calc.availableStock,
        lowStockThreshold: threshold,
        lastUpdatedDate: bal.lastUpdatedDate || '—',
        updatedByEmail: bal.updatedByEmail || '',
        level: calc.level,
        label: calc.label,
      });
    }

    return list.sort((a, b) => {
      if (a.availableStock < 0 && b.availableStock >= 0) return -1;
      if (b.availableStock < 0 && a.availableStock >= 0) return 1;
      if (a.hasBalanceDoc && !b.hasBalanceDoc) return -1;
      if (!a.hasBalanceDoc && b.hasBalanceDoc) return 1;
      return a.itemCode.localeCompare(b.itemCode);
    });
  }, [itemsCatalog, stockBalances, balancesMap, stockItemsByNormName, conversionsCatalog]);

  const kpis = useMemo(() => {
    const tracked = mergedRows.filter((r) => r.hasBalanceDoc);
    // Deduplicate shared stockKeys so physical warehouse stock isn't double-counted across aliases
    const countedStockKeys = new Set<string>();
    let totalPhysical = 0;
    for (const r of tracked) {
      const dedupeKey = r.linkedStockKey || `code:${r.itemCode}`;
      if (countedStockKeys.has(dedupeKey)) continue;
      countedStockKeys.add(dedupeKey);
      totalPhysical += r.physicalStock;
    }
    const totalAvailable = roundQty(totalPhysical);
    const outOfStockCount = tracked.filter((r) => r.availableStock <= 0).length;
    const lowCount = tracked.filter((r) => r.availableStock > 0 && r.level === 'yellow').length;

    return {
      trackedCount: tracked.length,
      catalogCount: itemsCatalog.length,
      totalPhysical: totalAvailable,
      totalAvailable,
      negativeCount: outOfStockCount,
      lowCount,
    };
  }, [mergedRows, itemsCatalog.length]);

  const gradeDashboards = useMemo(() => {
    const computeForGrade = (grade: OrderSeries) => {
      const gradeCatalogCount = itemsCatalog.filter((i) => i.itemSeries === grade).length;
      const gradeRows = mergedRows.filter((r) => (r.grade || r.itemSeries) === grade);
      const tracked = gradeRows.filter((r) => r.hasBalanceDoc);

      const countedStockKeys = new Set<string>();
      let totalPhysical = 0;
      for (const r of tracked) {
        const dedupeKey = r.linkedStockKey || `code:${r.itemCode}`;
        if (countedStockKeys.has(dedupeKey)) continue;
        countedStockKeys.add(dedupeKey);
        totalPhysical += r.physicalStock;
      }

      const totalAvailable = roundQty(totalPhysical);
      const outOfStockCount = tracked.filter((r) => r.availableStock <= 0).length;
      const lowCount = tracked.filter((r) => r.availableStock > 0 && r.level === 'yellow').length;

      const gradeStockDocs = masterStockItems.filter((s) => s.grade === grade);
      const pendingVerificationCount = 0;
      const latestStockDate = gradeStockDocs.reduce((latest, s) => {
        if (!s.stockDate) return latest;
        return !latest || s.stockDate > latest ? s.stockDate : latest;
      }, '');

      return {
        grade,
        trackedCount: tracked.length,
        catalogCount: gradeCatalogCount,
        totalPhysical: totalAvailable,
        totalAvailable,
        negativeCount: outOfStockCount,
        lowCount,
        pendingVerificationCount,
        latestStockDate,
      };
    };

    return {
      PR: computeForGrade('PR'),
      NB: computeForGrade('NB'),
    };
  }, [itemsCatalog, mergedRows, masterStockItems]);

  const filteredStockRows = useMemo(() => {
    const q = stockSearch.trim().toLowerCase();
    return mergedRows.filter((row) => {
      if (levelFilter === 'tracked' && !row.hasBalanceDoc) return false;
      if (levelFilter === 'sufficient' && (!row.hasBalanceDoc || row.level !== 'green')) return false;
      if (levelFilter === 'low' && (!row.hasBalanceDoc || row.availableStock <= 0 || row.level !== 'yellow')) return false;
      if (levelFilter === 'negative' && (!row.hasBalanceDoc || row.availableStock > 0)) return false;
      if (!q) return true;
      const compText = row.competitorCodes.map((c) => c.code).join(' ').toLowerCase();
      return (
        row.itemCode.toLowerCase().includes(q) ||
        row.itemName.toLowerCase().includes(q) ||
        compText.includes(q)
      );
    });
  }, [mergedRows, stockSearch, levelFilter]);

  const filteredMovements = useMemo(() => {
    const q = movSearch.trim().toLowerCase();
    return movements.filter((m) => {
      if (movTypeFilter !== 'all' && m.movementType !== movTypeFilter) return false;
      if (!q) return true;
      return (
        m.itemCode.toLowerCase().includes(q) ||
        m.itemName.toLowerCase().includes(q) ||
        (m.orderNumber || '').toLowerCase().includes(q) ||
        (m.customerName || '').toLowerCase().includes(q) ||
        (m.referenceId || '').toLowerCase().includes(q) ||
        (m.reason || '').toLowerCase().includes(q) ||
        (m.actorEmail || '').toLowerCase().includes(q)
      );
    });
  }, [movements, movSearch, movTypeFilter]);

  const inspectedUploadMovements = useMemo(() => {
    if (!inspectUploadRef) return [];
    return movements.filter((m) => m.referenceId === inspectUploadRef.uploadRefNumber);
  }, [movements, inspectUploadRef]);

  const filteredGradeStockItems = useMemo(() => {
    const q = gradeSearch.trim().toLowerCase();
    return [...masterStockItems]
      .filter((s) => {
        if (gradeFilter !== 'all' && s.grade !== gradeFilter) return false;
        if (gradeVerifyFilter !== 'all' && s.verificationStatus !== gradeVerifyFilter) return false;
        if (!q) return true;
        return (
          s.itemName.toLowerCase().includes(q) ||
          (s.linkedItemCode || '').toLowerCase().includes(q) ||
          s.stockKey.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        if (a.grade !== b.grade) return a.grade.localeCompare(b.grade);
        return a.itemName.localeCompare(b.itemName);
      });
  }, [masterStockItems, gradeSearch, gradeFilter, gradeVerifyFilter]);

  const gradePreviewRows = useMemo(() => {
    if (!gradeParseResult) return [];
    if (gradePreviewFilter === 'all') return gradeParseResult.rows;
    return gradeParseResult.rows.filter((r) => r.status === gradePreviewFilter);
  }, [gradeParseResult, gradePreviewFilter]);

  const gradeActionableCount = useMemo(() => {
    if (!gradeParseResult) return 0;
    const s = gradeParseResult.summary;
    return s.updateCount + s.newCount + s.missingZeroCount;
  }, [gradeParseResult]);

  const openGradeUploadModal = (grade: OrderSeries) => {
    setGradeUploadGrade(grade);
    setGradeUploadFile(null);
    setGradeParseResult(null);
    setGradeUploadError(null);
    setGradePreviewFilter('all');
    if (gradeFileInputRef.current) gradeFileInputRef.current.value = '';
  };

  const closeGradeUploadModal = () => {
    setGradeUploadGrade(null);
    setGradeUploadFile(null);
    setGradeParseResult(null);
    setGradeUploadError(null);
    setGradePreviewFilter('all');
    if (gradeFileInputRef.current) gradeFileInputRef.current.value = '';
  };

  const handleDownloadGradeTemplate = async (grade: OrderSeries) => {
    setDataError(null);
    try {
      const buffer = await buildGradeStockTemplateBuffer(grade);
      triggerExcelDownload(buffer, `UConnect_${grade}_Stock_Template.xlsx`);
    } catch (err) {
      setGradeUploadError(err instanceof Error ? err.message : 'Unable to generate grade stock template.');
    }
  };

  const handleDownloadGradeCsvTemplate = (grade: OrderSeries) => {
    setDataError(null);
    try {
      const csv = buildGradeStockCsvTemplate(grade);
      triggerCsvDownload(csv, `UConnect_${grade}_Stock_Template.csv`);
    } catch (err) {
      setGradeUploadError(err instanceof Error ? err.message : 'Unable to generate CSV stock template.');
    }
  };

  const handleGradeFileChange = async (file: File | null) => {
    if (!gradeUploadGrade) return;
    setGradeUploadFile(file);
    setGradeParseResult(null);
    setGradeUploadError(null);
    setGradePreviewFilter('all');
    if (!file) return;

    setGradeParsing(true);
    try {
      const result = await parseGradeStockExcelFile({
        file,
        grade: gradeUploadGrade,
        itemsCatalog,
        existingStockItems: masterStockItems,
      });
      setGradeParseResult(result);
      if (result.fatalError) {
        setGradeUploadError(result.fatalError);
      }
    } catch (err) {
      setGradeUploadError(err instanceof Error ? err.message : 'Failed to parse Excel file.');
    } finally {
      setGradeParsing(false);
    }
  };

  const handleConfirmGradeUpload = async () => {
    if (!gradeUploadGrade || !gradeUploadFile || !gradeParseResult || !isSalesAdmin) return;
    if (gradeActionableCount === 0) {
      setGradeUploadError('No eligible rows to apply for this stock upload.');
      return;
    }

    setGradeUploading(true);
    setGradeUploadError(null);
    try {
      const refNum = generateStockUploadRefNumber();
      const summary = await applyGradeStockUpload({
        grade: gradeUploadGrade,
        stockDate: gradeParseResult.stockDate,
        rows: gradeParseResult.rows,
        omittedNotInMasterCount: gradeParseResult.summary.omittedNotInMasterCount,
        fileName: gradeUploadFile.name,
        uploadRefNumber: refNum,
        actor: {
          uid: userProfile.uid,
          email: userProfile.email,
          displayName: userProfile.displayName,
        },
      });
      setStatusBanner(
        `${gradeUploadGrade} Stock Update (${refNum}, As On ${gradeParseResult.stockDate}) saved: ${summary.updatedCount} updated, ${summary.createdCount} new, ${summary.missingZeroedCount} set to 0, ${summary.omittedNotInMasterCount} not in Item Master omitted, ${summary.wrongGradeSkippedCount} wrong-grade skipped.`
      );
      historyDirtyRef.current = true;
      onRefreshStock?.();
      setActiveSubTab('gradeStock');
      closeGradeUploadModal();
    } catch (err) {
      setGradeUploadError(extractErrorMessage(err, `Failed to apply ${gradeUploadGrade} stock update.`));
    } finally {
      setGradeUploading(false);
    }
  };

  const handleDownloadTemplate = async () => {
    setDataError(null);
    try {
      const buffer = await buildStockTemplateExcelBuffer();
      triggerExcelDownload(buffer, 'UConnect_Stock_Upload_Template.xlsx');
    } catch (err) {
      setDataError(err instanceof Error ? err.message : 'Unable to generate Excel template.');
    }
  };

  const handleFileChange = async (file: File | null) => {
    setSelectedFile(file);
    setParseResult(null);
    setUploadError(null);
    if (!file) return;

    setParsing(true);
    try {
      const result = await parseStockImportFile(file, itemsCatalog, balancesMap);
      setParseResult(result);
      if (result.fatalError) {
        setUploadError(result.fatalError);
      }
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : 'Failed to parse Excel file.');
    } finally {
      setParsing(false);
    }
  };

  const handleConfirmUpload = async () => {
    if (!selectedFile || !parseResult || !canManageStock) return;
    const actionable = parseResult.rows.filter(
      (r) => r.status === 'create' || r.status === 'update'
    );
    if (actionable.length === 0) {
      setUploadError('No valid new or updated rows to apply.');
      return;
    }

    setUploading(true);
    setUploadError(null);
    try {
      const refNum = generateStockUploadRefNumber();
      const summary = await applyStockExcelUpload({
        rows: parseResult.rows,
        fileName: selectedFile.name,
        uploadRefNumber: refNum,
        actor: {
          uid: userProfile.uid,
          email: userProfile.email,
          displayName: userProfile.displayName,
        },
      });
      setStatusBanner(
        `Upload ${refNum} completed: ${summary.createdCount} new, ${summary.updatedCount} updated, ${summary.unchangedCount} unchanged, ${summary.duplicateCount} duplicate, ${summary.invalidCount} invalid.`
      );
      historyDirtyRef.current = true;
      onRefreshStock?.();
      setUploadModalOpen(false);
      setSelectedFile(null);
      setParseResult(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
    } catch (err) {
      setUploadError(extractErrorMessage(err, 'Failed to apply stock upload.'));
    } finally {
      setUploading(false);
    }
  };

  const openAdjustModal = (row: MergedStockRow) => {
    setAdjustTarget(row);
    setAdjustQtyInput(String(row.physicalStock));
    setAdjustThresholdInput(String(row.lowStockThreshold));
    setAdjustReason('');
    setAdjustError(null);
  };

  const handleSubmitAdjustment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adjustTarget || !canManageStock) return;

    const newPhysical = Number(adjustQtyInput);
    const threshold = Number(adjustThresholdInput);
    if (!Number.isFinite(newPhysical) || newPhysical < 0) {
      setAdjustError('Enter a valid non-negative Physical Stock Quantity.');
      return;
    }
    if (!Number.isFinite(threshold) || threshold < 0) {
      setAdjustError('Low stock threshold must be 0 or greater.');
      return;
    }
    if (adjustReason.trim().length < 3) {
      setAdjustError('Adjustment reason is mandatory (at least 3 characters).');
      return;
    }

    setAdjustBusy(true);
    setAdjustError(null);
    try {
      const res = await applyManualStockAdjustment({
        itemCode: adjustTarget.itemCode,
        itemName: adjustTarget.itemName,
        newPhysicalStock: newPhysical,
        lowStockThreshold: threshold,
        reason: adjustReason.trim(),
        linkedStockKey: isSalesAdmin ? adjustTarget.linkedStockKey : undefined,
        actor: {
          uid: userProfile.uid,
          email: userProfile.email,
          displayName: userProfile.displayName,
        },
      });
      setStatusBanner(
        `Adjusted ${adjustTarget.itemCode}: Physical ${formatStockQty(res.previousPhysical)} → ${formatStockQty(res.newPhysical)} (Available: ${formatStockQty(res.newAvailable)}).`
      );
      historyDirtyRef.current = true;
      onRefreshStock?.();
      setAdjustTarget(null);
    } catch (err) {
      setAdjustError(extractErrorMessage(err, 'Unable to adjust stock quantity.'));
    } finally {
      setAdjustBusy(false);
    }
  };

  const renderStockBadge = (row: MergedStockRow) => {
    if (!row.hasBalanceDoc) {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded border text-slate-600 bg-slate-50 border-slate-200 whitespace-nowrap">
          Not Set
        </span>
      );
    }
    if (row.level === 'red') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold rounded border text-red-700 bg-red-50 border-red-200 whitespace-nowrap">
          <XCircle className="w-3 h-3 shrink-0" />
          <span>{formatStockQty(row.availableStock)}</span>
        </span>
      );
    }
    if (row.level === 'yellow') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold rounded border text-amber-800 bg-amber-50 border-amber-200 whitespace-nowrap">
          <AlertTriangle className="w-3 h-3 shrink-0" />
          <span>{formatStockQty(row.availableStock)}</span>
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold rounded border text-emerald-700 bg-emerald-50 border-emerald-200 whitespace-nowrap">
        <CheckCircle2 className="w-3 h-3 shrink-0" />
        <span>{formatStockQty(row.availableStock)}</span>
      </span>
    );
  };

  const adjustPreviewAvailable = useMemo(() => {
    if (!adjustTarget) return 0;
    const parsed = Number(adjustQtyInput);
    if (!Number.isFinite(parsed)) return adjustTarget.availableStock;
    return roundQty(parsed);
  }, [adjustTarget, adjustQtyInput]);

  return (
    <div className="space-y-4 sm:space-y-5">
      {/* Separate PR & NB Stock Dashboards */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-3 sm:gap-4">
        {(['PR', 'NB'] as const).map((grade) => {
          const stats = gradeDashboards[grade];
          const isPr = grade === 'PR';
          const accentBorder = isPr ? 'border-emerald-200/80' : 'border-blue-200/80';
          const headerTint = isPr
            ? 'bg-emerald-50/55 border-emerald-100/90'
            : 'bg-blue-50/55 border-blue-100/90';
          const badgeBg = isPr ? 'bg-emerald-600' : 'bg-blue-600';
          const accentText = isPr ? 'text-emerald-800' : 'text-blue-800';
          const linkText = isPr
            ? 'text-emerald-700 hover:text-emerald-900'
            : 'text-blue-700 hover:text-blue-900';

          return (
            <section
              key={grade}
              aria-label={`${grade} Stock Dashboard`}
              className={`glass-card rounded-2xl overflow-hidden border ${accentBorder}`}
            >
              <div
                className={`px-4 py-2.5 border-b flex flex-wrap items-center justify-between gap-2 ${headerTint}`}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    className={`px-2 py-0.5 rounded-md text-[11px] font-bold text-white shrink-0 ${badgeBg}`}
                  >
                    {grade}
                  </span>
                  <h2 className={`text-sm font-semibold truncate ${accentText}`}>
                    {grade} Stock Dashboard
                  </h2>
                  {stats.latestStockDate && (
                    <span className="text-[11px] font-mono text-slate-600 whitespace-nowrap">
                      As On {stats.latestStockDate}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setGradeFilter(grade);
                    setGradeVerifyFilter('all');
                    setActiveSubTab('gradeStock');
                  }}
                  className={`text-xs font-medium whitespace-nowrap hover:underline ${linkText}`}
                >
                  View {grade} Items
                </button>
              </div>

              <div className="p-3 sm:p-4 grid grid-cols-3 gap-2.5 sm:gap-3">
                <div className="rounded-xl bg-white/75 border border-slate-200/70 p-3 space-y-0.5 min-w-0">
                  <p className="text-[11px] font-medium text-slate-500 truncate">Tracked Items</p>
                  <p className="text-lg sm:text-xl font-bold text-slate-900 font-mono tabular-nums">
                    {stats.trackedCount}
                  </p>
                  <p className="text-[10px] text-slate-500 tabular-nums truncate">
                    of {stats.catalogCount} {grade} codes
                  </p>
                </div>

                <div className="rounded-xl bg-white/75 border border-slate-200/70 p-3 space-y-0.5 min-w-0">
                  <p className="text-[11px] font-medium text-slate-500 truncate">Available Stock</p>
                  <p className="text-lg sm:text-xl font-bold text-emerald-700 font-mono tabular-nums truncate">
                    {formatStockQty(stats.totalAvailable)}
                  </p>
                  <p className="text-[10px] text-slate-500 tabular-nums truncate">
                    Physical warehouse qty
                  </p>
                </div>

                <div className="rounded-xl bg-white/75 border border-slate-200/70 p-3 space-y-0.5 min-w-0">
                  <p className="text-[11px] font-medium text-slate-500 truncate">Stock Alerts</p>
                  <p
                    className={`text-lg sm:text-xl font-bold font-mono tabular-nums ${
                      stats.negativeCount > 0
                        ? 'text-red-700'
                        : stats.lowCount > 0
                          ? 'text-amber-700'
                          : 'text-emerald-700'
                    }`}
                  >
                    {stats.negativeCount + stats.lowCount}
                  </p>
                  <p className="text-[10px] text-slate-500 tabular-nums truncate">
                    {stats.negativeCount} zero · {stats.lowCount} low
                  </p>
                </div>
              </div>

              {stats.pendingVerificationCount > 0 && (
                <div className="px-4 py-2 border-t border-amber-200/70 bg-amber-50/70 flex items-center justify-between gap-2 text-[11px] text-amber-900">
                  <span className="inline-flex items-center gap-1.5 min-w-0">
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                    <span className="truncate">
                      {stats.pendingVerificationCount} {grade} item{stats.pendingVerificationCount === 1 ? '' : 's'} pending verification
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setGradeFilter(grade);
                      setGradeVerifyFilter('pending_verification');
                      setActiveSubTab('gradeStock');
                    }}
                    className="font-semibold text-amber-800 hover:underline whitespace-nowrap"
                  >
                    Review
                  </button>
                </div>
              )}
            </section>
          );
        })}
      </div>

      {statusBanner && (
        <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center justify-between gap-3 text-xs text-emerald-900">
          <div className="flex items-center gap-2 min-w-0">
            <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
            <span>{statusBanner}</span>
          </div>
          <button
            type="button"
            onClick={() => setStatusBanner(null)}
            className="text-emerald-800 hover:text-emerald-950 font-medium shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {dataError && (
        <div className="p-3.5 rounded-xl bg-red-50 border border-red-200 flex items-center justify-between gap-3 text-xs text-red-700">
          <span className="break-words">{dataError}</span>
          <button
            type="button"
            onClick={() => setDataError(null)}
            className="font-medium hover:text-red-900 shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Main Frosted Glass Panel */}
      <div className="glass-panel rounded-2xl overflow-hidden">
        {/* Sub-Tab Bar + Actions */}
        <div className="px-4 py-3 border-b border-slate-200/80 flex flex-wrap items-center justify-between gap-3 bg-white/40">
          <div className="flex items-center gap-1 p-1 bg-slate-100/80 rounded-xl overflow-x-auto no-scrollbar">
            <button
              type="button"
              onClick={() => setActiveSubTab('gradeStock')}
              className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap inline-flex items-center gap-1.5 ${
                activeSubTab === 'gradeStock'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <FileSpreadsheet className="w-3.5 h-3.5" />
              <span>PR / NB Stock</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveSubTab('balances')}
              className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap inline-flex items-center gap-1.5 ${
                activeSubTab === 'balances'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Boxes className="w-3.5 h-3.5" />
              <span>Stock Balances</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveSubTab('history')}
              className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap inline-flex items-center gap-1.5 ${
                activeSubTab === 'history'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <History className="w-3.5 h-3.5" />
              <span>Uploads &amp; Movements</span>
            </button>
          </div>

          {(isSalesAdmin || canManageStock) && (
            <div className="flex flex-wrap items-center gap-2">
              {isSalesAdmin && (
                <>
                  <button
                    type="button"
                    onClick={() => openGradeUploadModal('PR')}
                    className="px-3.5 py-1.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>Update PR Stock</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => openGradeUploadModal('NB')}
                    className="px-3.5 py-1.5 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>Update NB Stock</span>
                  </button>
                </>
              )}
              {canManageStock && (
                <>
                  <button
                    type="button"
                    onClick={() => void handleDownloadTemplate()}
                    className="px-3 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 inline-flex items-center gap-1.5 whitespace-nowrap"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Download Template</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setUploadModalOpen(true);
                      setUploadError(null);
                    }}
                    className="px-3 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>Legacy Upload</span>
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        {/* Sub-Tab 0: PR / NB Grade Stock (Item Name Keyed) */}
        {activeSubTab === 'gradeStock' && (
          <div>
            <div className="p-3 sm:p-4 border-b border-slate-200/70 flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex flex-wrap items-center gap-2 flex-1 min-w-0">
                <div className="relative flex-1 min-w-[180px] max-w-sm">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={gradeSearch}
                    onChange={(e) => setGradeSearch(e.target.value)}
                    placeholder="Search Stock Item Name or Ultra Code..."
                    className="w-full pl-9 pr-3 py-1.5 sm:py-2 text-xs sm:text-sm border border-slate-300 rounded-lg bg-white/90 focus:outline-none focus:ring-2 focus:ring-emerald-600"
                  />
                </div>
                <select
                  aria-label="Filter grade"
                  value={gradeFilter}
                  onChange={(e) => setGradeFilter(e.target.value as 'all' | OrderSeries)}
                  className="px-3 py-1.5 sm:py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-600"
                >
                  <option value="all">All Grades ({masterStockItems.length})</option>
                  <option value="PR">PR Grade ({masterStockItems.filter((s) => s.grade === 'PR').length})</option>
                  <option value="NB">NB Grade ({masterStockItems.filter((s) => s.grade === 'NB').length})</option>
                </select>
                {gradeVerifyFilter !== 'all' && (
                  <button
                    type="button"
                    onClick={() => setGradeVerifyFilter('all')}
                    className="px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
                  >
                    Clear filter
                  </button>
                )}
              </div>
              <span className="text-xs font-mono text-slate-500 tabular-nums whitespace-nowrap">
                {filteredGradeStockItems.length} stock item{filteredGradeStockItems.length === 1 ? '' : 's'}
              </span>
            </div>

            {stockItemsLoading ? (
              <div className="p-6 space-y-2.5">
                {[1, 2, 3, 4].map((i) => (
                  <div key={i} className="h-10 bg-slate-100 rounded animate-pulse" />
                ))}
              </div>
            ) : filteredGradeStockItems.length === 0 ? (
              <div className="p-10 text-center space-y-2">
                <p className="text-sm font-medium text-slate-900">No PR/NB stock records yet</p>
                <p className="text-xs text-slate-500">
                  {isSalesAdmin
                    ? 'Click "Update PR Stock" or "Update NB Stock" above to upload an Excel report.'
                    : 'Sales Admin has not uploaded PR/NB stock reports yet.'}
                </p>
              </div>
            ) : viewport.isMobile ? (
              <div className="divide-y divide-slate-200/80">
                {filteredGradeStockItems.map((item) => (
                  <div key={item.stockKey} className="p-3.5 space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-slate-900 break-words">
                          {item.itemName}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 mt-0.5 text-[11px]">
                          <span
                            className={`px-1.5 py-0.5 rounded font-bold text-[10px] ${
                              item.grade === 'PR'
                                ? 'bg-emerald-600 text-white'
                                : 'bg-blue-600 text-white'
                            }`}
                          >
                            {item.grade}
                          </span>
                          {item.linkedItemCode && (
                            <span className="font-mono text-emerald-700">{item.linkedItemCode}</span>
                          )}
                          <span className="font-mono text-slate-500">{item.stockDate || '—'}</span>
                        </div>
                      </div>
                      <span
                        className={`px-2 py-0.5 text-[10px] font-semibold rounded border whitespace-nowrap ${
                          item.verificationStatus === 'verified'
                            ? 'text-emerald-700 bg-emerald-50 border-emerald-200'
                            : 'text-amber-800 bg-amber-50 border-amber-200'
                        }`}
                      >
                        {item.verificationStatus === 'verified' ? 'Verified' : 'Pending Verification'}
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-2 text-[11px] font-mono bg-slate-50/80 rounded-lg p-2">
                      <div>
                        <span className="block text-[10px] font-sans text-slate-500">Available Stock</span>
                        <span
                          className={`font-bold ${
                            item.stockQty <= 0 ? 'text-red-700' : 'text-emerald-700'
                          }`}
                        >
                          {formatStockQty(item.stockQty)} {item.unit}
                        </span>
                      </div>
                      <div>
                        <span className="block text-[10px] font-sans text-slate-500">Weight (Kg)</span>
                        <span className="font-semibold text-slate-900">
                          {item.weightKg > 0 ? formatStockQty(item.weightKg) : '—'}
                        </span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="w-full max-h-[calc(var(--app-vh,100dvh)-16rem)] min-h-[320px] overflow-y-auto overflow-x-auto">
                <table className="w-full table-fixed text-left border-collapse">
                  <thead className="sticky top-0 z-20">
                    <tr className="bg-slate-50/95 backdrop-blur-md text-[11px] font-medium text-slate-600 shadow-[0_1px_0_0_rgba(226,232,240,0.9)]">
                      <th className="sticky top-0 z-20 bg-slate-50/95 backdrop-blur-md py-2.5 px-3 w-[28%]">Item Name</th>
                      <th className="sticky top-0 z-20 bg-slate-50/95 backdrop-blur-md py-2.5 px-2 w-[7%] text-center">Grade</th>
                      <th className="sticky top-0 z-20 bg-slate-50/95 backdrop-blur-md py-2.5 px-2 w-[13%]">Ultra Code</th>
                      <th className="sticky top-0 z-20 bg-slate-50/95 backdrop-blur-md py-2.5 px-2 w-[12%] text-right">Available Stock</th>
                      <th className="sticky top-0 z-20 bg-slate-50/95 backdrop-blur-md py-2.5 px-2 w-[8%]">Unit</th>
                      <th className="sticky top-0 z-20 bg-slate-50/95 backdrop-blur-md py-2.5 px-2 w-[10%] text-right">Weight (Kg)</th>
                      <th className="sticky top-0 z-20 bg-slate-50/95 backdrop-blur-md py-2.5 px-2 w-[11%]">Stock Date</th>
                      <th className="sticky top-0 z-20 bg-slate-50/95 backdrop-blur-md py-2.5 px-2.5 w-[11%] text-right">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200/80 text-xs">
                    {filteredGradeStockItems.map((item) => (
                      <tr key={item.stockKey} className="hover:bg-slate-50/70 transition-colors">
                        <td className="py-2.5 px-3 font-medium text-slate-900 truncate" title={item.itemName}>
                          {item.itemName}
                        </td>
                        <td className="py-2.5 px-2 text-center">
                          <span
                            className={`inline-flex px-1.5 py-0.5 rounded text-[10px] font-bold ${
                              item.grade === 'PR'
                                ? 'bg-emerald-600 text-white'
                                : 'bg-blue-600 text-white'
                            }`}
                          >
                            {item.grade}
                          </span>
                        </td>
                        <td className="py-2.5 px-2 font-mono text-emerald-700 truncate">
                          {item.linkedItemCode || <span className="text-slate-400 font-sans">—</span>}
                        </td>
                        <td
                          className={`py-2.5 px-2 text-right font-mono font-bold tabular-nums ${
                            item.stockQty <= 0 ? 'text-red-700' : 'text-emerald-700'
                          }`}
                        >
                          {formatStockQty(item.stockQty)}
                        </td>
                        <td className="py-2.5 px-2 text-slate-600 truncate">{item.unit || '—'}</td>
                        <td className="py-2.5 px-2 text-right font-mono text-slate-700 tabular-nums">
                          {item.weightKg > 0 ? formatStockQty(item.weightKg) : '—'}
                        </td>
                        <td className="py-2.5 px-2 font-mono text-slate-600 tabular-nums truncate">
                          {item.stockDate || '—'}
                        </td>
                        <td className="py-2.5 px-2.5 text-right">
                          <span
                            className={`inline-flex px-1.5 py-0.5 text-[10px] font-semibold rounded border whitespace-nowrap ${
                              item.verificationStatus === 'verified'
                                ? 'text-emerald-700 bg-emerald-50 border-emerald-200'
                                : 'text-amber-800 bg-amber-50 border-amber-200'
                            }`}
                          >
                            {item.verificationStatus === 'verified' ? 'Verified' : 'Pending Verification'}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* Sub-Tab 1: Stock Balances & Manual Adjustments */}
        {activeSubTab === 'balances' && (
          <div>
            <div className="p-3 sm:p-4 border-b border-slate-200/70 flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex flex-wrap items-center gap-2.5 flex-1 min-w-0">
                <div className="relative flex-1 min-w-[180px] max-w-sm">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={stockSearch}
                    onChange={(e) => setStockSearch(e.target.value)}
                    placeholder="Search Ultra, Alumex, Swisstek, item name..."
                    className="w-full pl-9 pr-3 py-1.5 sm:py-2 text-xs sm:text-sm border border-slate-300 rounded-lg bg-white/90 focus:outline-none focus:ring-2 focus:ring-emerald-600"
                  />
                </div>
                <select
                  aria-label="Filter stock status"
                  value={levelFilter}
                  onChange={(e) => setLevelFilter(e.target.value as StockLevelFilter)}
                  className="px-3 py-1.5 sm:py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-600"
                >
                  <option value="all">All Catalog Items ({mergedRows.length})</option>
                  <option value="tracked">Tracked Only ({kpis.trackedCount})</option>
                  <option value="sufficient">In Stock</option>
                  <option value="low">Low Stock ({kpis.lowCount})</option>
                  <option value="negative">Out of Stock ({kpis.negativeCount})</option>
                </select>
              </div>
              <span className="text-xs font-mono text-slate-500 tabular-nums whitespace-nowrap">
                Showing {filteredStockRows.length} item{filteredStockRows.length === 1 ? '' : 's'}
              </span>
            </div>

            {itemsLoading || stockBalancesLoading || stockItemsLoading ? (
              <div className="p-6 space-y-2.5">
                {[1, 2, 3, 4, 5].map((i) => (
                  <div key={i} className="h-10 bg-slate-100 rounded animate-pulse" />
                ))}
              </div>
            ) : filteredStockRows.length === 0 ? (
              <div className="p-10 text-center space-y-2">
                <p className="text-sm font-medium text-slate-900">No matching stock items</p>
                <p className="text-xs text-slate-500">
                  Upload an Excel stock sheet or adjust your search filter.
                </p>
              </div>
            ) : viewport.isMobile ? (
              <div className="divide-y divide-slate-200/80">
                {filteredStockRows.map((row) => (
                  <div key={row.itemCode} className="p-3.5 space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="font-mono text-xs font-semibold text-emerald-700">
                          {row.itemCode}
                        </div>
                        <div className="text-xs font-medium text-slate-900 break-words">
                          {row.itemName}
                        </div>
                        {row.competitorCodes.length > 0 && (
                          <div className="text-[11px] font-mono text-slate-500 flex flex-wrap gap-x-2 mt-0.5">
                            {row.competitorCodes.map((c) => (
                              <span key={`${c.label}-${c.code}`}>
                                {c.label}: {c.code}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                      {renderStockBadge(row)}
                    </div>
                    <div className="grid grid-cols-2 gap-2 text-[11px] font-mono bg-slate-50/80 rounded-lg p-2">
                      <div>
                        <span className="block text-[10px] font-sans text-slate-500">Available Stock</span>
                        <span className="font-semibold text-slate-900">
                          {formatStockQty(row.availableStock)}
                        </span>
                      </div>
                      <div>
                        <span className="block text-[10px] font-sans text-slate-500">Updated</span>
                        <span className="text-slate-700">{row.lastUpdatedDate}</span>
                      </div>
                    </div>
                    {canManageStock && (
                      <div className="flex justify-end">
                        <button
                          type="button"
                          onClick={() => openAdjustModal(row)}
                          className="px-2.5 py-1 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-md hover:bg-slate-50 inline-flex items-center gap-1"
                        >
                          <Pencil className="w-3 h-3" />
                          <span>Adjust Stock</span>
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <div className="w-full max-h-[calc(var(--app-vh,100dvh)-16rem)] min-h-[320px] overflow-y-auto overflow-x-auto">
                <table className="w-full table-fixed text-left border-collapse">
                  <thead className="sticky top-0 z-20">
                    <tr className="bg-slate-50/95 backdrop-blur-md text-xs font-medium text-slate-600 shadow-[0_1px_0_0_rgba(226,232,240,0.9)]">
                      <th className="sticky top-0 z-20 bg-slate-50/95 backdrop-blur-md py-2.5 px-3 w-[18%]">Item Code</th>
                      <th className="sticky top-0 z-20 bg-slate-50/95 backdrop-blur-md py-2.5 px-3 w-[34%]">Item Name &amp; Aliases</th>
                      <th className="sticky top-0 z-20 bg-slate-50/95 backdrop-blur-md py-2.5 px-2.5 w-[15%] text-right">Available Stock</th>
                      <th className="sticky top-0 z-20 bg-slate-50/95 backdrop-blur-md py-2.5 px-2.5 w-[13%]">Last Updated</th>
                      {canManageStock && (
                        <th className="sticky top-0 z-20 bg-slate-50/95 backdrop-blur-md py-2.5 px-3 w-[12%] text-right">Action</th>
                      )}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200/80 text-xs">
                    {filteredStockRows.map((row) => (
                      <tr key={row.itemCode} className="hover:bg-slate-50/70 transition-colors">
                        <td className="py-2.5 px-3 font-mono font-semibold text-emerald-700 truncate">
                          <span className="inline-flex items-center gap-1.5 min-w-0">
                            <span className="truncate">{row.itemCode}</span>
                            {row.grade && (
                              <span
                                className={`px-1 py-0.5 rounded text-[9px] font-bold text-white shrink-0 ${
                                  row.grade === 'PR' ? 'bg-emerald-600' : 'bg-blue-600'
                                }`}
                              >
                                {row.grade}
                              </span>
                            )}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 min-w-0">
                          <div className="font-medium text-slate-900 truncate" title={row.itemName}>
                            {row.itemName}
                          </div>
                          {row.competitorCodes.length > 0 && (
                            <div className="text-[10px] font-mono text-slate-500 truncate">
                              {row.competitorCodes.map((c) => `${c.label}: ${c.code}`).join(' · ')}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 px-2.5 text-right font-mono tabular-nums">
                          {renderStockBadge(row)}
                        </td>
                        <td className="py-2.5 px-2.5 font-mono text-slate-600 tabular-nums truncate">
                          {row.lastUpdatedDate}
                        </td>
                        {canManageStock && (
                          <td className="py-2.5 px-3 text-right">
                            <button
                              type="button"
                              onClick={() => openAdjustModal(row)}
                              className="px-2 py-1 text-[11px] font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-100 inline-flex items-center gap-1 whitespace-nowrap"
                            >
                              <Pencil className="w-3 h-3" />
                              <span>Adjust</span>
                            </button>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* Sub-Tab 2: Upload History & Stock Movements Audit Trail */}
        {activeSubTab === 'history' && (
          <div className="divide-y divide-slate-200">
            {/* Excel Upload History */}
            {(canManageStock || isSalesAdmin) && (
              <div className="p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-slate-900">Excel Stock Upload History</h3>
                  <span className="text-xs font-mono text-slate-500 tabular-nums">
                    {uploadHistory.length} upload{uploadHistory.length === 1 ? '' : 's'}
                  </span>
                </div>

                {uploadHistoryLoading ? (
                  <div className="h-16 bg-slate-100 rounded animate-pulse" />
                ) : uploadHistory.length === 0 ? (
                  <p className="text-xs text-slate-500 py-4">No stock Excel uploads recorded yet.</p>
                ) : (
                  <div className="w-full overflow-x-auto lg:overflow-x-hidden border border-slate-200 rounded-xl">
                    <table className="w-full table-fixed text-left border-collapse text-xs">
                      <thead>
                        <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                          <th className="py-2 px-3 w-[16%]">Reference</th>
                          <th className="py-2 px-3 w-[20%]">File Name</th>
                          <th className="py-2 px-3 w-[15%]">Uploaded By</th>
                          <th className="py-2 px-3 w-[15%]">Date &amp; Time</th>
                          <th className="py-2 px-3 w-[24%]">Summary</th>
                          <th className="py-2 px-3 w-[10%] text-right">Details</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200">
                        {uploadHistory.map((h) => (
                          <tr key={h.id} className="hover:bg-slate-50/70">
                            <td className="py-2 px-3 font-mono font-semibold text-emerald-700 truncate">
                              <span className="inline-flex items-center gap-1.5">
                                {h.grade && (
                                  <span
                                    className={`px-1.5 py-0.5 rounded text-[9px] font-bold text-white ${
                                      h.grade === 'PR' ? 'bg-emerald-600' : 'bg-blue-600'
                                    }`}
                                  >
                                    {h.grade}
                                  </span>
                                )}
                                <span className="truncate">{h.uploadRefNumber}</span>
                              </span>
                            </td>
                            <td className="py-2 px-3 text-slate-800 truncate" title={h.fileName}>
                              <div>{h.fileName}</div>
                              {h.stockDate && (
                                <div className="text-[10px] font-mono text-slate-500">
                                  As On: {h.stockDate}
                                </div>
                              )}
                            </td>
                            <td className="py-2 px-3 text-slate-600 truncate" title={h.uploadedByEmail}>
                              {h.uploadedByName}
                            </td>
                            <td className="py-2 px-3 font-mono text-slate-600 tabular-nums truncate">
                              {formatTimestamp(h.createdAt)}
                            </td>
                            <td className="py-2 px-3 text-[11px] font-mono text-slate-700 truncate" title={h.notes}>
                              {h.grade
                                ? `~${h.updatedCount} upd · +${h.createdCount} new · 0:${h.missingZeroedCount ?? 0} · PV:${h.pendingVerificationCount ?? 0} · skip:${h.wrongGradeSkippedCount ?? 0}`
                                : `+${h.createdCount} new · ~${h.updatedCount} upd · !${h.invalidCount + h.duplicateCount} err`}
                            </td>
                            <td className="py-2 px-3 text-right">
                              <button
                                type="button"
                                onClick={() => setInspectUploadRef(h)}
                                className="px-2 py-1 text-[11px] font-medium text-blue-700 hover:underline whitespace-nowrap"
                              >
                                View Diffs
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                {hasMoreUploads && (
                  <div className="pt-2 flex justify-end">
                    <button
                      type="button"
                      disabled={loadingMoreUploads}
                      onClick={() => void fetchUploadHistoryPage('more')}
                      className="px-3.5 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50"
                    >
                      {loadingMoreUploads ? 'Loading...' : 'Load More Uploads'}
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Complete Stock Movement & Adjustment Ledger */}
            <div className="p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <h3 className="text-sm font-semibold text-slate-900">
                  Stock Movement &amp; Adjustment Audit Trail
                </h3>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={movSearch}
                    onChange={(e) => setMovSearch(e.target.value)}
                    placeholder="Filter item, order, reason..."
                    className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-emerald-600"
                  />
                  <select
                    aria-label="Filter movement type"
                    value={movTypeFilter}
                    onChange={(e) => setMovTypeFilter(e.target.value as 'all' | StockMovementType)}
                    className="px-2.5 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-600"
                  >
                    <option value="all">All Movements</option>
                    <option value="excel_upload">Excel Upload</option>
                    <option value="manual_adjustment">Manual Adjustment</option>
                    <option value="order_dispatched">Order Dispatched</option>
                  </select>
                </div>
              </div>

              {movementsLoading ? (
                <div className="h-24 bg-slate-100 rounded animate-pulse" />
              ) : filteredMovements.length === 0 ? (
                <p className="text-xs text-slate-500 py-4">No stock movements recorded yet.</p>
              ) : (
                <div className="w-full overflow-x-auto lg:overflow-x-hidden border border-slate-200 rounded-xl">
                  <table className="w-full table-fixed text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-medium text-slate-500">
                        <th className="py-2 px-2.5 w-[15%]">Time</th>
                        <th className="py-2 px-2.5 w-[13%]">Type</th>
                        <th className="py-2 px-2.5 w-[12%]">Item Code</th>
                        <th className="py-2 px-2 w-[17%] text-right">Stock (Prev→New)</th>
                        <th className="py-2 px-2.5 w-[28%]">Reason / Order Ref</th>
                        <th className="py-2 px-2.5 w-[15%]">Actor</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {filteredMovements.slice(0, 150).map((m) => {
                        const meta = MOVEMENT_LABELS[m.movementType] || MOVEMENT_LABELS.manual_adjustment;
                        return (
                          <tr key={m.id} className="hover:bg-slate-50/70">
                            <td className="py-2 px-2.5 font-mono text-[11px] text-slate-500 truncate">
                              {formatTimestamp(m.createdAt)}
                            </td>
                            <td className="py-2 px-2.5">
                              <span className={`inline-flex px-1.5 py-0.5 text-[10px] font-medium rounded border whitespace-nowrap ${meta.className}`}>
                                {meta.label}
                              </span>
                            </td>
                            <td className="py-2 px-2.5 font-mono font-semibold text-emerald-700 truncate">
                              {m.itemCode}
                            </td>
                            <td className="py-2 px-2 text-right font-mono tabular-nums text-[11px]">
                              {formatStockQty(m.previousPhysicalStock)} → {formatStockQty(m.newPhysicalStock)}
                              {m.physicalDelta !== 0 && (
                                <span className={`ml-1 font-semibold ${m.physicalDelta > 0 ? 'text-emerald-700' : 'text-red-700'}`}>
                                  ({m.physicalDelta > 0 ? '+' : ''}{formatStockQty(m.physicalDelta)})
                                </span>
                              )}
                            </td>
                            <td className="py-2 px-2.5 text-slate-700 truncate" title={m.reason}>
                              {m.reason}
                            </td>
                            <td className="py-2 px-2.5 text-slate-600 truncate" title={m.actorEmail}>
                              {m.actorName || m.actorEmail}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
              {hasMoreMovements && (
                <div className="pt-2 flex justify-end">
                  <button
                    type="button"
                    disabled={loadingMoreMovements}
                    onClick={() => void fetchMovementsPage('more')}
                    className="px-3.5 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50"
                  >
                    {loadingMoreMovements ? 'Loading...' : 'Load More Movements'}
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Excel Upload Preview & Confirm Modal */}
      {uploadModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-3 sm:p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-5xl bg-white border border-slate-200 rounded-2xl shadow-xl overflow-hidden flex flex-col max-h-[calc(var(--app-vh,100dvh)-2rem)]">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-slate-900">
                  Upload Stock Excel (.xlsx / .xls / .csv)
                </h2>
                <p className="text-xs text-slate-500">
                  Required columns: Item Code (Ultra Code), Item Name, Available Stock Quantity, Last Updated Date.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setUploadModalOpen(false);
                  setSelectedFile(null);
                  setParseResult(null);
                  setUploadError(null);
                }}
                className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-4 flex-1">
              <div className="flex flex-wrap items-center justify-between gap-3 p-4 rounded-xl border border-dashed border-emerald-300 bg-emerald-50/40">
                <div className="space-y-0.5 min-w-0">
                  <p className="text-xs font-semibold text-slate-900">
                    {selectedFile ? selectedFile.name : 'Select an Excel file to validate'}
                  </p>
                  <p className="text-[11px] text-slate-500">
                    Invalid item codes and duplicate rows are blocked before saving.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleDownloadTemplate()}
                    className="px-3 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 inline-flex items-center gap-1"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Template</span>
                  </button>
                  <label className="px-3.5 py-1.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg cursor-pointer inline-flex items-center gap-1.5">
                    <Upload className="w-3.5 h-3.5" />
                    <span>Choose File</span>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept=".xlsx,.xls,.csv"
                      onChange={(e) => void handleFileChange(e.target.files?.[0] || null)}
                      className="sr-only"
                    />
                  </label>
                </div>
              </div>

              {uploadError && (
                <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
                  {uploadError}
                </div>
              )}

              {parsing && (
                <div className="p-6 text-center text-xs text-slate-600">
                  Validating Excel rows against Item Master...
                </div>
              )}

              {parseResult && !parseResult.fatalError && (
                <div className="space-y-3">
                  <div className="grid grid-cols-2 sm:grid-cols-6 gap-2 text-xs font-mono">
                    <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200">
                      <span className="block text-[10px] font-sans text-slate-500">Total</span>
                      <span className="font-bold text-slate-900">{parseResult.summary.totalUploaded}</span>
                    </div>
                    <div className="p-2.5 rounded-lg bg-emerald-50 border border-emerald-200">
                      <span className="block text-[10px] font-sans text-emerald-700">New</span>
                      <span className="font-bold text-emerald-800">{parseResult.summary.createdCount}</span>
                    </div>
                    <div className="p-2.5 rounded-lg bg-sky-50 border border-sky-200">
                      <span className="block text-[10px] font-sans text-sky-700">Updated</span>
                      <span className="font-bold text-sky-800">{parseResult.summary.updatedCount}</span>
                    </div>
                    <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200">
                      <span className="block text-[10px] font-sans text-slate-500">Unchanged</span>
                      <span className="font-bold text-slate-700">{parseResult.summary.unchangedCount}</span>
                    </div>
                    <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200">
                      <span className="block text-[10px] font-sans text-amber-800">Duplicate</span>
                      <span className="font-bold text-amber-800">{parseResult.summary.duplicateCount}</span>
                    </div>
                    <div className="p-2.5 rounded-lg bg-red-50 border border-red-200">
                      <span className="block text-[10px] font-sans text-red-700">Failed</span>
                      <span className="font-bold text-red-800">{parseResult.summary.invalidCount}</span>
                    </div>
                  </div>

                  <div className="border border-slate-200 rounded-xl overflow-x-auto max-h-[340px] overflow-y-auto">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead className="sticky top-0 bg-slate-50 border-b border-slate-200 text-slate-500">
                        <tr>
                          <th className="py-2 px-2.5 text-right">Row</th>
                          <th className="py-2 px-2.5">Item Code</th>
                          <th className="py-2 px-2.5">Item Name</th>
                          <th className="py-2 px-2.5 text-right">Prev</th>
                          <th className="py-2 px-2.5 text-right">New</th>
                          <th className="py-2 px-2.5">Status / Validation</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200">
                        {parseResult.rows.map((r) => (
                          <tr
                            key={`${r.rowNumber}-${r.itemCode}`}
                            className={
                              r.status === 'error' || r.status === 'duplicate'
                                ? 'bg-red-50/40'
                                : r.status === 'create'
                                  ? 'bg-emerald-50/30'
                                  : ''
                            }
                          >
                            <td className="py-2 px-2.5 text-right font-mono text-slate-500">
                              {r.rowNumber}
                            </td>
                            <td className="py-2 px-2.5 font-mono font-semibold text-slate-900">
                              {r.itemCode}
                            </td>
                            <td className="py-2 px-2.5 text-slate-700 max-w-[220px] truncate">
                              {r.itemName || '—'}
                            </td>
                            <td className="py-2 px-2.5 text-right font-mono tabular-nums text-slate-600">
                              {formatStockQty(r.previousStock)}
                            </td>
                            <td className="py-2 px-2.5 text-right font-mono tabular-nums font-semibold text-slate-900">
                              {r.status === 'error' || r.status === 'duplicate'
                                ? r.rawQuantity || '—'
                                : formatStockQty(r.newStock)}
                            </td>
                            <td className="py-2 px-2.5">
                              {r.error ? (
                                <span className="text-red-700 font-medium">{r.error}</span>
                              ) : (
                                <span
                                  className={`font-medium capitalize ${
                                    r.status === 'create'
                                      ? 'text-emerald-700'
                                      : r.status === 'update'
                                        ? 'text-sky-700'
                                        : 'text-slate-500'
                                  }`}
                                >
                                  {r.status}
                                  {r.status === 'update' && r.delta !== 0
                                    ? ` (${r.delta > 0 ? '+' : ''}${formatStockQty(r.delta)})`
                                    : ''}
                                </span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>

            <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                disabled={uploading}
                onClick={() => {
                  setUploadModalOpen(false);
                  setSelectedFile(null);
                  setParseResult(null);
                  setUploadError(null);
                }}
                className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={
                  uploading ||
                  parsing ||
                  !parseResult ||
                  parseResult.summary.createdCount + parseResult.summary.updatedCount === 0
                }
                onClick={() => void handleConfirmUpload()}
                className="px-4 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg disabled:opacity-40 inline-flex items-center gap-1.5"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>
                  {uploading
                    ? 'Applying Stock Update...'
                    : `Confirm Stock Update (${
                        parseResult
                          ? parseResult.summary.createdCount + parseResult.summary.updatedCount
                          : 0
                      })`}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Manual Stock Adjustment Modal (Mandatory Reason) */}
      {adjustTarget && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
        >
          <form
            onSubmit={(e) => void handleSubmitAdjustment(e)}
            className="w-full max-w-md bg-white border border-slate-200 rounded-2xl shadow-xl overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  Manual Stock Adjustment
                </h2>
                <p className="text-xs font-mono text-emerald-700">{adjustTarget.itemCode}</p>
              </div>
              <button
                type="button"
                onClick={() => setAdjustTarget(null)}
                className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4">
              <div className="text-xs text-slate-700 font-medium">{adjustTarget.itemName}</div>

              <div className="grid grid-cols-2 gap-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded-lg p-3">
                <div>
                  <span className="block text-[10px] font-sans text-slate-500">Current Stock</span>
                  <span className="font-semibold text-slate-900">
                    {formatStockQty(adjustTarget.physicalStock)}
                  </span>
                </div>
                <div>
                  <span className="block text-[10px] font-sans text-slate-500">New Available Stock</span>
                  <span
                    className={`font-bold ${
                      adjustPreviewAvailable <= 0
                        ? 'text-red-700'
                        : adjustPreviewAvailable <= Number(adjustThresholdInput || 0)
                          ? 'text-amber-700'
                          : 'text-emerald-700'
                    }`}
                  >
                    {formatStockQty(adjustPreviewAvailable)}
                  </span>
                </div>
              </div>

              {adjustError && (
                <div className="p-2.5 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
                  {adjustError}
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label htmlFor="adj-qty" className="block text-xs font-medium text-slate-700">
                    New Physical Stock *
                  </label>
                  <input
                    id="adj-qty"
                    type="number"
                    min={0}
                    step="any"
                    required
                    value={adjustQtyInput}
                    onChange={(e) => setAdjustQtyInput(e.target.value)}
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-600"
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="adj-threshold" className="block text-xs font-medium text-slate-700">
                    Low Stock Alert At
                  </label>
                  <input
                    id="adj-threshold"
                    type="number"
                    min={0}
                    step="any"
                    value={adjustThresholdInput}
                    onChange={(e) => setAdjustThresholdInput(e.target.value)}
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-600"
                  />
                </div>
              </div>

              <div className="space-y-1">
                <label htmlFor="adj-reason" className="block text-xs font-medium text-slate-700">
                  Adjustment Reason (Mandatory) *
                </label>
                <textarea
                  id="adj-reason"
                  rows={3}
                  required
                  maxLength={500}
                  value={adjustReason}
                  onChange={(e) => setAdjustReason(e.target.value)}
                  placeholder="e.g., Physical cycle count reconciliation, damaged stock write-off, GRN receipt..."
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-600"
                />
              </div>
            </div>

            <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={adjustBusy}
                onClick={() => setAdjustTarget(null)}
                className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={adjustBusy}
                className="px-4 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg disabled:opacity-50"
              >
                {adjustBusy ? 'Saving...' : 'Save Adjustment'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Upload History Detail Diffs Modal */}
      {inspectUploadRef && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-3xl bg-white border border-slate-200 rounded-2xl shadow-xl overflow-hidden flex flex-col max-h-[calc(var(--app-vh,100dvh)-2rem)]">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  Upload Details · {inspectUploadRef.uploadRefNumber}
                </h2>
                <p className="text-xs text-slate-500">
                  {inspectUploadRef.fileName} · By {inspectUploadRef.uploadedByName} ({inspectUploadRef.uploadedByEmail})
                </p>
              </div>
              <button
                type="button"
                onClick={() => setInspectUploadRef(null)}
                className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 overflow-y-auto flex-1">
              {inspectedUploadMovements.length === 0 ? (
                <p className="text-xs text-slate-500 text-center py-6">
                  No changed item movements recorded for this upload reference.
                </p>
              ) : (
                <div className="border border-slate-200 rounded-xl overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 text-slate-500">
                        <th className="py-2 px-3">Item Code</th>
                        <th className="py-2 px-3">Item Name</th>
                        <th className="py-2 px-3 text-right">Previous Qty</th>
                        <th className="py-2 px-3 text-right">New Qty</th>
                        <th className="py-2 px-3 text-right">Change</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {inspectedUploadMovements.map((m) => (
                        <tr key={m.id}>
                          <td className="py-2 px-3 font-mono font-semibold text-emerald-700">
                            {m.itemCode}
                          </td>
                          <td className="py-2 px-3 text-slate-700">{m.itemName}</td>
                          <td className="py-2 px-3 text-right font-mono tabular-nums">
                            {formatStockQty(m.previousPhysicalStock)}
                          </td>
                          <td className="py-2 px-3 text-right font-mono font-semibold tabular-nums">
                            {formatStockQty(m.newPhysicalStock)}
                          </td>
                          <td
                            className={`py-2 px-3 text-right font-mono font-semibold tabular-nums ${
                              m.physicalDelta > 0
                                ? 'text-emerald-700'
                                : m.physicalDelta < 0
                                  ? 'text-red-700'
                                  : 'text-slate-400'
                            }`}
                          >
                            {m.physicalDelta > 0 ? '+' : ''}
                            {formatStockQty(m.physicalDelta)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
            <div className="px-5 py-3 border-t border-slate-200 bg-slate-50 flex justify-end">
              <button
                type="button"
                onClick={() => setInspectUploadRef(null)}
                className="px-4 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* PR / NB Grade Stock Update Preview & Confirm Modal (Sales Admin only) */}
      {gradeUploadGrade && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-3 sm:p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-6xl bg-white border border-slate-200 rounded-2xl shadow-xl overflow-hidden flex flex-col max-h-[calc(var(--app-vh,100dvh)-2rem)]">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <span
                  className={`px-2.5 py-1 rounded-lg text-xs font-bold text-white shrink-0 ${
                    gradeUploadGrade === 'PR' ? 'bg-emerald-600' : 'bg-blue-600'
                  }`}
                >
                  {gradeUploadGrade}
                </span>
                <div className="min-w-0">
                  <h2 className="text-base font-semibold text-slate-900">
                    Update {gradeUploadGrade} Stock (.xlsx / .xls / .csv)
                  </h2>
                  <p className="text-xs text-slate-500">
                    Row 3: <span className="font-mono">As On : DD-MM-YYYY</span> · Row 4: <span className="font-mono">All Items | MC : Warehouse</span> · Row 5: <span className="font-mono">Item Details | Qty. | Unit | Qty. | Unit</span> · Data starts Row 6 (also supports Row 6 Excel header). Updates <strong>only {gradeUploadGrade}</strong> stock.
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={gradeUploading}
                onClick={closeGradeUploadModal}
                className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-4 flex-1">
              <div
                className={`flex flex-wrap items-center justify-between gap-3 p-4 rounded-xl border border-dashed ${
                  gradeUploadGrade === 'PR'
                    ? 'border-emerald-300 bg-emerald-50/40'
                    : 'border-blue-300 bg-blue-50/40'
                }`}
              >
                <div className="space-y-0.5 min-w-0">
                  <p className="text-xs font-semibold text-slate-900 truncate">
                    {gradeUploadFile ? gradeUploadFile.name : `Choose ${gradeUploadGrade} Stock Excel or CSV file to preview`}
                  </p>
                  <p className="text-[11px] text-slate-500">
                    Exact match against Item Master <strong>Item Name</strong> or <strong>Stock Item Name</strong> (ignores capitalization and extra spaces only). Opposite-grade items are skipped.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => handleDownloadGradeCsvTemplate(gradeUploadGrade)}
                    className="px-3 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 inline-flex items-center gap-1"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>{gradeUploadGrade} CSV Template</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDownloadGradeTemplate(gradeUploadGrade)}
                    className="px-3 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 inline-flex items-center gap-1"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>{gradeUploadGrade} Excel Template</span>
                  </button>
                  <label
                    className={`px-3.5 py-1.5 text-xs font-semibold text-white rounded-lg cursor-pointer inline-flex items-center gap-1.5 ${
                      gradeUploadGrade === 'PR'
                        ? 'bg-emerald-600 hover:bg-emerald-700'
                        : 'bg-blue-600 hover:bg-blue-700'
                    }`}
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>Choose File</span>
                    <input
                      ref={gradeFileInputRef}
                      type="file"
                      accept=".xlsx,.xls,.csv"
                      onChange={(e) => void handleGradeFileChange(e.target.files?.[0] || null)}
                      className="sr-only"
                    />
                  </label>
                </div>
              </div>

              {gradeUploadError && (
                <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
                  {gradeUploadError}
                </div>
              )}

              {gradeParsing && (
                <div className="p-8 text-center text-xs text-slate-600">
                  Parsing {gradeUploadGrade} stock report and matching Item Names against Item Master...
                </div>
              )}

              {gradeParseResult && !gradeParseResult.fatalError && (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-slate-100 border border-slate-200 text-xs">
                      <span className="text-slate-500">Stock Date (Row 3):</span>
                      <span className="font-mono font-semibold text-slate-900">
                        {gradeParseResult.stockDate}
                      </span>
                      {gradeParseResult.stockDateRaw && (
                        <span className="text-[10px] text-slate-500 font-mono">
                          ({gradeParseResult.stockDateRaw})
                        </span>
                      )}
                    </div>
                    <select
                      aria-label="Filter preview status"
                      value={gradePreviewFilter}
                      onChange={(e) => setGradePreviewFilter(e.target.value as 'all' | GradeStockRowStatus)}
                      className="px-3 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-600"
                    >
                      <option value="all">All Matched Rows ({gradeParseResult.rows.length})</option>
                      <option value="update">To Update ({gradeParseResult.summary.updateCount})</option>
                      <option value="new">New ({gradeParseResult.summary.newCount})</option>
                      <option value="missing_zero">Missing → 0 ({gradeParseResult.summary.missingZeroCount})</option>
                      <option value="wrong_grade_skip">Wrong Grade Skipped ({gradeParseResult.summary.wrongGradeSkippedCount})</option>
                      <option value="duplicate">Duplicate ({gradeParseResult.summary.duplicateCount})</option>
                      <option value="negative">Negative ({gradeParseResult.summary.negativeCount})</option>
                      <option value="error">Error ({gradeParseResult.summary.errorCount})</option>
                    </select>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2 text-xs font-mono">
                    <div className="p-2.5 rounded-lg bg-sky-50 border border-sky-200">
                      <span className="block text-[10px] font-sans text-sky-700">To Update</span>
                      <span className="font-bold text-sky-900">{gradeParseResult.summary.updateCount}</span>
                    </div>
                    <div className="p-2.5 rounded-lg bg-emerald-50 border border-emerald-200">
                      <span className="block text-[10px] font-sans text-emerald-700">New Items</span>
                      <span className="font-bold text-emerald-900">{gradeParseResult.summary.newCount}</span>
                    </div>
                    <div className="p-2.5 rounded-lg bg-slate-100 border border-slate-300">
                      <span className="block text-[10px] font-sans text-slate-600">Missing → 0</span>
                      <span className="font-bold text-slate-900">{gradeParseResult.summary.missingZeroCount}</span>
                    </div>
                    <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200">
                      <span className="block text-[10px] font-sans text-slate-600">Omitted (Non-Master)</span>
                      <span className="font-bold text-slate-700">{gradeParseResult.summary.omittedNotInMasterCount}</span>
                    </div>
                    <div className="p-2.5 rounded-lg bg-purple-50 border border-purple-200">
                      <span className="block text-[10px] font-sans text-purple-800">Wrong Grade</span>
                      <span className="font-bold text-purple-900">{gradeParseResult.summary.wrongGradeSkippedCount}</span>
                    </div>
                    <div className="p-2.5 rounded-lg bg-orange-50 border border-orange-200">
                      <span className="block text-[10px] font-sans text-orange-800">Duplicate</span>
                      <span className="font-bold text-orange-900">{gradeParseResult.summary.duplicateCount}</span>
                    </div>
                    <div className="p-2.5 rounded-lg bg-red-50 border border-red-200">
                      <span className="block text-[10px] font-sans text-red-700">Neg. / Error</span>
                      <span className="font-bold text-red-900">
                        {gradeParseResult.summary.negativeCount + gradeParseResult.summary.errorCount}
                      </span>
                    </div>
                  </div>

                  <div className="border border-slate-200 rounded-xl overflow-x-auto max-h-[360px] overflow-y-auto">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead className="sticky top-0 bg-slate-50 border-b border-slate-200 text-slate-500">
                        <tr>
                          <th className="py-2 px-2.5 text-right">Row</th>
                          <th className="py-2 px-2.5">Item Name</th>
                          <th className="py-2 px-2.5">Ultra Code</th>
                          <th className="py-2 px-2.5 text-right">Prev</th>
                          <th className="py-2 px-2.5 text-right">New</th>
                          <th className="py-2 px-2.5">Unit / Wt</th>
                          <th className="py-2 px-2.5">Status</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200">
                        {gradePreviewRows.map((r, idx) => {
                          const rowBg =
                            r.status === 'negative' || r.status === 'error'
                              ? 'bg-red-50/40'
                              : r.status === 'duplicate'
                                ? 'bg-orange-50/40'
                                : r.status === 'wrong_grade_skip'
                                  ? 'bg-purple-50/40'
                                  : r.status === 'pending_verification'
                                    ? 'bg-amber-50/40'
                                    : r.status === 'missing_zero'
                                      ? 'bg-slate-50'
                                      : r.status === 'new'
                                        ? 'bg-emerald-50/30'
                                        : '';
                          const badgeMap: Record<GradeStockRowStatus, { label: string; cls: string }> = {
                            update: { label: 'Update', cls: 'text-sky-800 bg-sky-50 border-sky-200' },
                            new: { label: 'New', cls: 'text-emerald-800 bg-emerald-50 border-emerald-200' },
                            missing_zero: { label: 'Missing → 0', cls: 'text-slate-700 bg-slate-100 border-slate-300' },
                            pending_verification: { label: 'Pending Verification', cls: 'text-amber-800 bg-amber-50 border-amber-200' },
                            wrong_grade_skip: { label: 'Wrong Grade (Skipped)', cls: 'text-purple-800 bg-purple-50 border-purple-200' },
                            duplicate: { label: 'Duplicate (Skipped)', cls: 'text-orange-800 bg-orange-50 border-orange-200' },
                            negative: { label: 'Negative (Skipped)', cls: 'text-red-800 bg-red-50 border-red-200' },
                            error: { label: 'Error (Skipped)', cls: 'text-red-800 bg-red-50 border-red-200' },
                          };
                          const badge = badgeMap[r.status];
                          return (
                            <tr key={`${r.rowNumber}-${r.stockKey}-${idx}`} className={rowBg}>
                              <td className="py-2 px-2.5 text-right font-mono text-slate-500">
                                {r.rowNumber > 0 ? r.rowNumber : '—'}
                              </td>
                              <td className="py-2 px-2.5 font-medium text-slate-900 max-w-[240px] truncate" title={r.itemName}>
                                {r.itemName}
                              </td>
                              <td className="py-2 px-2.5 font-mono text-emerald-700 whitespace-nowrap">
                                {r.linkedItemCode || <span className="text-slate-400 font-sans">—</span>}
                              </td>
                              <td className="py-2 px-2.5 text-right font-mono tabular-nums text-slate-600">
                                {formatStockQty(r.previousQty)}
                              </td>
                              <td className="py-2 px-2.5 text-right font-mono tabular-nums font-semibold text-slate-900">
                                {r.status === 'duplicate' || r.status === 'error'
                                  ? r.rawQty || '—'
                                  : r.status === 'wrong_grade_skip'
                                    ? '—'
                                    : formatStockQty(r.newQty)}
                              </td>
                              <td className="py-2 px-2.5 text-slate-600 whitespace-nowrap font-mono text-[11px]">
                                {r.unit || '—'}
                                {r.weightKg > 0 ? ` · ${formatStockQty(r.weightKg)} kg` : ''}
                              </td>
                              <td className="py-2 px-2.5 space-y-0.5">
                                <span className={`inline-flex px-1.5 py-0.5 text-[10px] font-semibold rounded border whitespace-nowrap ${badge.cls}`}>
                                  {badge.label}
                                </span>
                                {r.error && (
                                  <div className="text-[10px] text-slate-600 leading-tight max-w-[200px]">
                                    {r.error}
                                  </div>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>

            <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2">
              <p className="text-[11px] text-slate-500">
                Nothing is saved until you click Confirm.
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={gradeUploading}
                  onClick={closeGradeUploadModal}
                  className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={
                    gradeUploading ||
                    gradeParsing ||
                    !gradeParseResult ||
                    Boolean(gradeParseResult.fatalError) ||
                    gradeActionableCount === 0
                  }
                  onClick={() => void handleConfirmGradeUpload()}
                  className={`px-4 py-2 text-xs font-semibold text-white rounded-lg disabled:opacity-40 inline-flex items-center gap-1.5 ${
                    gradeUploadGrade === 'PR'
                      ? 'bg-emerald-600 hover:bg-emerald-700'
                      : 'bg-blue-600 hover:bg-blue-700'
                  }`}
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>
                    {gradeUploading
                      ? `Saving ${gradeUploadGrade} Stock...`
                      : `Confirm ${gradeUploadGrade} Stock Update (${gradeActionableCount})`}
                  </span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
