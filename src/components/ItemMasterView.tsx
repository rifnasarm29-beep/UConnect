import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  collection,
  doc,
  documentId,
  getCountFromServer,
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
  ArrowRightLeft,
  CheckCircle2,
  Download,
  Eye,
  FileSpreadsheet,
  History,
  Loader2,
  Lock,
  Pencil,
  Plus,
  Search,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import { useLazyMasterList } from '../hooks/useLazyMasterList';
import { useViewport } from '../hooks/useViewport';
import { buildAuditPayload, createUniqueAuditLogId } from '../lib/audit';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import {
  buildItemTemplateExcelBuffer,
  generateItemImportRefNumber,
  parseItemImportFile,
  type ParsedItemImportRow,
} from '../lib/itemImport';
import { canAccessItemMasterModule } from '../lib/permissions';
import {
  classifyItemSeries,
  diffItemFields,
  formatTimestamp,
  sanitizeCode,
  sanitizeCompanyCode,
  validateAndSanitizeItemMaster,
  validateUniqueCompanyCodes,
  type ItemSeriesClassification,
} from '../lib/validation';
import {
  ORDER_CATEGORIES,
  SUPER_ADMIN_EMAIL,
  type ItemCodeConversionRecord,
  type ItemImportHistoryRecord,
  type ItemMasterRecord,
  type ItemSeries,
  type OrderCategory,
  type UserAccount,
  type WeightUnit,
} from '../types';
import { ItemCodeConversionView } from './ItemCodeConversionView';

interface ItemMasterViewProps {
  userProfile: UserAccount;
  isSuperAdmin: boolean;
}

const STARTER_ALUMINIUM_ITEMS: {
  itemCode: string;
  itemName: string;
  description: string;
  unitWeight: number;
  weightUnit: WeightUnit;
  unitOfMeasurement: string;
  category: OrderCategory;
}[] = [
  {
    itemCode: '10PC-SLD-101',
    itemName: '10PC Sliding Bottom Track',
    description: '10PC Sliding Window Bottom Track Profile (6.0m)',
    unitWeight: 4.85,
    weightUnit: 'kg/bar',
    unitOfMeasurement: 'kg/bar',
    category: 'Architectural Profiles',
  },
  {
    itemCode: '10PC-CSM-204',
    itemName: '10PC Casement Outer Frame',
    description: '10PC Casement Heavy Outer Frame Section (6.0m)',
    unitWeight: 5.4,
    weightUnit: 'kg/bar',
    unitOfMeasurement: 'kg/bar',
    category: 'Architectural Profiles',
  },
  {
    itemCode: '10PC-MUL-308',
    itemName: '10PC Partition Mullion Box',
    description: '10PC Partition Mullion Box Section 100x45mm',
    unitWeight: 6.2,
    weightUnit: 'kg/bar',
    unitOfMeasurement: 'kg/bar',
    category: 'Aluminium Extrusions',
  },
  {
    itemCode: 'UA-IND-4040',
    itemName: 'Industrial T-Slot 40x40',
    description: 'Industrial T-Slot Extrusion 40x40mm Anodized',
    unitWeight: 1.92,
    weightUnit: 'kg/m',
    unitOfMeasurement: 'kg/m',
    category: 'Industrial Sections',
  },
  {
    itemCode: 'UA-SHT-2MM',
    itemName: '6061-T6 Sheet 2mm',
    description: '6061-T6 Aluminium Mill Finish Sheet 2mm (1220x2440)',
    unitWeight: 16.1,
    weightUnit: 'kg/unit',
    unitOfMeasurement: 'kg/unit',
    category: 'Sheets & Plates',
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

export const ItemMasterView: React.FC<ItemMasterViewProps> = ({
  userProfile,
  isSuperAdmin,
}) => {
  const viewport = useViewport();
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [seriesFilter, setSeriesFilter] = useState<'all' | 'PR' | 'NB' | 'unclassified'>('all');
  const [modalOpen, setModalOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<ItemMasterRecord | null>(null);
  const [saving, setSaving] = useState(false);
  const [seeding, setSeeding] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionBanner, setActionBanner] = useState<string | null>(null);

  const [itemCode, setItemCode] = useState('');
  const [itemName, setItemName] = useState('');
  const [description, setDescription] = useState('');
  const [unitWeight, setUnitWeight] = useState<number>(1);
  const [weightUnit, setWeightUnit] = useState<WeightUnit>('kg/bar');
  const [category, setCategory] = useState<OrderCategory>('Aluminium Extrusions');
  const [itemSeries, setItemSeries] = useState<ItemSeries>('');
  const [productType, setProductType] = useState('');
  const [colour, setColour] = useState('');
  const [lengthSize, setLengthSize] = useState('');
  const [unitOfMeasurement, setUnitOfMeasurement] = useState('');
  const [alumexCode, setAlumexCode] = useState('');
  const [swisstekCode, setSwisstekCode] = useState('');
  const [stockItemName, setStockItemName] = useState('');
  const [isActive, setIsActive] = useState(true);

  // Excel Import Modal State
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [importFileName, setImportFileName] = useState('');
  const [importRows, setImportRows] = useState<ParsedItemImportRow[]>([]);
  const [importFatalError, setImportFatalError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Import History State
  const [importHistory, setImportHistory] = useState<ItemImportHistoryRecord[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [selectedHistory, setSelectedHistory] = useState<ItemImportHistoryRecord | null>(null);

  // PR/NB Existing Record Backfill Modal State (loaded on demand only when opened)
  const [backfillModalOpen, setBackfillModalOpen] = useState(false);
  const [backfilling, setBackfilling] = useState(false);
  const [backfillLoading, setBackfillLoading] = useState(false);
  const [backfillItemsSnapshot, setBackfillItemsSnapshot] = useState<ItemMasterRecord[]>([]);
  const [backfillError, setBackfillError] = useState<string | null>(null);

  // Server-side unclassified count KPI (no full collection download)
  const [unclassifiedServerCount, setUnclassifiedServerCount] = useState<number>(0);

  // Item Code Conversions Modal (lazily subscribed only when opened)
  const [conversionsModalOpen, setConversionsModalOpen] = useState(false);
  const [modalConversions, setModalConversions] = useState<ItemCodeConversionRecord[]>([]);
  const [modalConversionsLoading, setModalConversionsLoading] = useState(false);
  const [modalItemsCatalog, setModalItemsCatalog] = useState<ItemMasterRecord[]>([]);

  // Three-Tier Access Check: Super User, Master User (unless revoked), or Authorized User
  const canManage = canAccessItemMasterModule(userProfile, isSuperAdmin);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(searchQuery.trim()), 260);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  useEffect(() => {
    if (!conversionsModalOpen) return;
    let cancelled = false;
    setModalConversionsLoading(true);
    void Promise.all([
      getDocs(
        query(
          collection(db, 'itemCodeConversions'),
          where('otherItemCode', '>=', ''),
          orderBy('otherItemCode', 'asc'),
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
    ])
      .then(([convSnap, itemsSnap]) => {
        if (cancelled) return;
        setModalConversions(
          convSnap.docs.map((d) => ({
            id: d.id,
            ...(d.data() as Omit<ItemCodeConversionRecord, 'id'>),
          }))
        );
        setModalItemsCatalog(
          itemsSnap.docs.map((d) => ({
            id: d.id,
            ...(d.data() as Omit<ItemMasterRecord, 'id'>),
          }))
        );
        setModalConversionsLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setModalConversionsLoading(false);
        try {
          handleFirestoreError(err, OperationType.LIST, 'itemCodeConversions');
        } catch (wrapped) {
          setActionError(wrapped instanceof Error ? wrapped.message : 'Unable to load item conversions.');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [conversionsModalOpen]);

  const mapItemDoc = useCallback(
    (id: string, data: Record<string, unknown>): ItemMasterRecord => ({
      id,
      ...(data as Omit<ItemMasterRecord, 'id'>),
    }),
    []
  );

  const serverFilters = useMemo<QueryConstraint[]>(() => {
    const list: QueryConstraint[] = [];
    if (categoryFilter !== 'all') {
      list.push(where('category', '==', categoryFilter));
    }
    if (seriesFilter === 'PR' || seriesFilter === 'NB') {
      list.push(where('itemSeries', '==', seriesFilter));
    }
    return list;
  }, [categoryFilter, seriesFilter]);

  const hasClientFilter = Boolean(debouncedSearch) || seriesFilter === 'unclassified';

  const clientPredicate = useCallback(
    (item: ItemMasterRecord) => {
      if (seriesFilter === 'unclassified' && (item.itemSeries === 'PR' || item.itemSeries === 'NB')) {
        return false;
      }
      if (!debouncedSearch) return true;
      const q = debouncedSearch.toLowerCase();
      return (
        item.itemCode.toLowerCase().includes(q) ||
        (item.itemName || '').toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.category.toLowerCase().includes(q) ||
        (item.productType || '').toLowerCase().includes(q) ||
        (item.colour || '').toLowerCase().includes(q) ||
        (item.alumexCode || '').toLowerCase().includes(q) ||
        (item.swisstekCode || '').toLowerCase().includes(q) ||
        (item.stockItemName || '').toLowerCase().includes(q)
      );
    },
    [debouncedSearch, seriesFilter]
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
  } = useLazyMasterList<ItemMasterRecord>({
    collectionName: 'itemMaster',
    codeField: 'itemCode',
    serverFilters,
    clientPredicate,
    mapDoc: mapItemDoc,
    hasClientFilter,
    initialBatchSize: viewport.initialBatchSize,
    pageBatchSize: viewport.pageBatchSize,
    enabled: true,
    filterKey: `${categoryFilter}|${seriesFilter}|${debouncedSearch.toLowerCase()}`,
    activeCountField: 'isActive',
  });

  const refreshUnclassifiedCount = useCallback(async () => {
    try {
      const col = collection(db, 'itemMaster');
      const [allSnap, prSnap, nbSnap] = await Promise.all([
        getCountFromServer(query(col, where('itemCode', '>=', ''))),
        getCountFromServer(query(col, where('itemCode', '>=', ''), where('itemSeries', '==', 'PR'))).catch(() => null),
        getCountFromServer(query(col, where('itemCode', '>=', ''), where('itemSeries', '==', 'NB'))).catch(() => null),
      ]);
      if (prSnap && nbSnap) {
        setUnclassifiedServerCount(
          Math.max(0, allSnap.data().count - prSnap.data().count - nbSnap.data().count)
        );
      }
    } catch {
      // Non-fatal
    }
  }, []);

  useEffect(() => {
    void refreshUnclassifiedCount();
  }, [refreshUnclassifiedCount]);

  const loadImportHistory = useCallback(async () => {
    if (!canManage) {
      setImportHistory([]);
      setHistoryLoading(false);
      return;
    }

    setHistoryLoading(true);
    try {
      const scopeConstraints: QueryConstraint[] = isSuperAdmin
        ? []
        : [where('importedByUid', '==', userProfile.uid)];
      const snap = await getDocs(
        query(
          collection(db, 'itemImportHistory'),
          ...scopeConstraints,
          orderBy('createdAt', 'desc'),
          orderBy(documentId(), 'desc'),
          limit(25)
        )
      );
      setImportHistory(
        snap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<ItemImportHistoryRecord, 'id'>),
        }))
      );
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.LIST, 'itemImportHistory');
      } catch {
        setImportHistory([]);
      }
    } finally {
      setHistoryLoading(false);
    }
  }, [canManage, isSuperAdmin, userProfile.uid]);

  useEffect(() => {
    void loadImportHistory();
  }, [loadImportHistory]);

  const unclassifiedItemsCount = unclassifiedServerCount;
  const loadedCategoriesCount = useMemo(
    () => new Set(filtered.map((i) => i.category)).size,
    [filtered]
  );

  const importSummary = useMemo(() => {
    const total = importRows.length;
    const newCount = importRows.filter((r) => r.importAction === 'insert').length;
    const updateCount = importRows.filter((r) => r.importAction === 'update').length;
    const unchangedCount = importRows.filter((r) => r.importAction === 'unchanged').length;
    const existingCount = importRows.filter((r) => r.existingStatus === 'existing').length;
    const duplicateCount = importRows.filter((r) => r.status === 'duplicate_in_file').length;
    const errorCount = importRows.filter((r) => r.status === 'error').length;
    const unclassifiedCount = importRows.filter(
      (r) =>
        r.importAction !== 'skip' &&
        (r.classificationStatus === 'unclassified' || r.classificationStatus === 'conflict')
    ).length;
    return {
      total,
      newCount,
      updateCount,
      unchangedCount,
      existingCount,
      duplicateCount,
      errorCount,
      unclassifiedCount,
    };
  }, [importRows]);

  const itemClassification = useMemo(
    () => classifyItemSeries(itemName, itemCode),
    [itemName, itemCode]
  );

  const backfillPlan = useMemo(() => {
    const changes: {
      item: ItemMasterRecord;
      previousSeries: ItemSeries;
      nextSeries: 'PR' | 'NB';
      classification: ItemSeriesClassification;
    }[] = [];
    const conflicts: {
      item: ItemMasterRecord;
      classification: ItemSeriesClassification;
    }[] = [];
    let alreadyCorrect = 0;
    let remainUnclassified = 0;
    let toPR = 0;
    let toNB = 0;

    for (const item of backfillItemsSnapshot) {
      const currentSeries: ItemSeries =
        item.itemSeries === 'PR' || item.itemSeries === 'NB' ? item.itemSeries : '';
      const cls = classifyItemSeries(item.itemName || '', item.itemCode);

      if (cls.status === 'conflict') {
        conflicts.push({ item, classification: cls });
        continue;
      }

      if (cls.status === 'PR' || cls.status === 'NB') {
        if (currentSeries === cls.series) {
          alreadyCorrect += 1;
        } else {
          if (cls.series === 'PR') toPR += 1;
          if (cls.series === 'NB') toNB += 1;
          changes.push({
            item,
            previousSeries: currentSeries,
            nextSeries: cls.status,
            classification: cls,
          });
        }
      } else {
        // Neither Name nor Code suffix indicates PR/NB
        if (currentSeries === 'PR' || currentSeries === 'NB') {
          alreadyCorrect += 1;
        } else {
          remainUnclassified += 1;
        }
      }
    }

    return {
      total: backfillItemsSnapshot.length,
      toPR,
      toNB,
      alreadyCorrect,
      remainUnclassified,
      changes,
      conflicts,
    };
  }, [backfillItemsSnapshot]);

  const openBackfillModal = async () => {
    setBackfillError(null);
    setBackfillModalOpen(true);
    setBackfillLoading(true);
    try {
      const snap = await getDocs(
        query(collection(db, 'itemMaster'), where('itemCode', '>=', ''), orderBy('itemCode', 'asc'))
      );
      setBackfillItemsSnapshot(
        snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<ItemMasterRecord, 'id'>) }))
      );
    } catch (err) {
      setBackfillError(err instanceof Error ? err.message : 'Unable to load items for backfill.');
    } finally {
      setBackfillLoading(false);
    }
  };

  const openAddModal = () => {
    if (!canManage) return;
    setEditingItem(null);
    setItemCode('');
    setItemName('');
    setDescription('');
    setUnitWeight(1);
    setWeightUnit('kg/bar');
    setCategory('Aluminium Extrusions');
    setItemSeries('');
    setProductType('');
    setColour('');
    setLengthSize('');
    setUnitOfMeasurement('kg/bar');
    setAlumexCode('');
    setSwisstekCode('');
    setStockItemName('');
    setIsActive(true);
    setFormError(null);
    setModalOpen(true);
  };

  const openEditModal = (item: ItemMasterRecord) => {
    if (!canManage) return;
    setEditingItem(item);
    setItemCode(item.itemCode);
    setItemName(item.itemName || '');
    setDescription(item.description);
    setUnitWeight(item.unitWeight);
    setWeightUnit(item.weightUnit);
    setCategory(item.category);
    setItemSeries(item.itemSeries === 'PR' || item.itemSeries === 'NB' ? item.itemSeries : '');
    setProductType(item.productType || '');
    setColour(item.colour || '');
    setLengthSize(item.lengthSize || '');
    setUnitOfMeasurement(item.unitOfMeasurement || item.weightUnit);
    setAlumexCode(item.alumexCode || '');
    setSwisstekCode(item.swisstekCode || '');
    setStockItemName(item.stockItemName || '');
    setIsActive(item.isActive);
    setFormError(null);
    setModalOpen(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManage) {
      setFormError('Your Item Master edit access has been disabled by the Super User.');
      return;
    }

    const { error, sanitized } = validateAndSanitizeItemMaster({
      itemCode,
      itemName,
      description,
      unitWeight,
      weightUnit,
      category,
      itemSeries,
      productType,
      colour,
      lengthSize,
      unitOfMeasurement: unitOfMeasurement || weightUnit,
      alumexCode,
      swisstekCode,
      stockItemName,
      isActive,
    });
    if (error) {
      setFormError(error);
      return;
    }

    const uniqueCodeError = validateUniqueCompanyCodes(
      {
        itemCode: sanitized.itemCode,
        alumexCode: sanitized.alumexCode,
        swisstekCode: sanitized.swisstekCode,
      },
      filtered
    );
    if (uniqueCodeError) {
      setFormError(uniqueCodeError);
      return;
    }

    if (!editingItem) {
      const existingSnap = await getDoc(doc(db, 'itemMaster', sanitized.itemCode));
      if (existingSnap.exists()) {
        setFormError(`Duplicate item code "${sanitized.itemCode}" already exists in Item Master.`);
        return;
      }
    }

    setSaving(true);
    setFormError(null);
    try {
      if (editingItem) {
        const diffs = diffItemFields(editingItem, sanitized);
        const batch = writeBatch(db);
        batch.update(doc(db, 'itemMaster', editingItem.id), {
          itemName: sanitized.itemName,
          description: sanitized.description,
          unitWeight: sanitized.unitWeight,
          weightUnit: sanitized.weightUnit,
          category: sanitized.category,
          itemSeries: sanitized.itemSeries,
          productType: sanitized.productType,
          colour: sanitized.colour,
          lengthSize: sanitized.lengthSize,
          unitOfMeasurement: sanitized.unitOfMeasurement,
          alumexCode: sanitized.alumexCode,
          swisstekCode: sanitized.swisstekCode,
          stockItemName: sanitized.stockItemName,
          isActive: sanitized.isActive,
          updatedAt: serverTimestamp(),
        });
        if (diffs.length > 0) {
          for (const d of diffs) {
            batch.set(
              doc(collection(db, 'auditLogs'), createUniqueAuditLogId()),
              buildAuditPayload({
                actorUid: userProfile.uid,
                actorEmail: userProfile.email,
                actorName: userProfile.displayName,
                action: 'ITEM_UPDATED',
                targetType: 'item',
                targetId: editingItem.id,
                fieldModified: d.field,
                previousValue: d.previousValue,
                updatedValue: d.updatedValue,
                summary: `Updated ${d.field} on ${sanitized.itemCode}: "${d.previousValue}" → "${d.updatedValue}"`,
              })
            );
          }
        } else {
          batch.set(
            doc(collection(db, 'auditLogs'), createUniqueAuditLogId()),
            buildAuditPayload({
              actorUid: userProfile.uid,
              actorEmail: userProfile.email,
              actorName: userProfile.displayName,
              action: 'ITEM_UPDATED',
              targetType: 'item',
              targetId: editingItem.id,
              summary: `Reviewed Item Master ${sanitized.itemCode} (${sanitized.unitWeight} ${sanitized.weightUnit})`,
            })
          );
        }
        await batch.commit();
        upsertLocal({
          ...editingItem,
          itemName: sanitized.itemName,
          description: sanitized.description,
          unitWeight: sanitized.unitWeight,
          weightUnit: sanitized.weightUnit,
          category: sanitized.category,
          itemSeries: sanitized.itemSeries,
          productType: sanitized.productType,
          colour: sanitized.colour,
          lengthSize: sanitized.lengthSize,
          unitOfMeasurement: sanitized.unitOfMeasurement,
          alumexCode: sanitized.alumexCode,
          swisstekCode: sanitized.swisstekCode,
          stockItemName: sanitized.stockItemName,
          isActive: sanitized.isActive,
        });
        void refreshCounts();
        void refreshUnclassifiedCount();
        setActionBanner(`Updated item ${sanitized.itemCode}.`);
      } else {
        const batch = writeBatch(db);
        batch.set(doc(db, 'itemMaster', sanitized.itemCode), {
          itemCode: sanitized.itemCode,
          itemName: sanitized.itemName,
          description: sanitized.description,
          unitWeight: sanitized.unitWeight,
          weightUnit: sanitized.weightUnit,
          category: sanitized.category,
          itemSeries: sanitized.itemSeries,
          productType: sanitized.productType,
          colour: sanitized.colour,
          lengthSize: sanitized.lengthSize,
          unitOfMeasurement: sanitized.unitOfMeasurement,
          alumexCode: sanitized.alumexCode,
          swisstekCode: sanitized.swisstekCode,
          stockItemName: sanitized.stockItemName,
          isActive: sanitized.isActive,
          createdBy: userProfile.uid,
          createdByEmail: userProfile.email,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        batch.set(
          doc(collection(db, 'auditLogs'), createUniqueAuditLogId()),
          buildAuditPayload({
            actorUid: userProfile.uid,
            actorEmail: userProfile.email,
            actorName: userProfile.displayName,
            action: 'ITEM_CREATED',
            targetType: 'item',
            targetId: sanitized.itemCode,
            summary: `Added Item Master ${sanitized.itemCode} — ${sanitized.description}`,
          })
        );
        await batch.commit();
        upsertLocal({
          id: sanitized.itemCode,
          itemCode: sanitized.itemCode,
          itemName: sanitized.itemName,
          description: sanitized.description,
          unitWeight: sanitized.unitWeight,
          weightUnit: sanitized.weightUnit,
          category: sanitized.category,
          itemSeries: sanitized.itemSeries,
          productType: sanitized.productType,
          colour: sanitized.colour,
          lengthSize: sanitized.lengthSize,
          unitOfMeasurement: sanitized.unitOfMeasurement,
          alumexCode: sanitized.alumexCode,
          swisstekCode: sanitized.swisstekCode,
          stockItemName: sanitized.stockItemName,
          isActive: sanitized.isActive,
          createdBy: userProfile.uid,
          createdByEmail: userProfile.email,
          createdAt: null as unknown as ItemMasterRecord['createdAt'],
          updatedAt: null as unknown as ItemMasterRecord['updatedAt'],
        });
        void refreshCounts();
        void refreshUnclassifiedCount();
        setActionBanner(`Created item ${sanitized.itemCode}.`);
      }
      setModalOpen(false);
    } catch (err) {
      try {
        handleFirestoreError(
          err,
          editingItem ? OperationType.UPDATE : OperationType.CREATE,
          `itemMaster/${sanitized.itemCode}`
        );
      } catch (wrapped) {
        setFormError(
          wrapped instanceof Error
            ? wrapped.message
            : 'Unable to save item. Ensure the item code is unique and you have Item Master permission.'
        );
      }
    } finally {
      setSaving(false);
    }
  };

  const handleDownloadTemplate = async () => {
    try {
      const buf = await buildItemTemplateExcelBuffer();
      triggerDownload(buf, 'UltraAluminium_ItemMaster_Template.xlsx');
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
    // Load existing catalog only when an Excel import file is actually selected
    const snap = await getDocs(
      query(collection(db, 'itemMaster'), where('itemCode', '>=', ''), orderBy('itemCode', 'asc'))
    );
    const existingMap = new Map<string, ItemMasterRecord>();
    for (const d of snap.docs) {
      const rec = { id: d.id, ...(d.data() as Omit<ItemMasterRecord, 'id'>) };
      existingMap.set(rec.itemCode.toUpperCase(), rec);
    }
    const result = await parseItemImportFile(buf, file.name, existingMap);
    setImportFatalError(result.fatalError);
    setImportRows(result.rows);
    e.target.value = '';
  };

  const handleConfirmImport = async () => {
    if (!canManage) {
      setImportFatalError('You do not have permission to import Item Master records.');
      return;
    }

    const candidateRows = importRows.filter(
      (r) => r.importAction === 'insert' || r.importAction === 'update'
    );
    if (candidateRows.length === 0) return;

    setImporting(true);
    setImportFatalError(null);
    const refNumber = generateItemImportRefNumber();

    try {
      const rowsToCreate: ParsedItemImportRow[] = [];
      const rowsToUpdate: {
        row: ParsedItemImportRow;
        prev: ItemMasterRecord;
        diffs: ReturnType<typeof diffItemFields>;
      }[] = [];
      let liveUnchanged = 0;

      // Batch-fetch live Item Master records using Firestore `in` queries (30 IDs max per query)
      const candidateCodes = Array.from(new Set(candidateRows.map((r) => r.itemCode)));
      const liveExistingMap = new Map<string, ItemMasterRecord>();
      const IN_CHUNK_SIZE = 30;
      for (let i = 0; i < candidateCodes.length; i += IN_CHUNK_SIZE) {
        const codeChunk = candidateCodes.slice(i, i + IN_CHUNK_SIZE);
        const snap = await getDocs(
          query(collection(db, 'itemMaster'), where(documentId(), 'in', codeChunk))
        );
        for (const d of snap.docs) {
          liveExistingMap.set(d.id, {
            id: d.id,
            ...(d.data() as Omit<ItemMasterRecord, 'id'>),
          });
        }
      }

      for (const row of candidateRows) {
        const prev = liveExistingMap.get(row.itemCode);
        if (prev) {
          const diffs = diffItemFields(prev, row);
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
      const totalUnclassified = importSummary.unclassifiedCount;
      const affectedCount = rowsToCreate.length + rowsToUpdate.length;
      const importStatus: ItemImportHistoryRecord['status'] =
        affectedCount === 0 && totalUnchanged === 0
          ? 'failed'
          : totalDuplicate > 0 || totalInvalid > 0
            ? 'partial'
            : 'completed';

      type BatchedOp = () => void;
      const allBatchOps: ((batch: ReturnType<typeof writeBatch>) => void)[] = [
        ...rowsToCreate.map((row) => (batch: ReturnType<typeof writeBatch>) => {
          batch.set(doc(db, 'itemMaster', row.itemCode), {
            itemCode: row.itemCode,
            itemName: row.itemName,
            description: row.description,
            unitWeight: row.unitWeight,
            weightUnit: row.weightUnit,
            category: row.category,
            itemSeries: row.itemSeries,
            productType: row.productType,
            colour: row.colour,
            lengthSize: row.lengthSize,
            unitOfMeasurement: row.unitOfMeasurement,
            alumexCode: row.alumexCode,
            swisstekCode: row.swisstekCode,
            stockItemName: row.stockItemName,
            isActive: row.isActive,
            createdBy: userProfile.uid,
            createdByEmail: userProfile.email,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }),
        ...rowsToUpdate.map(({ row }) => (batch: ReturnType<typeof writeBatch>) => {
          batch.update(doc(db, 'itemMaster', row.itemCode), {
            itemName: row.itemName,
            description: row.description,
            unitWeight: row.unitWeight,
            weightUnit: row.weightUnit,
            category: row.category,
            itemSeries: row.itemSeries,
            productType: row.productType,
            colour: row.colour,
            lengthSize: row.lengthSize,
            unitOfMeasurement: row.unitOfMeasurement,
            alumexCode: row.alumexCode,
            swisstekCode: row.swisstekCode,
            stockItemName: row.stockItemName,
            isActive: row.isActive,
            updatedAt: serverTimestamp(),
          });
        }),
        (batch: ReturnType<typeof writeBatch>) => {
          batch.set(doc(db, 'itemImportHistory', refNumber), {
            importRefNumber: refNumber,
            fileName: (importFileName || 'ItemMaster_Import.xlsx').slice(0, 200),
            importedByUid: userProfile.uid,
            importedByName: (userProfile.displayName || userProfile.email).slice(0, 100),
            importedByEmail: userProfile.email,
            totalUploaded: importSummary.total,
            importedCount: rowsToCreate.length,
            updatedCount: rowsToUpdate.length,
            unchangedCount: totalUnchanged,
            unclassifiedCount: totalUnclassified,
            existingCount: rowsToUpdate.length + totalUnchanged,
            duplicateCount: totalDuplicate,
            invalidCount: totalInvalid,
            status: importStatus,
            notes: `Created ${rowsToCreate.length}, updated ${rowsToUpdate.length}, unchanged ${totalUnchanged}, duplicate in file ${totalDuplicate}, invalid ${totalInvalid}, unclassified ${totalUnclassified}.`.slice(0, 500),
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
              action: 'ITEM_IMPORTED',
              targetType: 'item',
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
              action: 'ITEM_UPDATED',
              targetType: 'item',
              targetId: row.itemCode,
              fieldModified: diffs.map((d) => d.field).join(', ').slice(0, 60),
              summary: `Excel update ${refNumber} on ${row.itemCode}: ${diffs
                .map((d) => `${d.field} "${d.previousValue}" → "${d.updatedValue}"`)
                .join('; ')}`,
            })
          );
        }),
      ];
      void (null as unknown as BatchedOp);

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
        `Item Master import ${refNumber} complete: ${rowsToCreate.length} created, ${rowsToUpdate.length} updated, ${totalUnchanged} unchanged${totalDuplicate > 0 ? `, ${totalDuplicate} duplicate in file` : ''}${totalInvalid > 0 ? `, ${totalInvalid} invalid` : ''}.`
      );
      setImportModalOpen(false);
      setImportRows([]);
      setImportFileName('');
      void refresh();
      void refreshUnclassifiedCount();
      void loadImportHistory();
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.WRITE, 'itemMaster');
      } catch (wrapped) {
        setImportFatalError(
          wrapped instanceof Error
            ? wrapped.message
            : 'Import failed. Verify your Item Master permission and record format.'
        );
      }
    } finally {
      setImporting(false);
    }
  };

  const handleRunBackfill = async () => {
    if (!canManage) {
      setBackfillError('You do not have permission to update Item Master records.');
      return;
    }
    if (backfillPlan.changes.length === 0) {
      setBackfillModalOpen(false);
      return;
    }

    setBackfilling(true);
    setBackfillError(null);
    const changesToApply = [...backfillPlan.changes];
    const prCount = changesToApply.filter((c) => c.nextSeries === 'PR').length;
    const nbCount = changesToApply.filter((c) => c.nextSeries === 'NB').length;

    try {
      const BATCH_LIMIT = 400;
      for (let i = 0; i < changesToApply.length; i += BATCH_LIMIT) {
        const chunk = changesToApply.slice(i, i + BATCH_LIMIT);
        const isLastBatch = i + BATCH_LIMIT >= changesToApply.length;
        const batch = writeBatch(db);
        for (const change of chunk) {
          // Update ONLY itemSeries and updatedAt in place — preserve all other fields & doc IDs
          batch.update(doc(db, 'itemMaster', change.item.id), {
            itemSeries: change.nextSeries,
            updatedAt: serverTimestamp(),
          });
        }
        if (isLastBatch) {
          batch.set(
            doc(collection(db, 'auditLogs'), createUniqueAuditLogId()),
            buildAuditPayload({
              actorUid: userProfile.uid,
              actorEmail: userProfile.email,
              actorName: userProfile.displayName,
              action: 'ITEM_UPDATED',
              targetType: 'item',
              targetId: 'PR_NB_BACKFILL',
              fieldModified: 'Order Series',
              previousValue: `${changesToApply.length} unclassified/mismatched`,
              updatedValue: `${prCount} PR, ${nbCount} NB`,
              summary: `PR/NB backfill: Checked ${backfillPlan.total} item(s). Corrected ${prCount} to PR, ${nbCount} to NB. Unclassified: ${backfillPlan.remainUnclassified}. Conflicts: ${backfillPlan.conflicts.length}.`,
            })
          );
        }
        await batch.commit();
      }

      setActionBanner(
        `PR/NB backfill complete: Checked ${backfillPlan.total} item(s). Corrected ${prCount} to PR, ${nbCount} to NB. Remaining unclassified: ${backfillPlan.remainUnclassified}. Conflicts for manual review: ${backfillPlan.conflicts.length}. No duplicates created.`
      );
      setBackfillModalOpen(false);
      void refresh();
      void refreshUnclassifiedCount();
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.UPDATE, 'itemMaster');
      } catch (wrapped) {
        setBackfillError(
          wrapped instanceof Error
            ? wrapped.message
            : 'Backfill failed. Verify your Item Master edit permission and try again.'
        );
      }
    } finally {
      setBackfilling(false);
    }
  };

  const handleSeedStarterItems = async () => {
    if (!canManage) return;
    setSeeding(true);
    setActionError(null);
    try {
      const existingSnap = await getDocs(
        query(
          collection(db, 'itemMaster'),
          where(
            documentId(),
            'in',
            STARTER_ALUMINIUM_ITEMS.map((s) => s.itemCode)
          )
        )
      );
      const existingIds = new Set(existingSnap.docs.map((d) => d.id));
      const batch = writeBatch(db);
      for (const sample of STARTER_ALUMINIUM_ITEMS) {
        if (!existingIds.has(sample.itemCode)) {
          batch.set(doc(db, 'itemMaster', sample.itemCode), {
            ...sample,
            isActive: true,
            createdBy: userProfile.uid,
            createdByEmail: userProfile.email,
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
          action: 'ITEM_CREATED',
          targetType: 'item',
          targetId: 'STARTER_CATALOG',
          summary: 'Loaded Ultra Aluminium starter Item Master catalog (5 items)',
        })
      );
      await batch.commit();
      setActionBanner('Loaded 5 starter Item Master records.');
      void refresh();
      void refreshUnclassifiedCount();
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.WRITE, 'itemMaster');
      } catch (wrapped) {
        setActionError(wrapped instanceof Error ? wrapped.message : 'Unable to load starter catalog.');
      }
    } finally {
      setSeeding(false);
    }
  };

  return (
    <div className={viewport.isTabletLandscape ? 'space-y-3.5' : 'space-y-5'}>
      <div className={`grid grid-cols-1 sm:grid-cols-3 ${viewport.isTabletLandscape ? 'gap-3' : 'gap-4'}`}>
        <div className={`glass-card rounded-2xl ${viewport.isTabletLandscape ? 'p-3.5' : 'p-5'} space-y-1`}>
          <p className="text-xs font-medium text-slate-500">Total Master Items</p>
          <p className="text-2xl font-bold text-slate-900 font-mono tabular-nums">
            {totalCount ?? filtered.length}
          </p>
          <p className="text-xs text-slate-500">
            {totalCount !== null ? `Showing ${filtered.length} loaded` : 'Unique item codes enforced'}
          </p>
        </div>
        <div className={`glass-card rounded-2xl ${viewport.isTabletLandscape ? 'p-3.5' : 'p-5'} space-y-1`}>
          <p className="text-xs font-medium text-slate-500">Active SKU Catalog</p>
          <p className="text-2xl font-bold text-emerald-700 font-mono tabular-nums">
            {activeCount ?? filtered.filter((i) => i.isActive).length}
          </p>
          <p className="text-xs text-slate-500">Available in Sales Order dropdowns</p>
        </div>
        <div className={`glass-card rounded-2xl ${viewport.isTabletLandscape ? 'p-3.5' : 'p-5'} space-y-1`}>
          <p className="text-xs font-medium text-slate-500">Categories Covered</p>
          <p className="text-2xl font-bold text-slate-900 font-mono tabular-nums">
            {loadedCategoriesCount}
          </p>
          <p className="text-xs text-slate-500">
            {canManage ? 'Import & edit access enabled' : 'Read-only catalog access'}
          </p>
        </div>
      </div>

      {unclassifiedItemsCount > 0 && (
        <div className="px-4 py-3 rounded-xl bg-amber-50 border border-amber-200 flex flex-wrap items-center justify-between gap-3 text-xs text-amber-900">
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
            <span>
              <span className="font-semibold">
                {unclassifiedItemsCount} item{unclassifiedItemsCount === 1 ? '' : 's'} unclassified:
              </span>{' '}
              Existing items without a PR or NB series assignment are excluded from Sales Orders until classified.
            </span>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            {canManage && (
              <button
                type="button"
                onClick={() => void openBackfillModal()}
                className="px-3 py-1.5 rounded-lg bg-slate-900 text-white font-medium hover:bg-slate-800 whitespace-nowrap"
              >
                Run PR/NB Backfill
              </button>
            )}
            <button
              type="button"
              onClick={() => setSeriesFilter('unclassified')}
              className="font-semibold text-amber-900 underline hover:no-underline whitespace-nowrap"
            >
              View unclassified
            </button>
          </div>
        </div>
      )}

      {!canManage && (
        <div className="px-4 py-3 rounded-xl bg-slate-100 border border-slate-200 flex items-center gap-2.5 text-xs text-slate-700">
          <Lock className="w-4 h-4 text-slate-500 shrink-0" />
          <span>
            <span className="font-semibold text-slate-900">Read-Only Item Master Access:</span> You can search items and select active items on Sales Orders. Only the Super User ({SUPER_ADMIN_EMAIL}) or explicitly authorized users can import, add, or edit items.
          </span>
        </div>
      )}

      {actionBanner && (
        <div className="p-3.5 rounded-lg bg-emerald-50 border border-emerald-200 text-xs text-emerald-900 flex items-center justify-between gap-4">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
            <span>{actionBanner}</span>
          </div>
          <button type="button" onClick={() => setActionBanner(null)} className="font-medium">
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

      <div className="glass-panel rounded-2xl overflow-hidden">
        <div className={`${viewport.isTabletLandscape ? 'p-3' : 'p-4'} border-b border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-3`}>
          <div className="flex flex-wrap items-center gap-2 flex-1 min-w-0">
            <div className="relative flex-1 min-w-[180px] max-w-sm">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search item code (e.g. 10PC) or description..."
                className="w-full pl-9 pr-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <select
              aria-label="Filter items by series"
              value={seriesFilter}
              onChange={(e) =>
                setSeriesFilter(e.target.value as 'all' | 'PR' | 'NB' | 'unclassified')
              }
              className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              <option value="all">All Series</option>
              <option value="PR">PR Series</option>
              <option value="NB">NB Series</option>
              <option value="unclassified">Unclassified ({unclassifiedItemsCount})</option>
            </select>

            <select
              aria-label="Filter items by category"
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              <option value="all">All Categories</option>
              {ORDER_CATEGORIES.map((cat) => (
                <option key={cat} value={cat}>
                  {cat}
                </option>
              ))}
            </select>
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
            {canManage && (
              <>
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
                <span>Import from Excel</span>
              </button>
              {(totalCount ?? filtered.length) === 0 && !loading && (
                <button
                  type="button"
                  disabled={seeding}
                  onClick={() => void handleSeedStarterItems()}
                  className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors flex items-center gap-1.5 whitespace-nowrap"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>{seeding ? 'Loading...' : 'Load Samples'}</span>
                </button>
              )}
              <button
                type="button"
                onClick={openAddModal}
                className="btn-sunshine px-3.5 py-2 text-xs font-medium rounded-lg transition-colors flex items-center gap-1.5 whitespace-nowrap"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Item</span>
              </button>
              </>
            )}
          </div>
        </div>

        {loading ? (
          <div className="p-6 space-y-3">
            {[1, 2, 3, 4, 5, 6].map((i) => (
              <div key={i} className="h-10 bg-slate-100 rounded animate-pulse" />
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <div className="p-10 text-center space-y-3">
            <p className="text-sm font-medium text-slate-900">
              {(totalCount ?? 0) === 0 && !hasClientFilter && categoryFilter === 'all' && seriesFilter === 'all'
                ? 'Item Master is empty'
                : 'No matching items found'}
            </p>
            <p className="text-xs text-slate-500 max-w-md mx-auto">
              Import an Item Master Excel sheet (.xlsx / .csv) or add standardized aluminium item codes, descriptions, and master weights so Sales Executives can select them during Sales Order creation.
            </p>
            {(totalCount ?? 0) === 0 && canManage && (
              <div className="pt-2 flex flex-wrap items-center justify-center gap-3">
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
                  <span>Import from Excel</span>
                </button>
                <button
                  type="button"
                  onClick={openAddModal}
                  className="px-4 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
                >
                  Add First Item
                </button>
                <button
                  type="button"
                  disabled={seeding}
                  onClick={() => void handleSeedStarterItems()}
                  className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
                >
                  Load Sample Catalog
                </button>
              </div>
            )}
          </div>
        ) : (
          <>
            {/* Mobile compact stacked card layout (zero horizontal overflow) */}
            <div className="sm:hidden divide-y divide-slate-200/80">
              {filtered.map((item) => (
                <div key={item.id} className="p-3.5 space-y-1.5 hover:bg-white/60 transition-colors">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-mono text-xs font-semibold text-slate-900 break-all">
                          {item.itemCode}
                        </span>
                        {item.itemSeries === 'PR' || item.itemSeries === 'NB' ? (
                          <span className="font-mono text-[11px] font-semibold text-blue-700">
                            {item.itemSeries}
                          </span>
                        ) : (
                          <span className="text-[11px] text-amber-700 font-medium">Unclassified</span>
                        )}
                      </div>
                      <p className="text-xs font-medium text-slate-800 mt-0.5 break-words">
                        {item.itemName || item.description}
                      </p>
                      {item.itemName && item.description !== item.itemName && (
                        <p className="text-[11px] text-slate-500 break-words">{item.description}</p>
                      )}
                    </div>
                    {canManage && (
                      <button
                        type="button"
                        onClick={() => openEditModal(item)}
                        title="Edit item"
                        className="p-1.5 text-slate-500 hover:text-slate-900 rounded-md shrink-0"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600">
                    <span className="truncate">{item.category}</span>
                    <span className="font-mono text-slate-900 tabular-nums whitespace-nowrap">
                      {item.unitWeight.toFixed(3)} {item.unitOfMeasurement || item.weightUnit}
                    </span>
                  </div>
                  {(item.alumexCode || item.swisstekCode) && (
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] font-mono text-slate-600">
                      {item.alumexCode && <span>AL: {item.alumexCode}</span>}
                      {item.swisstekCode && <span>SW: {item.swisstekCode}</span>}
                    </div>
                  )}
                  {item.stockItemName && (
                    <div className="text-[11px] text-emerald-800 truncate" title={item.stockItemName}>
                      Stock: <span className="font-medium">{item.stockItemName}</span>
                    </div>
                  )}
                  <div className="text-[11px]">
                    <span className={item.isActive ? 'text-emerald-700 font-medium' : 'text-slate-500'}>
                      {item.isActive ? 'Active' : 'Inactive'}
                    </span>
                  </div>
                </div>
              ))}
            </div>

            {/* Tablet & Desktop full-width fixed table (zero unnecessary horizontal scrollbar) */}
            <div className="hidden sm:block w-full overflow-hidden">
              <table className="w-full table-fixed text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-[11px] lg:text-xs font-medium text-slate-500">
                    <th className="py-2.5 px-2 w-[15%] lg:w-[14%]">Ultra Code</th>
                    <th className="py-2.5 px-1.5 w-[7%] lg:w-[6%]">Series</th>
                    <th className="py-2.5 px-2 w-[28%] lg:w-[24%]">Description</th>
                    <th className="hidden lg:table-cell py-2.5 px-2 w-[11%]">Alumex</th>
                    <th className="hidden lg:table-cell py-2.5 px-2 w-[11%]">Swisstek</th>
                    <th className="py-2.5 px-2 w-[20%] lg:w-[14%]">Category</th>
                    <th className="py-2.5 px-2 text-right w-[15%] lg:w-[10%]">Weight</th>
                    <th className="py-2.5 px-1.5 w-[9%] lg:w-[6%]">Status</th>
                    <th className="py-2.5 px-1.5 text-right w-[6%] lg:w-[4%]">Act.</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 text-[11px] lg:text-xs">
                  {filtered.map((item) => (
                    <tr key={item.id} className="hover:bg-white/60 transition-colors">
                      <td className="py-2 px-2 font-mono font-semibold text-slate-900 truncate" title={item.itemCode}>
                        {item.itemCode}
                      </td>
                      <td className="py-2 px-1.5 whitespace-nowrap">
                        {item.itemSeries === 'PR' || item.itemSeries === 'NB' ? (
                          <span className="font-mono font-semibold text-slate-800">
                            {item.itemSeries}
                          </span>
                        ) : (
                          <span className="text-amber-700 font-medium">Uncl.</span>
                        )}
                      </td>
                      <td className="py-2 px-2 text-slate-800">
                        <div className="truncate font-medium" title={item.itemName || item.description}>
                          {item.itemName || item.description}
                        </div>
                        {item.itemName && item.description !== item.itemName && (
                          <div className="text-[10px] lg:text-[11px] text-slate-500 truncate" title={item.description}>
                            {item.description}
                          </div>
                        )}
                        {item.stockItemName && (
                          <div className="text-[10px] text-emerald-700 truncate" title={`Stock Item Name: ${item.stockItemName}`}>
                            Stock: {item.stockItemName}
                          </div>
                        )}
                        <div className="lg:hidden text-[10px] font-mono text-slate-500 truncate">
                          {[item.alumexCode ? `AL: ${item.alumexCode}` : '', item.swisstekCode ? `SW: ${item.swisstekCode}` : '']
                            .filter(Boolean)
                            .join(' · ')}
                        </div>
                      </td>
                      <td className="hidden lg:table-cell py-2 px-2 font-mono text-slate-700 truncate" title={item.alumexCode || ''}>
                        {item.alumexCode || <span className="text-slate-300">—</span>}
                      </td>
                      <td className="hidden lg:table-cell py-2 px-2 font-mono text-slate-700 truncate" title={item.swisstekCode || ''}>
                        {item.swisstekCode || <span className="text-slate-300">—</span>}
                      </td>
                      <td className="py-2 px-2 text-slate-600">
                        <div className="truncate" title={item.category}>{item.category}</div>
                        {(item.productType || item.colour || item.lengthSize) && (
                          <div
                            className="text-[10px] text-slate-400 truncate"
                            title={[item.productType, item.colour, item.lengthSize].filter(Boolean).join(' · ')}
                          >
                            {[item.productType, item.colour, item.lengthSize].filter(Boolean).join(' · ')}
                          </div>
                        )}
                      </td>
                      <td className="py-2 px-2 text-right font-mono text-slate-900 tabular-nums truncate" title={`${item.unitWeight.toFixed(3)} ${item.unitOfMeasurement || item.weightUnit}`}>
                        {item.unitWeight.toFixed(3)} {item.unitOfMeasurement || item.weightUnit}
                      </td>
                      <td className="py-2 px-1.5 whitespace-nowrap">
                        <span className={item.isActive ? 'text-emerald-700 font-medium' : 'text-slate-500'}>
                          {item.isActive ? 'Active' : 'Inactive'}
                        </span>
                      </td>
                      <td className="py-2 px-1.5 text-right whitespace-nowrap">
                        {canManage && (
                          <button
                            type="button"
                            onClick={() => openEditModal(item)}
                            title="Edit item"
                            className="p-1 text-slate-500 hover:text-slate-900 rounded-md transition-colors"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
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
                {totalCount !== null && !hasClientFilter && categoryFilter === 'all' && seriesFilter === 'all'
                  ? ` of ${totalCount}`
                  : ''}{' '}
                item{filtered.length === 1 ? '' : 's'}
                {hasMore ? ' · Scroll for more' : ' · All matching items loaded'}
              </span>
              {loadingMore ? (
                <span className="inline-flex items-center gap-1.5 text-blue-700 font-medium">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Loading more items...</span>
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

      {/* Import History Section (Authorized Users & Super User) */}
      {canManage && (
        <div className="glass-panel rounded-2xl">
          <div className="p-4 border-b border-slate-200 flex items-center justify-between gap-4">
            <div className="flex items-center gap-2">
              <History className="w-4 h-4 text-slate-600" />
              <div>
                <h3 className="text-sm font-semibold text-slate-900">Import History</h3>
                <p className="text-xs text-slate-500">
                  Audit record of Item Master Excel bulk imports and validation outcomes.
                </p>
              </div>
            </div>
            <span className="text-xs font-mono text-slate-500 tabular-nums">
              {importHistory.length} import(s)
            </span>
          </div>

          {historyLoading ? (
            <div className="p-6 space-y-2.5">
              {[1, 2].map((i) => (
                <div key={i} className="h-9 bg-slate-100 rounded animate-pulse" />
              ))}
            </div>
          ) : importHistory.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-500">
              No Item Master Excel imports have been recorded yet.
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
                        <div className="text-[10px] font-mono text-slate-500 truncate">{rec.importedByEmail}</div>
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
                        {rec.updatedCount ?? 0}
                      </td>
                      <td className="hidden xl:table-cell py-2 px-1.5 text-right font-mono tabular-nums text-slate-600">
                        {rec.unchangedCount ?? rec.existingCount}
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
                          onClick={() => setSelectedHistory(rec)}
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

      {/* Add / Edit Item Modal */}
      {modalOpen && canManage && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-2 sm:p-4 overflow-y-auto">
          <div className="w-full max-w-xl bg-white border border-slate-200 rounded-xl overflow-hidden my-auto flex flex-col max-h-[calc(var(--app-vh,100dvh)-2rem)]">
            <div className="px-4 sm:px-6 py-3.5 border-b border-slate-200 flex items-center justify-between gap-4 shrink-0">
              <h2 className="text-base font-semibold text-slate-900">
                {editingItem ? `Edit Item · ${editingItem.itemCode}` : 'Add Item Master Record'}
              </h2>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleSave(e)} className="p-4 sm:p-6 space-y-4 overflow-y-auto flex-1">
              {formError && (
                <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
                  {formError}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label htmlFor="item-code" className="block text-xs font-medium text-slate-700">
                    Ultra Code (Primary)
                  </label>
                  <input
                    id="item-code"
                    type="text"
                    required
                    disabled={Boolean(editingItem)}
                    value={itemCode}
                    onChange={(e) => {
                      const nextCode = sanitizeCode(e.target.value);
                      setItemCode(nextCode);
                      const auto = classifyItemSeries(itemName, nextCode);
                      if (auto.status === 'PR' || auto.status === 'NB') {
                        setItemSeries(auto.series);
                      } else if (auto.status === 'conflict') {
                        setItemSeries('');
                      }
                    }}
                    placeholder="06-CH-09-BLK-12-PR"
                    className="w-full px-3.5 py-2 text-sm font-mono border border-slate-300 rounded-lg disabled:bg-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="item-cat" className="block text-xs font-medium text-slate-700">
                    Product Category
                  </label>
                  <select
                    id="item-cat"
                    value={category}
                    onChange={(e) => setCategory(e.target.value as OrderCategory)}
                    className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  >
                    {ORDER_CATEGORIES.map((cat) => (
                      <option key={cat} value={cat}>
                        {cat}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="sm:col-span-2 space-y-1.5">
                  <label htmlFor="item-name" className="block text-xs font-medium text-slate-700">
                    Item Name
                  </label>
                  <input
                    id="item-name"
                    type="text"
                    value={itemName}
                    onChange={(e) => {
                      const nextName = e.target.value;
                      setItemName(nextName);
                      const auto = classifyItemSeries(nextName, itemCode);
                      if (auto.status === 'PR' || auto.status === 'NB') {
                        setItemSeries(auto.series);
                      } else if (auto.status === 'unclassified' || auto.status === 'conflict') {
                        setItemSeries('');
                      }
                    }}
                    placeholder="e.g. Ultra U Channel PR"
                    className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                  {(itemName.trim() || itemCode.trim()) && (
                    <p
                      className={`text-[11px] ${
                        itemClassification.status === 'conflict'
                          ? 'text-red-700 font-medium'
                          : itemClassification.status === 'unclassified'
                            ? 'text-amber-700'
                            : 'text-emerald-700'
                      }`}
                    >
                      {itemClassification.status === 'conflict'
                        ? `${itemClassification.reason} Manual series selection required.`
                        : itemClassification.status === 'unclassified'
                          ? itemClassification.reason
                          : `Auto-classified as ${itemClassification.label} Series (${itemClassification.reason})`}
                    </p>
                  )}
                </div>

                <div className="sm:col-span-2 space-y-1.5">
                  <label htmlFor="item-desc" className="block text-xs font-medium text-slate-700">
                    Item Description
                  </label>
                  <input
                    id="item-desc"
                    type="text"
                    required
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder="10PC Sliding Window Bottom Track Profile (6.0m)"
                    className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="item-series" className="block text-xs font-medium text-slate-700">
                    Order Series Classification (PR / NB)
                  </label>
                  <select
                    id="item-series"
                    value={itemSeries}
                    onChange={(e) => setItemSeries(e.target.value as ItemSeries)}
                    className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  >
                    <option value="">Unclassified (Flagged for review)</option>
                    <option value="PR">PR Series</option>
                    <option value="NB">NB Series</option>
                  </select>
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="item-type" className="block text-xs font-medium text-slate-700">
                    Product Type
                  </label>
                  <input
                    id="item-type"
                    type="text"
                    value={productType}
                    onChange={(e) => setProductType(e.target.value)}
                    placeholder="Extrusion"
                    className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="item-colour" className="block text-xs font-medium text-slate-700">
                    Colour
                  </label>
                  <input
                    id="item-colour"
                    type="text"
                    value={colour}
                    onChange={(e) => setColour(e.target.value)}
                    placeholder="Mill Finish"
                    className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="item-length" className="block text-xs font-medium text-slate-700">
                    Length / Size
                  </label>
                  <input
                    id="item-length"
                    type="text"
                    value={lengthSize}
                    onChange={(e) => setLengthSize(e.target.value)}
                    placeholder="6.0m"
                    className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="item-uom" className="block text-xs font-medium text-slate-700">
                    Unit of Measurement
                  </label>
                  <input
                    id="item-uom"
                    type="text"
                    value={unitOfMeasurement}
                    onChange={(e) => setUnitOfMeasurement(e.target.value)}
                    placeholder="kg/bar"
                    className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="item-wt" className="block text-xs font-medium text-slate-700">
                    Master Weight (kg)
                  </label>
                  <input
                    id="item-wt"
                    type="number"
                    min={0}
                    step="0.001"
                    required
                    value={unitWeight}
                    onChange={(e) => setUnitWeight(Number(e.target.value))}
                    className="w-full px-3.5 py-2 text-sm font-mono tabular-nums border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="item-wt-unit" className="block text-xs font-medium text-slate-700">
                    Weight Unit
                  </label>
                  <select
                    id="item-wt-unit"
                    value={weightUnit}
                    onChange={(e) => setWeightUnit(e.target.value as WeightUnit)}
                    className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  >
                    <option value="kg/bar">kg / bar</option>
                    <option value="kg/unit">kg / unit</option>
                    <option value="kg/m">kg / m</option>
                  </select>
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="item-alumex-code" className="block text-xs font-medium text-slate-700">
                    Alumex Code (Optional)
                  </label>
                  <input
                    id="item-alumex-code"
                    type="text"
                    maxLength={60}
                    value={alumexCode}
                    onChange={(e) => setAlumexCode(e.target.value.toUpperCase())}
                    onBlur={(e) => setAlumexCode(sanitizeCompanyCode(e.target.value))}
                    placeholder="e.g. 80S-2001 BLK 21 NB"
                    className="w-full px-3.5 py-2 text-sm font-mono border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="item-swisstek-code" className="block text-xs font-medium text-slate-700">
                    Swisstek Code (Optional)
                  </label>
                  <input
                    id="item-swisstek-code"
                    type="text"
                    maxLength={60}
                    value={swisstekCode}
                    onChange={(e) => setSwisstekCode(e.target.value.toUpperCase())}
                    onBlur={(e) => setSwisstekCode(sanitizeCompanyCode(e.target.value))}
                    placeholder="e.g. SW-8012 BLK 21 NB"
                    className="w-full px-3.5 py-2 text-sm font-mono border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div className="sm:col-span-2 space-y-1.5">
                  <label htmlFor="item-stock-name" className="block text-xs font-medium text-slate-700">
                    Stock Item Name (Exact Excel &ldquo;Item Details&rdquo; Link)
                  </label>
                  <input
                    id="item-stock-name"
                    type="text"
                    maxLength={200}
                    value={stockItemName}
                    onChange={(e) => setStockItemName(e.target.value)}
                    placeholder="Exact Item Details name from the PR / NB Stock Excel sheet"
                    className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-600"
                  />
                  <p className="text-[11px] text-slate-500">
                    Matches PR / NB stock uploads ignoring capital letters and extra spaces only. Leave blank to keep as &ldquo;Pending Verification&rdquo; in Sales Orders.
                  </p>
                </div>

                <div className="sm:col-span-2 flex items-center gap-2 pt-1">
                  <input
                    id="item-active"
                    type="checkbox"
                    checked={isActive}
                    onChange={(e) => setIsActive(e.target.checked)}
                    className="rounded border-slate-300 text-slate-900 focus:ring-blue-600"
                  />
                  <label htmlFor="item-active" className="text-xs font-medium text-slate-700">
                    Active in Order Entry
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
                  {saving ? 'Saving...' : editingItem ? 'Save Item' : 'Create Item'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Excel Import Modal (Mirroring Customer Master Import UX) */}
      {importModalOpen && canManage && (
        <div className="fixed inset-0 z-50 bg-slate-900/45 flex items-center justify-center p-2 sm:p-4 overflow-y-auto">
          <div className="w-full max-w-6xl bg-white border border-slate-200 rounded-xl overflow-hidden my-auto flex flex-col max-h-[calc(var(--app-vh,100dvh)-2rem)]">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-4 shrink-0">
              <div>
                <h2 className="text-base font-semibold text-slate-900">
                  Import Item Master from Excel / CSV
                </h2>
                <p className="text-xs text-slate-500">
                  Columns: Item Code, Item Name, Item Description, Product Category, Product Type, Colour, Length / Size, Unit of Measurement, Item Weight, Active / Inactive Status, Order Series, Alumex Code, Swisstek Code, Stock Item Name. No price columns.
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
                    {importFileName ? `Selected File: ${importFileName}` : 'Choose an Item Master .xlsx or .csv file'}
                  </p>
                  <p className="text-xs text-slate-500">
                    Smart Upsert: New Item Codes are inserted; existing Item Codes are updated without creating duplicates. Blank optional cells preserve existing database values. PR/NB classification is derived automatically from distinct tokens in Item Name.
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
                    <span>{importFileName ? 'Choose Another File' : 'Select Excel File'}</span>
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
                  <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2.5">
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
                    <div className="p-3 border border-slate-200 rounded-lg bg-white">
                      <p className="text-[11px] text-slate-500">Unclassified</p>
                      <p className="text-lg font-semibold font-mono text-amber-700 tabular-nums">
                        {importSummary.unclassifiedCount}
                      </p>
                    </div>
                  </div>

                  <div className="border border-slate-200 rounded-lg overflow-x-auto max-h-96">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead className="sticky top-0 bg-slate-50 border-b border-slate-200 text-slate-500">
                        <tr>
                          <th className="py-2 px-3 whitespace-nowrap">Row</th>
                          <th className="py-2 px-3 whitespace-nowrap">Item Code</th>
                          <th className="py-2 px-3 whitespace-nowrap">Item Name</th>
                          <th className="py-2 px-3 whitespace-nowrap">Existing Status</th>
                          <th className="py-2 px-3 whitespace-nowrap">Import Action</th>
                          <th className="py-2 px-3 whitespace-nowrap">New Classification</th>
                          <th className="py-2 px-3 text-right whitespace-nowrap">Weight</th>
                          <th className="py-2 px-3 whitespace-nowrap">UOM</th>
                          <th className="py-2 px-3 whitespace-nowrap">Status</th>
                          <th className="py-2 px-3 whitespace-nowrap">Details / Validation</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200">
                        {importRows.map((r) => (
                          <tr
                            key={`${r.rowNumber}-${r.itemCode}`}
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
                              {r.itemCode || '—'}
                            </td>
                            <td className="py-2 px-3 text-slate-900 min-w-[200px]">
                              {r.itemName || '—'}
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
                            <td className="py-2 px-3 whitespace-nowrap font-medium">
                              {r.classificationStatus === 'PR' && (
                                <span className="font-mono text-slate-900">PR</span>
                              )}
                              {r.classificationStatus === 'NB' && (
                                <span className="font-mono text-slate-900">NB</span>
                              )}
                              {r.classificationStatus === 'unclassified' && (
                                <span className="text-amber-700">Unclassified</span>
                              )}
                              {r.classificationStatus === 'conflict' && (
                                <span className="text-red-700">Review Required</span>
                              )}
                            </td>
                            <td className="py-2 px-3 text-right font-mono tabular-nums text-slate-900 whitespace-nowrap">
                              {r.status === 'error' && r.rawWeight ? r.rawWeight : r.unitWeight.toFixed(3)}
                            </td>
                            <td className="py-2 px-3 text-slate-700 whitespace-nowrap">
                              {r.unitOfMeasurement || r.weightUnit}
                            </td>
                            <td className="py-2 px-3 whitespace-nowrap">
                              {r.rawStatus}
                            </td>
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
                Duplicate, conflicting, and invalid rows are excluded. Unchanged rows are skipped.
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

      {/* Import History Summary Modal */}
      {selectedHistory && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div className="w-full max-w-lg bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-4">
              <div>
                <p className="text-xs font-mono text-slate-500">{selectedHistory.importRefNumber}</p>
                <h2 className="text-base font-semibold text-slate-900">Import Summary</h2>
              </div>
              <button
                type="button"
                onClick={() => setSelectedHistory(null)}
                className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-6 space-y-4 text-xs">
              <div className="grid grid-cols-2 gap-3 p-4 bg-slate-50 border border-slate-200 rounded-lg">
                <div>
                  <span className="text-slate-500 block">File Name</span>
                  <span className="font-medium text-slate-900 break-all">{selectedHistory.fileName}</span>
                </div>
                <div>
                  <span className="text-slate-500 block">Import Status</span>
                  <span className="font-semibold capitalize text-slate-900">{selectedHistory.status}</span>
                </div>
                <div>
                  <span className="text-slate-500 block">Imported By</span>
                  <span className="font-medium text-slate-900">{selectedHistory.importedByName}</span>
                  <span className="block font-mono text-[10px] text-slate-500">{selectedHistory.importedByEmail}</span>
                </div>
                <div>
                  <span className="text-slate-500 block">Import Date & Time</span>
                  <span className="font-mono text-slate-900">{formatTimestamp(selectedHistory.createdAt)}</span>
                </div>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
                <div className="p-3 border border-slate-200 rounded-lg">
                  <span className="text-slate-500 block">Uploaded</span>
                  <span className="text-base font-semibold font-mono tabular-nums text-slate-900">
                    {selectedHistory.totalUploaded}
                  </span>
                </div>
                <div className="p-3 border border-slate-200 rounded-lg">
                  <span className="text-slate-500 block">Created</span>
                  <span className="text-base font-semibold font-mono tabular-nums text-emerald-700">
                    {selectedHistory.importedCount}
                  </span>
                </div>
                <div className="p-3 border border-slate-200 rounded-lg">
                  <span className="text-slate-500 block">Updated</span>
                  <span className="text-base font-semibold font-mono tabular-nums text-blue-700">
                    {selectedHistory.updatedCount ?? 0}
                  </span>
                </div>
                <div className="p-3 border border-slate-200 rounded-lg">
                  <span className="text-slate-500 block">Unchanged</span>
                  <span className="text-base font-semibold font-mono tabular-nums text-slate-600">
                    {selectedHistory.unchangedCount ?? selectedHistory.existingCount}
                  </span>
                </div>
                <div className="p-3 border border-slate-200 rounded-lg">
                  <span className="text-slate-500 block">Failed</span>
                  <span className="text-base font-semibold font-mono tabular-nums text-red-700">
                    {selectedHistory.invalidCount + selectedHistory.duplicateCount}
                  </span>
                </div>
              </div>
              {selectedHistory.notes && (
                <p className="text-slate-600 border-t border-slate-200 pt-3">{selectedHistory.notes}</p>
              )}
              <div className="flex justify-end pt-2">
                <button
                  type="button"
                  onClick={() => setSelectedHistory(null)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* PR/NB Existing Record Backfill Preview & Confirm Modal */}
      {backfillModalOpen && canManage && (
        <div className="fixed inset-0 z-50 bg-slate-900/45 flex items-center justify-center p-2 sm:p-4 overflow-y-auto">
          <div className="w-full max-w-4xl bg-white border border-slate-200 rounded-xl overflow-hidden my-auto flex flex-col max-h-[calc(var(--app-vh,100dvh)-2rem)]">
            <div className="px-4 sm:px-6 py-3.5 border-b border-slate-200 flex items-center justify-between gap-4 shrink-0">
              <div>
                <h2 className="text-base font-semibold text-slate-900">
                  Backfill Existing Item Master PR / NB Classification
                </h2>
                <p className="text-xs text-slate-500">
                  Updates only the saved Series field in place using Item Name (primary) and Item Code -PR / -NB suffix (fallback). Names, codes, descriptions, and weights are never modified.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setBackfillModalOpen(false)}
                className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 sm:p-6 overflow-y-auto space-y-5 flex-1 text-xs">
              {backfillLoading && (
                <div className="p-6 flex items-center justify-center gap-2 text-slate-600">
                  <Loader2 className="w-4 h-4 animate-spin text-blue-600" />
                  <span>Scanning Item Master records for PR/NB classification...</span>
                </div>
              )}
              {backfillError && (
                <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-red-700">
                  {backfillError}
                </div>
              )}

              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
                <div className="p-3 border border-slate-200 rounded-lg bg-white">
                  <p className="text-[11px] text-slate-500">Total Existing</p>
                  <p className="text-lg font-semibold font-mono text-slate-900 tabular-nums">
                    {backfillPlan.total}
                  </p>
                </div>
                <div className="p-3 border border-slate-200 rounded-lg bg-white">
                  <p className="text-[11px] text-slate-500">Update → PR</p>
                  <p className="text-lg font-semibold font-mono text-emerald-700 tabular-nums">
                    {backfillPlan.toPR}
                  </p>
                </div>
                <div className="p-3 border border-slate-200 rounded-lg bg-white">
                  <p className="text-[11px] text-slate-500">Update → NB</p>
                  <p className="text-lg font-semibold font-mono text-blue-700 tabular-nums">
                    {backfillPlan.toNB}
                  </p>
                </div>
                <div className="p-3 border border-slate-200 rounded-lg bg-white">
                  <p className="text-[11px] text-slate-500">Already Correct</p>
                  <p className="text-lg font-semibold font-mono text-slate-700 tabular-nums">
                    {backfillPlan.alreadyCorrect}
                  </p>
                </div>
                <div className="p-3 border border-slate-200 rounded-lg bg-white">
                  <p className="text-[11px] text-slate-500">Unclassified</p>
                  <p className="text-lg font-semibold font-mono text-amber-700 tabular-nums">
                    {backfillPlan.remainUnclassified}
                  </p>
                </div>
                <div className="p-3 border border-slate-200 rounded-lg bg-white">
                  <p className="text-[11px] text-slate-500">Manual Review</p>
                  <p className="text-lg font-semibold font-mono text-red-700 tabular-nums">
                    {backfillPlan.conflicts.length}
                  </p>
                </div>
              </div>

              {backfillPlan.changes.length > 0 && (
                <div className="space-y-2">
                  <p className="font-semibold text-slate-900">
                    Records to Update in Place ({backfillPlan.changes.length})
                  </p>
                  <div className="border border-slate-200 rounded-lg overflow-x-auto max-h-72">
                    <table className="w-full text-left border-collapse">
                      <thead className="sticky top-0 bg-slate-50 border-b border-slate-200 text-slate-500">
                        <tr>
                          <th className="py-2 px-3 whitespace-nowrap">Item Code</th>
                          <th className="py-2 px-3 whitespace-nowrap">Item Name</th>
                          <th className="py-2 px-3 whitespace-nowrap">Current → New</th>
                          <th className="py-2 px-3 whitespace-nowrap">Matched Rule</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200">
                        {backfillPlan.changes.map((c) => (
                          <tr key={c.item.id}>
                            <td className="py-2 px-3 font-mono font-semibold text-slate-900 whitespace-nowrap">
                              {c.item.itemCode}
                            </td>
                            <td className="py-2 px-3 text-slate-700">
                              {c.item.itemName || c.item.description}
                            </td>
                            <td className="py-2 px-3 whitespace-nowrap font-mono">
                              <span className="text-slate-500">
                                {c.previousSeries || 'Unclassified'}
                              </span>{' '}
                              →{' '}
                              <span className="font-semibold text-emerald-700">
                                {c.nextSeries}
                              </span>
                            </td>
                            <td className="py-2 px-3 text-slate-600">
                              {c.classification.reason}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {backfillPlan.conflicts.length > 0 && (
                <div className="space-y-2">
                  <p className="font-semibold text-red-700">
                    Conflicts Requiring Manual Review ({backfillPlan.conflicts.length}) — Skipped
                  </p>
                  <div className="border border-red-200 rounded-lg overflow-x-auto max-h-48">
                    <table className="w-full text-left border-collapse">
                      <thead className="sticky top-0 bg-red-50 border-b border-red-200 text-red-800">
                        <tr>
                          <th className="py-2 px-3 whitespace-nowrap">Item Code</th>
                          <th className="py-2 px-3 whitespace-nowrap">Item Name</th>
                          <th className="py-2 px-3 whitespace-nowrap">Reason</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-red-100">
                        {backfillPlan.conflicts.map((c) => (
                          <tr key={c.item.id}>
                            <td className="py-2 px-3 font-mono font-semibold text-slate-900 whitespace-nowrap">
                              {c.item.itemCode}
                            </td>
                            <td className="py-2 px-3 text-slate-700">
                              {c.item.itemName || c.item.description}
                            </td>
                            <td className="py-2 px-3 text-red-700">{c.classification.reason}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>

            <div className="px-6 py-4 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-4 shrink-0">
              <span className="text-xs text-slate-500">
                Safe & idempotent: updates only Series on existing documents. Zero duplicates created.
              </span>
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => setBackfillModalOpen(false)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={backfilling || backfillPlan.changes.length === 0}
                  onClick={() => void handleRunBackfill()}
                  className="px-5 py-2 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-40"
                >
                  {backfilling
                    ? 'Updating...'
                    : `Apply Backfill (${backfillPlan.changes.length} Record${backfillPlan.changes.length === 1 ? '' : 's'})`}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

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
                onClick={() => setConversionsModalOpen(false)}
                className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg hover:bg-slate-200/70 transition-colors"
                aria-label="Close Item Code Conversions"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 sm:p-5 overflow-y-auto flex-1 bg-slate-50/40">
              <ItemCodeConversionView
                conversions={modalConversions}
                conversionsLoading={modalConversionsLoading}
                itemsCatalog={modalItemsCatalog}
                userProfile={userProfile}
                isSuperAdmin={isSuperAdmin}
                canManageConversions={canManage}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
