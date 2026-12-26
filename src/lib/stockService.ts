import {
  collection,
  doc,
  runTransaction,
  serverTimestamp,
  writeBatch,
} from './awsDbClient.ts';
import type {
  ItemMasterRecord,
  OrderLineItem,
  OrderSeries,
  StockBalanceRecord,
  StockItemRecord,
} from '../types.ts';
import { buildAuditPayload, createUniqueAuditLogId } from './audit.ts';
import { db } from './firebase.ts';
import type { ParsedGradeStockRow, ParsedStockImportRow } from './stockImport.ts';
import {
  getEffectiveStockItemName,
  makeStockItemKey,
  normalizeStockItemName,
  sanitizeCode,
  sanitizeString,
  todayIsoDate,
} from './validation.ts';

export const DEFAULT_LOW_STOCK_THRESHOLD = 5;

export type StockHealthLevel = 'green' | 'yellow' | 'red';

export interface StockActor {
  uid: string;
  email: string;
  displayName: string;
}

export interface StockCalculationResult {
  physicalStock: number;
  totalReserved: number;
  effectivePrevReserved: number;
  availableStock: number;
  currentOrderQty: number;
  projectedStock: number;
  level: StockHealthLevel;
  label: string;
}

export function roundQty(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 1000) / 1000;
}

export function formatStockQty(value: number): string {
  const rounded = roundQty(value);
  return rounded.toLocaleString(undefined, {
    maximumFractionDigits: 3,
  });
}

export function calculateStockMetrics(params: {
  physicalStock: number;
  totalReserved?: number;
  currentOrderQty: number;
  ownExistingReservedQty?: number;
  lowStockThreshold?: number;
}): StockCalculationResult {
  const physicalStock = roundQty(Math.max(0, params.physicalStock || 0));
  const currentOrderQty = roundQty(Math.max(0, params.currentOrderQty || 0));
  const threshold = Math.max(0, params.lowStockThreshold ?? DEFAULT_LOW_STOCK_THRESHOLD);

  // Stock reservation is disabled — available stock always equals physical stock
  const availableStock = physicalStock;
  const projectedStock = roundQty(availableStock - currentOrderQty);

  let level: StockHealthLevel;
  let label: string;
  if (availableStock <= 0) {
    level = 'red';
    label = 'Out of Stock';
  } else if (currentOrderQty > availableStock) {
    level = 'yellow';
    label = 'Exceeds Stock';
  } else if (availableStock <= threshold) {
    level = 'yellow';
    label = 'Low Stock';
  } else {
    level = 'green';
    label = 'In Stock';
  }

  return {
    physicalStock,
    totalReserved: 0,
    effectivePrevReserved: 0,
    availableStock,
    currentOrderQty,
    projectedStock,
    level,
    label,
  };
}

function aggregateLinesByItemCode(
  lines: Pick<OrderLineItem, 'itemCode' | 'itemName' | 'quantity'>[]
): Map<string, { itemCode: string; itemName: string; quantity: number }> {
  const map = new Map<string, { itemCode: string; itemName: string; quantity: number }>();
  for (const line of lines) {
    const code = sanitizeCode(line.itemCode || '').slice(0, 40);
    if (!code || code.length < 2) continue;
    const qty = roundQty(Math.max(0, Number(line.quantity) || 0));
    const name = sanitizeString(line.itemName || code, 200) || code;
    const prev = map.get(code);
    if (prev) {
      prev.quantity = roundQty(prev.quantity + qty);
      if (!prev.itemName && name) prev.itemName = name;
    } else {
      map.set(code, { itemCode: code, itemName: name, quantity: qty });
    }
  }
  return map;
}

function chunkArray<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}

function buildStockLinkMap(
  itemsCatalog?: Pick<ItemMasterRecord, 'itemCode' | 'stockItemName' | 'itemName' | 'description'>[]
): Map<string, { stockKey: string; stockItemName: string }> {
  const map = new Map<string, { stockKey: string; stockItemName: string }>();
  if (!itemsCatalog) return map;
  for (const item of itemsCatalog) {
    const rawName = getEffectiveStockItemName(item);
    if (!rawName) continue;
    const stockKey = makeStockItemKey(rawName);
    if (!stockKey) continue;
    const code = sanitizeCode(item.itemCode).slice(0, 40);
    if (code) {
      map.set(code, { stockKey, stockItemName: sanitizeString(rawName, 200) });
    }
  }
  return map;
}

/**
 * Deducts physical stock when an order is dispatched without creating or updating stock reservations.
 */
export async function dispatchOrderStock(params: {
  orderId: string;
  orderNumber: string;
  customerCode: string;
  customerName: string;
  orderDate?: string;
  lines: Pick<OrderLineItem, 'itemCode' | 'itemName' | 'quantity'>[];
  itemsCatalog?: Pick<ItemMasterRecord, 'itemCode' | 'stockItemName' | 'itemName' | 'description'>[];
  actor: StockActor;
}): Promise<{ dispatchedItems: number }> {
  const { orderId, orderNumber, customerName, lines, itemsCatalog, actor } = params;
  const aggregated = aggregateLinesByItemCode(lines);
  const allCodes = Array.from(aggregated.keys());
  if (allCodes.length === 0) return { dispatchedItems: 0 };

  const stockLinkMap = buildStockLinkMap(itemsCatalog);
  const safeCustomerName = sanitizeString(customerName || 'Customer', 120) || 'Customer';
  const safeOrderNumber = sanitizeString(orderNumber || orderId, 32) || orderId.slice(0, 32);

  let dispatchedItems = 0;

  for (const chunk of chunkArray(allCodes, 10)) {
    await runTransaction(db, async (tx) => {
      const reads = await Promise.all(
        chunk.map(async (itemCode) => {
          const balRef = doc(db, 'stockBalances', itemCode);
          const balSnap = await tx.get(balRef);
          return { itemCode, balRef, balSnap };
        })
      );

      const uniqueStockKeys = new Set<string>();
      for (const { itemCode } of reads) {
        const link = stockLinkMap.get(itemCode);
        if (link?.stockKey) uniqueStockKeys.add(link.stockKey);
      }

      const stockItemSnaps = new Map<
        string,
        { ref: ReturnType<typeof doc>; data: Omit<StockItemRecord, 'id'> }
      >();
      if (uniqueStockKeys.size > 0) {
        await Promise.all(
          Array.from(uniqueStockKeys).map(async (stockKey) => {
            const sRef = doc(db, 'stockItems', stockKey);
            const sSnap = await tx.get(sRef);
            if (sSnap.exists()) {
              stockItemSnaps.set(stockKey, {
                ref: sRef,
                data: sSnap.data() as Omit<StockItemRecord, 'id'>,
              });
            }
          })
        );
      }

      const stockItemDispatch = new Map<string, number>();

      for (const { itemCode, balRef, balSnap } of reads) {
        const lineAgg = aggregated.get(itemCode);
        if (!lineAgg || lineAgg.quantity <= 0) continue;

        const balData = balSnap.exists()
          ? (balSnap.data() as Omit<StockBalanceRecord, 'id'>)
          : null;

        const prevPhysical = balData ? roundQty(balData.physicalStock) : 0;
        const qtyToDispatch = roundQty(lineAgg.quantity);
        const newPhysical = roundQty(Math.max(0, prevPhysical - qtyToDispatch));
        const physicalDelta = roundQty(newPhysical - prevPhysical);
        const itemName =
          sanitizeString(lineAgg.itemName || balData?.itemName || itemCode, 200) || itemCode;

        if (balSnap.exists()) {
          tx.update(balRef, {
            itemName,
            physicalStock: newPhysical,
            reservedQuantity: 0,
            availableStock: newPhysical,
            lastUpdatedDate: todayIsoDate(),
            updatedBy: actor.uid,
            updatedByEmail: actor.email,
            updatedAt: serverTimestamp(),
          });
        } else {
          tx.set(balRef, {
            itemCode,
            itemName,
            physicalStock: newPhysical,
            reservedQuantity: 0,
            availableStock: newPhysical,
            lowStockThreshold: DEFAULT_LOW_STOCK_THRESHOLD,
            lastUpdatedDate: todayIsoDate(),
            updatedBy: actor.uid,
            updatedByEmail: actor.email,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }

        const link = stockLinkMap.get(itemCode);
        if (link?.stockKey && stockItemSnaps.has(link.stockKey)) {
          stockItemDispatch.set(
            link.stockKey,
            roundQty((stockItemDispatch.get(link.stockKey) || 0) + qtyToDispatch)
          );
        }

        const movRef = doc(collection(db, 'stockMovements'));
        tx.set(movRef, {
          movementType: 'order_dispatched',
          itemCode,
          itemName,
          previousPhysicalStock: prevPhysical,
          newPhysicalStock: newPhysical,
          physicalDelta,
          previousReservedQuantity: 0,
          newReservedQuantity: 0,
          reservedDelta: 0,
          previousAvailableStock: prevPhysical,
          newAvailableStock: newPhysical,
          referenceType: 'order',
          referenceId: orderId,
          orderNumber: safeOrderNumber,
          customerName: safeCustomerName,
          reason: `Dispatched ${qtyToDispatch} unit(s) for ${safeOrderNumber}`,
          actorUid: actor.uid,
          actorName: sanitizeString(actor.displayName || '', 100),
          actorEmail: actor.email,
          createdAt: serverTimestamp(),
        });

        dispatchedItems += 1;
      }

      for (const [stockKey, dispatchQty] of stockItemDispatch.entries()) {
        const entry = stockItemSnaps.get(stockKey);
        if (!entry) continue;
        const nextStock = roundQty(Math.max(0, entry.data.stockQty - dispatchQty));
        tx.update(entry.ref, {
          stockQty: nextStock,
          reservedQty: 0,
          availableQty: nextStock,
          updatedBy: actor.uid,
          updatedByEmail: actor.email,
          updatedAt: serverTimestamp(),
        });
      }
    });
  }

  return { dispatchedItems };
}

/**
 * Manually adjusts physical stock for a single Ultra item with a mandatory audit reason.
 */
export async function applyManualStockAdjustment(params: {
  itemCode: string;
  itemName: string;
  newPhysicalStock: number;
  lowStockThreshold?: number;
  reason: string;
  linkedStockKey?: string;
  actor: StockActor;
}): Promise<{ previousPhysical: number; newPhysical: number; newAvailable: number }> {
  const cleanCode = sanitizeCode(params.itemCode).slice(0, 40);
  const cleanReason = sanitizeString(params.reason, 500);
  if (!cleanCode) {
    throw new Error('Valid Item Code is required.');
  }
  if (!cleanReason || cleanReason.length < 3) {
    throw new Error('A mandatory adjustment reason (at least 3 characters) is required.');
  }
  if (!Number.isFinite(params.newPhysicalStock) || params.newPhysicalStock < 0) {
    throw new Error('Physical Stock Quantity must be 0 or greater.');
  }

  const targetPhysical = roundQty(params.newPhysicalStock);
  const targetThreshold =
    typeof params.lowStockThreshold === 'number' && Number.isFinite(params.lowStockThreshold)
      ? Math.max(0, roundQty(params.lowStockThreshold))
      : undefined;
  const itemName = sanitizeString(params.itemName || cleanCode, 200) || cleanCode;
  const balRef = doc(db, 'stockBalances', cleanCode);
  const stockItemRef = params.linkedStockKey ? doc(db, 'stockItems', params.linkedStockKey) : null;
  const adjRefId = `ADJ-${Date.now()}`;

  const result = await runTransaction(db, async (tx) => {
    const [snap, stockItemSnap] = await Promise.all([
      tx.get(balRef),
      stockItemRef ? tx.get(stockItemRef) : Promise.resolve(null),
    ]);
    const existing = snap.exists() ? (snap.data() as Omit<StockBalanceRecord, 'id'>) : null;
    const existingStockItem =
      stockItemSnap && stockItemSnap.exists()
        ? (stockItemSnap.data() as Omit<StockItemRecord, 'id'>)
        : null;
    const prevPhysical = existingStockItem
      ? roundQty(existingStockItem.stockQty)
      : existing
        ? roundQty(existing.physicalStock)
        : 0;
    const prevAvailable = prevPhysical;
    const newAvailable = targetPhysical;
    const physicalDelta = roundQty(targetPhysical - prevPhysical);

    if (snap.exists()) {
      tx.update(balRef, {
        itemName,
        physicalStock: targetPhysical,
        reservedQuantity: 0,
        availableStock: newAvailable,
        ...(targetThreshold !== undefined ? { lowStockThreshold: targetThreshold } : {}),
        lastUpdatedDate: todayIsoDate(),
        updatedBy: params.actor.uid,
        updatedByEmail: params.actor.email,
        updatedAt: serverTimestamp(),
      });
    } else {
      tx.set(balRef, {
        itemCode: cleanCode,
        itemName,
        physicalStock: targetPhysical,
        reservedQuantity: 0,
        availableStock: newAvailable,
        lowStockThreshold: targetThreshold ?? DEFAULT_LOW_STOCK_THRESHOLD,
        lastUpdatedDate: todayIsoDate(),
        updatedBy: params.actor.uid,
        updatedByEmail: params.actor.email,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }

    if (stockItemRef && stockItemSnap && stockItemSnap.exists()) {
      tx.update(stockItemRef, {
        stockQty: targetPhysical,
        reservedQty: 0,
        availableQty: newAvailable,
        stockDate: todayIsoDate(),
        updatedBy: params.actor.uid,
        updatedByEmail: params.actor.email,
        updatedAt: serverTimestamp(),
      });
    }

    const movRef = doc(collection(db, 'stockMovements'));
    tx.set(movRef, {
      movementType: 'manual_adjustment',
      itemCode: cleanCode,
      itemName,
      previousPhysicalStock: prevPhysical,
      newPhysicalStock: targetPhysical,
      physicalDelta,
      previousReservedQuantity: 0,
      newReservedQuantity: 0,
      reservedDelta: 0,
      previousAvailableStock: prevAvailable,
      newAvailableStock: newAvailable,
      referenceType: 'adjustment',
      referenceId: adjRefId,
      reason: cleanReason,
      actorUid: params.actor.uid,
      actorName: sanitizeString(params.actor.displayName || '', 100),
      actorEmail: params.actor.email,
      createdAt: serverTimestamp(),
    });

    tx.set(
      doc(collection(db, 'auditLogs'), createUniqueAuditLogId()),
      buildAuditPayload({
        actorUid: params.actor.uid,
        actorEmail: params.actor.email,
        actorName: params.actor.displayName,
        action: 'STOCK_ADJUSTED',
        targetType: 'stock',
        targetId: cleanCode,
        fieldModified: 'physicalStock',
        previousValue: String(prevPhysical),
        updatedValue: String(targetPhysical),
        summary: `Adjusted stock for ${cleanCode}: ${prevPhysical} → ${targetPhysical} (Reason: ${cleanReason})`,
      })
    );

    return { previousPhysical: prevPhysical, newPhysical: targetPhysical, newAvailable };
  });

  return result;
}

/**
 * Applies validated Excel upload rows atomically per chunk, preserving all reserved order stock
 * and logging every item change to stockMovements and stockUploadHistory.
 */
export async function applyStockExcelUpload(params: {
  rows: ParsedStockImportRow[];
  fileName: string;
  uploadRefNumber: string;
  actor: StockActor;
}): Promise<{
  createdCount: number;
  updatedCount: number;
  unchangedCount: number;
  duplicateCount: number;
  invalidCount: number;
}> {
  const { rows, fileName, uploadRefNumber, actor } = params;
  const actionableRows = rows.filter((r) => r.status === 'create' || r.status === 'update');
  const unchangedCount = rows.filter((r) => r.status === 'unchanged').length;
  const duplicateCount = rows.filter((r) => r.status === 'duplicate').length;
  const invalidCount = rows.filter((r) => r.status === 'error').length;

  let createdCount = 0;
  let updatedCount = 0;

  for (const chunk of chunkArray(actionableRows, 25)) {
    const chunkCounts = await runTransaction(db, async (tx) => {
      let chunkCreated = 0;
      let chunkUpdated = 0;

      const reads = await Promise.all(
        chunk.map(async (row) => {
          const balRef = doc(db, 'stockBalances', row.itemCode);
          const snap = await tx.get(balRef);
          return { row, balRef, snap };
        })
      );

      for (const { row, balRef, snap } of reads) {
        const existing = snap.exists() ? (snap.data() as Omit<StockBalanceRecord, 'id'>) : null;
        const prevPhysical = existing ? roundQty(existing.physicalStock) : 0;
        const newPhysical = roundQty(row.newStock);
        const physicalDelta = roundQty(newPhysical - prevPhysical);
        const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(row.lastUpdatedDate)
          ? row.lastUpdatedDate
          : todayIsoDate();

        if (snap.exists()) {
          tx.update(balRef, {
            itemName: row.itemName,
            physicalStock: newPhysical,
            reservedQuantity: 0,
            availableStock: newPhysical,
            lastUpdatedDate: safeDate,
            updatedBy: actor.uid,
            updatedByEmail: actor.email,
            updatedAt: serverTimestamp(),
          });
          chunkUpdated += 1;
        } else {
          tx.set(balRef, {
            itemCode: row.itemCode,
            itemName: row.itemName,
            physicalStock: newPhysical,
            reservedQuantity: 0,
            availableStock: newPhysical,
            lowStockThreshold: DEFAULT_LOW_STOCK_THRESHOLD,
            lastUpdatedDate: safeDate,
            updatedBy: actor.uid,
            updatedByEmail: actor.email,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          chunkCreated += 1;
        }

        const movRef = doc(collection(db, 'stockMovements'));
        tx.set(movRef, {
          movementType: 'excel_upload',
          itemCode: row.itemCode,
          itemName: row.itemName,
          previousPhysicalStock: prevPhysical,
          newPhysicalStock: newPhysical,
          physicalDelta,
          previousReservedQuantity: 0,
          newReservedQuantity: 0,
          reservedDelta: 0,
          previousAvailableStock: prevPhysical,
          newAvailableStock: newPhysical,
          referenceType: 'upload',
          referenceId: uploadRefNumber,
          reason: `Excel Upload ${uploadRefNumber} (${fileName})`,
          actorUid: actor.uid,
          actorName: sanitizeString(actor.displayName || '', 100),
          actorEmail: actor.email,
          createdAt: serverTimestamp(),
        });
      }

      return { chunkCreated, chunkUpdated };
    });

    createdCount += chunkCounts.chunkCreated;
    updatedCount += chunkCounts.chunkUpdated;
  }

  const totalApplied = createdCount + updatedCount;
  const historyStatus: 'completed' | 'partial' | 'failed' =
    totalApplied === 0 && (invalidCount > 0 || duplicateCount > 0)
      ? 'failed'
      : invalidCount > 0 || duplicateCount > 0
        ? 'partial'
        : 'completed';

  const historyRef = doc(collection(db, 'stockUploadHistory'));
  const batch = writeBatch(db);
  batch.set(historyRef, {
    uploadRefNumber,
    fileName: sanitizeString(fileName, 200) || 'stock_upload.xlsx',
    uploadedByUid: actor.uid,
    uploadedByName: sanitizeString(actor.displayName || actor.email, 100) || actor.email,
    uploadedByEmail: actor.email,
    totalUploaded: rows.length,
    createdCount,
    updatedCount,
    unchangedCount,
    duplicateCount,
    invalidCount,
    status: historyStatus,
    notes: `${createdCount} new, ${updatedCount} updated, ${unchangedCount} unchanged, ${duplicateCount} duplicate, ${invalidCount} invalid.`,
    createdAt: serverTimestamp(),
  });
  batch.set(
    doc(collection(db, 'auditLogs'), createUniqueAuditLogId()),
    buildAuditPayload({
      actorUid: actor.uid,
      actorEmail: actor.email,
      actorName: actor.displayName,
      action: 'STOCK_UPLOADED',
      targetType: 'stock',
      targetId: uploadRefNumber,
      summary: `Stock Excel upload ${uploadRefNumber} (${fileName}): ${createdCount} added, ${updatedCount} updated, ${invalidCount + duplicateCount} skipped/errors`,
    })
  );
  await batch.commit();

  return {
    createdCount,
    updatedCount,
    unchangedCount,
    duplicateCount,
    invalidCount,
  };
}

/**
 * Applies a validated PR or NB Stock Update Excel upload to `stockItems/{stockKey}`
 * strictly for the selected grade. Preserves all existing reservations, sets missing
 * items for that grade to 0, skips wrong-grade / duplicate / negative rows, and logs
 * upload history and audit trail.
 */
export async function applyGradeStockUpload(params: {
  grade: OrderSeries;
  stockDate: string;
  rows: ParsedGradeStockRow[];
  omittedNotInMasterCount?: number;
  fileName: string;
  uploadRefNumber: string;
  actor: StockActor;
}): Promise<{
  createdCount: number;
  updatedCount: number;
  missingZeroedCount: number;
  pendingVerificationCount: number;
  omittedNotInMasterCount: number;
  wrongGradeSkippedCount: number;
  duplicateCount: number;
  invalidCount: number;
}> {
  const {
    grade,
    stockDate,
    rows,
    omittedNotInMasterCount = 0,
    fileName,
    uploadRefNumber,
    actor,
  } = params;
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(stockDate) ? stockDate : todayIsoDate();

  // Only include stock items that exist in Item Master — omit non-master items completely
  const actionableRows = rows.filter(
    (r) =>
      r.verificationStatus === 'verified' &&
      Boolean(r.linkedItemCode) &&
      (r.status === 'update' || r.status === 'new' || r.status === 'missing_zero')
  );
  const wrongGradeSkippedCount = rows.filter((r) => r.status === 'wrong_grade_skip').length;
  const duplicateCount = rows.filter((r) => r.status === 'duplicate').length;
  const invalidCount = rows.filter((r) => r.status === 'negative' || r.status === 'error').length;

  let createdCount = 0;
  let updatedCount = 0;
  let missingZeroedCount = 0;
  const pendingVerificationCount = 0;

  for (const chunk of chunkArray(actionableRows, 25)) {
    await runTransaction(db, async (tx) => {
      const reads = await Promise.all(
        chunk.map(async (row) => {
          const ref = doc(db, 'stockItems', row.stockKey);
          const snap = await tx.get(ref);
          return { row, ref, snap };
        })
      );

      for (const { row, ref, snap } of reads) {
        const existing = snap.exists() ? (snap.data() as Omit<StockItemRecord, 'id'>) : null;
        // Double-safety guard: never overwrite an existing verified opposite-grade item
        if (existing && existing.verificationStatus === 'verified' && existing.grade !== grade) {
          continue;
        }

        const nextQty = row.status === 'missing_zero' ? 0 : roundQty(Math.max(0, row.newQty));
        const normName = row.normalizedName || normalizeStockItemName(row.itemName);
        const safeName = sanitizeString(row.itemName, 200) || normName;

        if (snap.exists()) {
          tx.update(ref, {
            itemName: safeName,
            grade,
            linkedItemCode: sanitizeString(row.linkedItemCode || '', 40),
            verificationStatus: row.verificationStatus,
            stockQty: nextQty,
            reservedQty: 0,
            availableQty: nextQty,
            unit: sanitizeString(row.unit || existing?.unit || '', 40),
            weightKg: row.status === 'missing_zero' ? 0 : roundQty(Math.max(0, row.weightKg || 0)),
            stockDate: safeDate,
            lastUploadRef: sanitizeString(uploadRefNumber, 48),
            updatedBy: actor.uid,
            updatedByEmail: actor.email,
            updatedAt: serverTimestamp(),
          });
          if (row.status === 'missing_zero') missingZeroedCount += 1;
          else updatedCount += 1;
        } else if (row.status !== 'missing_zero') {
          tx.set(ref, {
            stockKey: row.stockKey,
            normalizedName: normName,
            itemName: safeName,
            grade,
            linkedItemCode: sanitizeString(row.linkedItemCode || '', 40),
            verificationStatus: 'verified',
            stockQty: nextQty,
            reservedQty: 0,
            availableQty: nextQty,
            unit: sanitizeString(row.unit || '', 40),
            weightKg: roundQty(Math.max(0, row.weightKg || 0)),
            stockDate: safeDate,
            lastUploadRef: sanitizeString(uploadRefNumber, 48),
            updatedBy: actor.uid,
            updatedByEmail: actor.email,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          createdCount += 1;
        }
      }
    });
  }

  const totalInFile = rows.filter((r) => r.rowNumber > 0).length;
  const totalApplied = createdCount + updatedCount + missingZeroedCount;
  const hasSkipsOrErrors = wrongGradeSkippedCount > 0 || duplicateCount > 0 || invalidCount > 0;
  const historyStatus: 'completed' | 'partial' | 'failed' =
    totalApplied === 0 && hasSkipsOrErrors
      ? 'failed'
      : hasSkipsOrErrors
        ? 'partial'
        : 'completed';

  const historyRef = doc(collection(db, 'stockUploadHistory'));
  const batch = writeBatch(db);
  batch.set(historyRef, {
    uploadRefNumber,
    fileName: sanitizeString(fileName, 200) || `${grade}_stock_upload.xlsx`,
    grade,
    stockDate: safeDate,
    uploadedByUid: actor.uid,
    uploadedByName: sanitizeString(actor.displayName || actor.email, 100) || actor.email,
    uploadedByEmail: actor.email,
    totalUploaded: totalInFile,
    createdCount,
    updatedCount,
    unchangedCount: 0,
    missingZeroedCount,
    pendingVerificationCount,
    wrongGradeSkippedCount,
    duplicateCount,
    invalidCount,
    status: historyStatus,
    notes: `${grade} Stock (As On ${safeDate}): ${updatedCount} updated, ${createdCount} new, ${missingZeroedCount} set to 0, ${omittedNotInMasterCount} non-master omitted, ${wrongGradeSkippedCount} wrong-grade skipped, ${duplicateCount} duplicate, ${invalidCount} invalid/negative.`.slice(0, 500),
    createdAt: serverTimestamp(),
  });
  batch.set(
    doc(collection(db, 'auditLogs'), createUniqueAuditLogId()),
    buildAuditPayload({
      actorUid: actor.uid,
      actorEmail: actor.email,
      actorName: actor.displayName,
      action: 'STOCK_UPLOADED',
      targetType: 'stock',
      targetId: uploadRefNumber,
      summary: `${grade} Stock Upload ${uploadRefNumber} (${fileName}, As On ${safeDate}): ${updatedCount} updated, ${createdCount} new, ${missingZeroedCount} zeroed, ${omittedNotInMasterCount} non-master omitted, ${wrongGradeSkippedCount} wrong-grade skipped.`,
    })
  );
  await batch.commit();

  return {
    createdCount,
    updatedCount,
    missingZeroedCount,
    pendingVerificationCount,
    omittedNotInMasterCount,
    wrongGradeSkippedCount,
    duplicateCount,
    invalidCount,
  };
}
