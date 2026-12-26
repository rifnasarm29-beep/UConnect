import { useCallback, useEffect, useRef, useState } from 'react';
import {
  collection,
  documentId,
  getCountFromServer,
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
import { db, extractErrorMessage, handleFirestoreError, OperationType } from '../lib/firebase';

export interface LazyMasterListOptions<T extends { id: string }> {
  /** Firestore collection name (e.g., 'itemMaster' | 'customerMaster') */
  collectionName: string;
  /** Primary indexed code field enforced by firestore.rules (>= '') */
  codeField: string;
  /** Optional equality filters pushed down to Firestore query (must match index/rules) */
  serverFilters?: QueryConstraint[];
  /** Optional base equality filters applied to KPI count queries (e.g., owner scoping) */
  countBaseFilters?: QueryConstraint[];
  /** Stable key representing countBaseFilters so counts re-run when scope changes */
  countScopeKey?: string;
  /** Optional client-side filter predicate for substring search or multi-axis refinements */
  clientPredicate?: (record: T) => boolean;
  /** Optional record normalizer */
  mapDoc: (id: string, data: DocumentData) => T;
  /** Whether a search string or unindexed filter is currently active */
  hasClientFilter?: boolean;
  /** Initial load count (~2x visible viewport height) */
  initialBatchSize: number;
  /** Incremental load count on scroll */
  pageBatchSize: number;
  /** Enable/disable fetching (e.g., auth readiness) */
  enabled?: boolean;
  /** Stable key representing the active filter combination; resets cursor when changed */
  filterKey: string;
  /** Optional extra count query constraints for the Active KPI card */
  activeCountField?: string;
}

export interface LazyMasterListResult<T extends { id: string }> {
  records: T[];
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  error: string | null;
  totalCount: number | null;
  activeCount: number | null;
  loadedRawCount: number;
  loadMore: () => Promise<void>;
  refresh: () => Promise<void>;
  refreshCounts: () => Promise<void>;
  upsertLocal: (record: T) => void;
  removeLocal: (id: string) => void;
  sentinelRef: React.RefObject<HTMLDivElement | null>;
}

const MAX_SCAN_CHUNKS_PER_FETCH = 2;

/**
 * Cursor-paginated Firestore lazy-loading hook (WhatsApp-style infinite scroll).
 * - Initially loads ~2x viewport height records via limit(initialBatchSize).
 * - Automatically appends next batch via startAfter(lastDoc) when the bottom sentinel nears view.
 * - Uses server-side getCountFromServer for KPI totals without downloading the full collection.
 */
export function useLazyMasterList<T extends { id: string }>({
  collectionName,
  codeField,
  serverFilters = [],
  countBaseFilters = [],
  countScopeKey = '',
  clientPredicate,
  mapDoc,
  hasClientFilter = false,
  initialBatchSize,
  pageBatchSize,
  enabled = true,
  filterKey,
  activeCountField = 'isActive',
}: LazyMasterListOptions<T>): LazyMasterListResult<T> {
  const [records, setRecords] = useState<T[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const [hasMore, setHasMore] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [totalCount, setTotalCount] = useState<number | null>(null);
  const [activeCount, setActiveCount] = useState<number | null>(null);
  const [loadedRawCount, setLoadedRawCount] = useState<number>(0);

  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const lastDocRef = useRef<QueryDocumentSnapshot<DocumentData> | null>(null);
  const requestSeqRef = useRef(0);
  const busyRef = useRef(false);
  const hasMoreRef = useRef(true);
  const serverFiltersRef = useRef(serverFilters);
  const countBaseFiltersRef = useRef(countBaseFilters);
  const clientPredicateRef = useRef(clientPredicate);
  const mapDocRef = useRef(mapDoc);
  const initialBatchRef = useRef(initialBatchSize);
  const pageBatchRef = useRef(pageBatchSize);
  const hasClientFilterRef = useRef(hasClientFilter);

  serverFiltersRef.current = serverFilters;
  countBaseFiltersRef.current = countBaseFilters;
  clientPredicateRef.current = clientPredicate;
  mapDocRef.current = mapDoc;
  initialBatchRef.current = initialBatchSize;
  pageBatchRef.current = pageBatchSize;
  hasClientFilterRef.current = hasClientFilter;

  const refreshCounts = useCallback(async () => {
    if (!enabled) return;
    try {
      const baseRef = collection(db, collectionName);
      const baseConstraints = countBaseFiltersRef.current;
      const totalQ = query(baseRef, where(codeField, '>=', ''), ...baseConstraints);
      const activeQ = query(
        baseRef,
        where(codeField, '>=', ''),
        ...baseConstraints,
        where(activeCountField, '==', true)
      );
      const [totalSnap, activeSnap] = await Promise.all([
        getCountFromServer(totalQ),
        getCountFromServer(activeQ).catch(() => null),
      ]);
      setTotalCount(totalSnap.data().count);
      if (activeSnap) {
        setActiveCount(activeSnap.data().count);
      }
    } catch {
      // Non-fatal: table continues functioning with loaded counts
    }
  }, [enabled, collectionName, codeField, activeCountField, countScopeKey]);

  const fetchBatch = useCallback(
    async (mode: 'initial' | 'more') => {
      if (!enabled) return;
      if (mode === 'more' && (busyRef.current || !hasMoreRef.current)) return;

      const seq = mode === 'initial' ? ++requestSeqRef.current : requestSeqRef.current;
      busyRef.current = true;
      if (mode === 'initial') {
        setLoading(true);
        setError(null);
        lastDocRef.current = null;
        hasMoreRef.current = true;
        setHasMore(true);
        setLoadedRawCount(0);
      } else {
        setLoadingMore(true);
      }

      const targetSize = mode === 'initial' ? initialBatchRef.current : pageBatchRef.current;
      const colRef = collection(db, collectionName);
      const predicate = clientPredicateRef.current;
      const isScanning = hasClientFilterRef.current && Boolean(predicate);
      // When substring-searching, scan bounded Firestore chunks per roundtrip
      const firestoreLimit = isScanning ? Math.min(80, Math.max(targetSize * 2, 40)) : targetSize;

      const collected: T[] = [];
      let rawReadThisCall = 0;
      let exhausted = false;
      let cursor = mode === 'initial' ? null : lastDocRef.current;

      try {
        const maxLoops = isScanning ? MAX_SCAN_CHUNKS_PER_FETCH : 1;
        for (let loop = 0; loop < maxLoops; loop++) {
          const constraints: QueryConstraint[] = [
            where(codeField, '>=', ''),
            ...serverFiltersRef.current,
            orderBy(codeField, 'asc'),
            orderBy(documentId(), 'asc'),
            ...(cursor ? [startAfter(cursor)] : []),
            limit(firestoreLimit),
          ];

          const snap = await getDocs(query(colRef, ...constraints));
          if (seq !== requestSeqRef.current) return; // Stale request superseded by filter change

          rawReadThisCall += snap.docs.length;
          if (snap.docs.length > 0) {
            cursor = snap.docs[snap.docs.length - 1];
          }

          for (const docSnap of snap.docs) {
            const mapped = mapDocRef.current(docSnap.id, docSnap.data());
            if (!predicate || predicate(mapped)) {
              collected.push(mapped);
            }
          }

          if (snap.docs.length < firestoreLimit) {
            exhausted = true;
            break;
          }

          if (collected.length >= targetSize) {
            break;
          }
        }

        if (seq !== requestSeqRef.current) return;

        lastDocRef.current = cursor;
        hasMoreRef.current = !exhausted;
        setHasMore(!exhausted);
        setLoadedRawCount((prev) => (mode === 'initial' ? rawReadThisCall : prev + rawReadThisCall));

        setRecords((prev) => {
          if (mode === 'initial') return collected;
          const seen = new Set(prev.map((r) => r.id));
          const merged = [...prev];
          for (const item of collected) {
            if (!seen.has(item.id)) {
              seen.add(item.id);
              merged.push(item);
            }
          }
          return merged;
        });
      } catch (err) {
        if (seq !== requestSeqRef.current) return;
        try {
          handleFirestoreError(err, OperationType.LIST, collectionName);
        } catch (wrapped) {
          setError(extractErrorMessage(wrapped, `Unable to load ${collectionName}.`));
        }
      } finally {
        if (seq === requestSeqRef.current) {
          busyRef.current = false;
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [enabled, collectionName, codeField]
  );

  // Reset and load first batch whenever filterKey or enabled changes
  useEffect(() => {
    if (!enabled) {
      setRecords([]);
      setLoading(false);
      setLoadingMore(false);
      setHasMore(false);
      hasMoreRef.current = false;
      return;
    }
    void fetchBatch('initial');
  }, [enabled, filterKey, fetchBatch]);

  // Fetch accurate total/active counts once when enabled
  useEffect(() => {
    if (!enabled) {
      setTotalCount(null);
      setActiveCount(null);
      return;
    }
    void refreshCounts();
  }, [enabled, refreshCounts]);

  const loadMore = useCallback(async () => {
    await fetchBatch('more');
  }, [fetchBatch]);

  const refresh = useCallback(async () => {
    await Promise.all([fetchBatch('initial'), refreshCounts()]);
  }, [fetchBatch, refreshCounts]);

  const upsertLocal = useCallback((record: T) => {
    setRecords((prev) => {
      const idx = prev.findIndex((r) => r.id === record.id);
      if (idx === -1) {
        return [record, ...prev];
      }
      const next = [...prev];
      next[idx] = record;
      return next;
    });
  }, []);

  const removeLocal = useCallback((id: string) => {
    setRecords((prev) => prev.filter((r) => r.id !== id));
  }, []);

  // WhatsApp-style automatic infinite scroll via IntersectionObserver
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !enabled || loading || !hasMore) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          void loadMore();
        }
      },
      {
        root: null,
        rootMargin: '320px 0px',
        threshold: 0,
      }
    );

    observer.observe(el);
    return () => observer.disconnect();
  }, [enabled, loading, loadingMore, hasMore, records.length, loadMore]);

  return {
    records,
    loading,
    loadingMore,
    hasMore,
    error,
    totalCount,
    activeCount,
    loadedRawCount,
    loadMore,
    refresh,
    refreshCounts,
    upsertLocal,
    removeLocal,
    sentinelRef,
  };
}
