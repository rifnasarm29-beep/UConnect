import {
  FIELD_LIMITS,
  type ItemCodeConversionRecord,
  type ItemMasterRecord,
  type ItemSeries,
  type OrderCategory,
  type OrderLineItem,
  type OrderPriority,
  type OrderSeries,
  type OrderStatus,
  type WeightUnit,
} from '../types.ts';

export interface OrderHeaderInput {
  orderNumber: string;
  series: OrderSeries;
  orderDate: string;
  deliveryDate: string;
  customerCode: string;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  shippingAddress: string;
  salesExecutiveId: string;
  salesExecutiveName: string;
  narration: string;
  category: string;
  status: OrderStatus;
  priority: OrderPriority;
  notes: string;
  assignedTo: string;
  assignedStaffName?: string;
  specialTag?: string;
  convertShortStockToPr?: boolean;
  discountPercentage: number;
}

export function sanitizeString(value: string, maxLength: number): string {
  return value.trim().slice(0, maxLength);
}

export function sanitizeCode(value: string): string {
  return value
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .slice(0, FIELD_LIMITS.codeMax);
}

/**
 * Normalizes a company-specific item code (Ultra, Alumex, Swisstek) for
 * storage and display while preserving meaningful spaces and hyphens
 * (e.g. "80S-2001 BLK 21 NB" or "SW-8012 BLK 21 NB").
 */
export function sanitizeCompanyCode(value: string | undefined | null): string {
  return String(value ?? '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .slice(0, 60);
}

/**
 * Canonical comparison key for case-insensitive, whitespace-collapsed matching.
 */
export function normalizeMatchCode(value: string | undefined | null): string {
  return String(value ?? '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, ' ');
}

/**
 * Canonical Stock Item Name key: ignores capitalization and extra spaces ONLY.
 * Never fuzzy-matches or strips punctuation.
 */
export function normalizeStockItemName(value: string | undefined | null): string {
  return String(value ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toUpperCase();
}

/**
 * Candidate normalized names linking an Item Master record to PR/NB stock.
 * Uses explicit `stockItemName` when set and also includes `itemName` (falling
 * back to `description` only when both are blank). Exact match only — ignores
 * capitalization and extra spaces, never fuzzy-matches.
 */
export function getItemStockMatchNames(
  item?: { stockItemName?: string; itemName?: string; description?: string } | null
): string[] {
  if (!item) return [];
  const out: string[] = [];
  const add = (val: string | undefined | null) => {
    const norm = normalizeStockItemName(val);
    if (norm && !out.includes(norm)) out.push(norm);
  };
  add(item.stockItemName);
  add(item.itemName);
  if (out.length === 0) {
    add(item.description);
  }
  return out;
}

export function getEffectiveStockItemName(
  item?: { stockItemName?: string; itemName?: string; description?: string } | null
): string {
  if (!item) return '';
  return String(item.stockItemName || item.itemName || item.description || '')
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * Deterministic Firestore-safe document ID (^[A-Z0-9_]+$, max 64 chars)
 * derived strictly from the normalized Stock Item Name.
 */
export function makeStockItemKey(value: string | undefined | null): string {
  const norm = normalizeStockItemName(value);
  if (!norm) return '';
  // Two independent 32-bit FNV-1a-style hashes to virtually eliminate collisions
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < norm.length; i++) {
    const code = norm.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code + i * 31;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  const slug = norm
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 36);
  const hash1 = h1.toString(16).toUpperCase().padStart(8, '0');
  const hash2 = h2.toString(16).toUpperCase().padStart(8, '0');
  return slug ? `SI_${slug}_${hash1}${hash2}`.slice(0, 64) : `SI_${hash1}${hash2}`;
}

/**
 * Ensures Alumex Code and Swisstek Code are not duplicated across different
 * Item Master records and do not collide with any other item's primary Item Code.
 */
export function validateUniqueCompanyCodes(
  candidate: {
    itemCode: string;
    alumexCode?: string;
    swisstekCode?: string;
  },
  existingItems: Pick<ItemMasterRecord, 'itemCode' | 'alumexCode' | 'swisstekCode'>[]
): string | null {
  const selfKey = normalizeMatchCode(candidate.itemCode);
  const alumex = normalizeMatchCode(candidate.alumexCode);
  const swisstek = normalizeMatchCode(candidate.swisstekCode);

  if (!alumex && !swisstek) return null;

  if (alumex && swisstek && alumex === swisstek) {
    return `Alumex Code and Swisstek Code cannot be identical ("${candidate.alumexCode}").`;
  }

  for (const item of existingItems) {
    const itemKey = normalizeMatchCode(item.itemCode);
    if (itemKey === selfKey) continue;

    const itemAlumex = normalizeMatchCode(item.alumexCode);
    const itemSwisstek = normalizeMatchCode(item.swisstekCode);

    if (alumex) {
      if (alumex === itemAlumex || alumex === itemSwisstek || alumex === itemKey) {
        return `Alumex Code "${candidate.alumexCode}" is already assigned to Ultra item "${item.itemCode}". Each alternative code must map to only one Ultra item.`;
      }
    }
    if (swisstek) {
      if (swisstek === itemSwisstek || swisstek === itemAlumex || swisstek === itemKey) {
        return `Swisstek Code "${candidate.swisstekCode}" is already assigned to Ultra item "${item.itemCode}". Each alternative code must map to only one Ultra item.`;
      }
    }
  }
  return null;
}

export function todayIsoDate(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function formatSeriesNumber(series: OrderSeries, seq: number, year = new Date().getFullYear()): string {
  return `${series}-${year}-${String(seq).padStart(4, '0')}`;
}

export function generateDraftOrderNumber(series: OrderSeries): string {
  const rand = Math.random()
    .toString(36)
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 5)
    .padEnd(5, 'X');
  return `DRAFT-${series}-${rand}`;
}

export function validateUserOnboarding(input: {
  displayName: string;
  department: string;
  phone: string;
}): string | null {
  const displayName = input.displayName.trim();
  const department = input.department.trim();
  const phone = input.phone.trim();

  if (displayName.length < FIELD_LIMITS.displayNameMin || displayName.length > FIELD_LIMITS.displayNameMax) {
    return `Full name must be between ${FIELD_LIMITS.displayNameMin} and ${FIELD_LIMITS.displayNameMax} characters.`;
  }
  if (department.length < FIELD_LIMITS.departmentMin || department.length > FIELD_LIMITS.departmentMax) {
    return `Department must be between ${FIELD_LIMITS.departmentMin} and ${FIELD_LIMITS.departmentMax} characters.`;
  }
  if (phone.length > FIELD_LIMITS.phoneMax) {
    return `Phone number must be at most ${FIELD_LIMITS.phoneMax} characters.`;
  }
  return null;
}

export function validateAndSanitizeItemMaster(input: {
  itemCode: string;
  itemName?: string;
  description: string;
  unitWeight: number;
  weightUnit: WeightUnit;
  category: OrderCategory;
  itemSeries?: ItemSeries;
  productType?: string;
  colour?: string;
  lengthSize?: string;
  unitOfMeasurement?: string;
  alumexCode?: string;
  swisstekCode?: string;
  stockItemName?: string;
  isActive: boolean;
}) {
  const itemCode = sanitizeCode(input.itemCode);
  const itemName = sanitizeString(input.itemName || '', 120);
  const description = sanitizeString(input.description, FIELD_LIMITS.itemSummaryMax);
  const unitWeight = Number(Number(input.unitWeight).toFixed(4));
  const category = sanitizeString(input.category, 60) as OrderCategory;
  const rawSeries = (input.itemSeries || '').trim().toUpperCase();
  const itemSeries: ItemSeries = rawSeries === 'PR' || rawSeries === 'NB' ? rawSeries : '';
  const productType = sanitizeString(input.productType || '', 80);
  const colour = sanitizeString(input.colour || '', 60);
  const lengthSize = sanitizeString(input.lengthSize || '', 60);
  const unitOfMeasurement = sanitizeString(input.unitOfMeasurement || '', 40);
  const alumexCode = sanitizeCompanyCode(input.alumexCode);
  const swisstekCode = sanitizeCompanyCode(input.swisstekCode);
  const stockItemName = sanitizeString((input.stockItemName || '').replace(/\s+/g, ' '), 200);

  let error: string | null = null;
  if (itemCode.length < FIELD_LIMITS.codeMin || !/^[A-Z0-9_-]+$/.test(itemCode)) {
    error = 'Item code must be 2–40 uppercase letters, numbers, hyphens, or underscores.';
  } else if (description.length < FIELD_LIMITS.itemSummaryMin) {
    error = 'Item description must be at least 2 characters.';
  } else if (Number.isNaN(unitWeight) || !Number.isFinite(unitWeight) || unitWeight < 0 || unitWeight > 100000) {
    error = 'Master unit weight must be a valid number between 0 and 100,000.';
  } else if (rawSeries !== '' && rawSeries !== 'PR' && rawSeries !== 'NB') {
    error = 'Order series classification must be PR, NB, or left unclassified.';
  } else if (alumexCode && swisstekCode && alumexCode === swisstekCode) {
    error = `Alumex Code and Swisstek Code cannot be identical ("${alumexCode}").`;
  }

  return {
    error,
    sanitized: {
      itemCode,
      itemName,
      description,
      unitWeight,
      weightUnit: input.weightUnit,
      category,
      itemSeries,
      productType,
      colour,
      lengthSize,
      unitOfMeasurement,
      alumexCode,
      swisstekCode,
      stockItemName,
      isActive: Boolean(input.isActive),
    },
  };
}

export function validateOrderLineSeriesMatch(
  series: OrderSeries,
  lines: Pick<OrderLineItem, 'lineNumber' | 'itemCode'>[],
  itemsCatalog: Pick<ItemMasterRecord, 'itemCode' | 'isActive' | 'itemSeries'>[],
  skipCodes?: Set<string>
): string | null {
  if (series !== 'PR' && series !== 'NB') {
    return 'Sales Order series must be either PR or NB.';
  }
  const byCode = new Map(
    itemsCatalog.map((item) => [item.itemCode.trim().toUpperCase(), item])
  );
  for (const line of lines) {
    const code = line.itemCode.trim().toUpperCase();
    if (!code) continue;
    if (skipCodes && skipCodes.has(code)) continue;
    const masterItem = byCode.get(code);
    if (!masterItem) {
      return `Line #${line.lineNumber}: Item "${code}" does not exist in Item Master.`;
    }
    if (!masterItem.isActive) {
      return `Line #${line.lineNumber}: Item "${code}" is inactive and cannot be added to a new Sales Order.`;
    }
    const itemSeriesNorm = String(masterItem.itemSeries || '').trim().toUpperCase();
    if (itemSeriesNorm !== 'PR' && itemSeriesNorm !== 'NB') {
      return `Line #${line.lineNumber}: Item "${code}" is unclassified in Item Master. Please classify it as PR or NB before ordering.`;
    }
    if (itemSeriesNorm !== series) {
      return `Line #${line.lineNumber}: Item "${code}" belongs to the ${itemSeriesNorm} series and cannot be used in a ${series} Sales Order.`;
    }
  }
  return null;
}

export interface ConversionFieldDiff {
  field: string;
  previousValue: string;
  updatedValue: string;
}

export function validateAndSanitizeConversion(
  input: {
    otherItemCode: string;
    otherItemDescription?: string;
    ultraItemCode: string;
    isActive: boolean;
  },
  itemsCatalog: Pick<ItemMasterRecord, 'itemCode' | 'itemName' | 'description' | 'itemSeries' | 'isActive'>[]
) {
  const otherItemCode = sanitizeCode(input.otherItemCode);
  const otherItemDescription = sanitizeString(input.otherItemDescription || '', 200);
  const ultraItemCode = sanitizeCode(input.ultraItemCode);

  const byCode = new Map(
    itemsCatalog.map((item) => [item.itemCode.trim().toUpperCase(), item])
  );
  const matchedUltra = ultraItemCode ? byCode.get(ultraItemCode) : undefined;

  let error: string | null = null;
  if (!otherItemCode || otherItemCode.length < 1 || !/^[A-Z0-9_-]+$/.test(otherItemCode)) {
    error = 'Other Item Code must be 1–40 uppercase letters, numbers, hyphens, or underscores.';
  } else if (!ultraItemCode || ultraItemCode.length < FIELD_LIMITS.codeMin || !/^[A-Z0-9_-]+$/.test(ultraItemCode)) {
    error = 'Ultra Item Code is required and must be 2–40 uppercase alphanumeric characters.';
  } else if (!matchedUltra) {
    error = `Ultra Item Code "${ultraItemCode}" does not exist in Item Master.`;
  }

  const ultraItemName = sanitizeString(
    matchedUltra?.itemName || matchedUltra?.description || ultraItemCode,
    200
  );
  const itemSeries: ItemSeries =
    matchedUltra?.itemSeries === 'PR' || matchedUltra?.itemSeries === 'NB'
      ? matchedUltra.itemSeries
      : '';

  return {
    error,
    matchedUltra: matchedUltra || null,
    sanitized: {
      otherItemCode,
      otherItemDescription,
      ultraItemCode,
      ultraItemName,
      itemSeries,
      isActive: Boolean(input.isActive),
    },
  };
}

export function diffConversionFields(
  prev: {
    otherItemDescription: string;
    ultraItemCode: string;
    ultraItemName: string;
    itemSeries: ItemSeries;
    isActive: boolean;
  },
  next: {
    otherItemDescription: string;
    ultraItemCode: string;
    ultraItemName: string;
    itemSeries: ItemSeries;
    isActive: boolean;
  }
): ConversionFieldDiff[] {
  const diffs: ConversionFieldDiff[] = [];
  const checks: [string, string, string][] = [
    ['Other Item Description', prev.otherItemDescription || '', next.otherItemDescription || ''],
    ['Ultra Item Code', prev.ultraItemCode || '', next.ultraItemCode || ''],
    ['Ultra Item Name', prev.ultraItemName || '', next.ultraItemName || ''],
    ['Item Series', prev.itemSeries || 'Unclassified', next.itemSeries || 'Unclassified'],
    ['Status', prev.isActive ? 'Active' : 'Inactive', next.isActive ? 'Active' : 'Inactive'],
  ];
  for (const [field, previousValue, updatedValue] of checks) {
    if (previousValue !== updatedValue) {
      diffs.push({
        field,
        previousValue: previousValue || '—',
        updatedValue: updatedValue || '—',
      });
    }
  }
  return diffs;
}

export type ResolveItemCodeResult =
  | {
      ok: true;
      matchedVia: 'direct' | 'alumex' | 'swisstek' | 'conversion';
      matchedCode?: string;
      item: ItemMasterRecord;
      sourceOtherItemCode?: string;
      conversion?: ItemCodeConversionRecord;
    }
  | {
      ok: false;
      error: string;
    };

export interface CompanyCodeMatch {
  item: ItemMasterRecord;
  matchedVia: 'direct' | 'alumex' | 'swisstek' | 'conversion';
  matchedCode: string;
  conversion?: ItemCodeConversionRecord;
}

/**
 * Finds an Item Master record by searching:
 *   1. Primary Ultra Item Code (exact normalized or hyphen-normalized)
 *   2. Alumex Code (case-insensitive, whitespace-collapsed)
 *   3. Swisstek Code (case-insensitive, whitespace-collapsed)
 *   4. Optional legacy Item Code Conversion Master mapping
 */
export function findItemByAnyCompanyCode(params: {
  rawInput: string;
  itemsCatalog: ItemMasterRecord[];
  conversionsCatalog?: ItemCodeConversionRecord[];
  preferredSeries?: OrderSeries | 'ALL';
}): {
  match: CompanyCodeMatch | null;
  inactiveConversion?: boolean;
  missingMappedCode?: string;
} {
  const norm = normalizeMatchCode(params.rawInput);
  if (!norm) return { match: null };
  const sanitized = sanitizeCode(norm);
  const preferred =
    params.preferredSeries && params.preferredSeries !== 'ALL'
      ? params.preferredSeries
      : null;

  // Prefer active items matching preferredSeries when codes/aliases collide across PR & NB
  const orderedCatalog = [...params.itemsCatalog].sort((a, b) => {
    const aSeries = String(a.itemSeries || '').trim().toUpperCase();
    const bSeries = String(b.itemSeries || '').trim().toUpperCase();
    const aRank = (a.isActive ? 0 : 2) + (preferred && aSeries !== preferred ? 1 : 0);
    const bRank = (b.isActive ? 0 : 2) + (preferred && bSeries !== preferred ? 1 : 0);
    return aRank - bRank;
  });

  const itemByCode = new Map<string, ItemMasterRecord>();
  const itemByCodeSan = new Map<string, ItemMasterRecord>();
  const itemByAlumex = new Map<string, ItemMasterRecord>();
  const itemByAlumexSan = new Map<string, ItemMasterRecord>();
  const itemBySwisstek = new Map<string, ItemMasterRecord>();
  const itemBySwisstekSan = new Map<string, ItemMasterRecord>();

  for (const item of orderedCatalog) {
    const uKey = normalizeMatchCode(item.itemCode);
    if (uKey && !itemByCode.has(uKey)) itemByCode.set(uKey, item);
    const uSan = sanitizeCode(item.itemCode);
    if (uSan && !itemByCodeSan.has(uSan)) itemByCodeSan.set(uSan, item);

    const aKey = normalizeMatchCode(item.alumexCode);
    if (aKey && !itemByAlumex.has(aKey)) itemByAlumex.set(aKey, item);
    const aSan = item.alumexCode ? sanitizeCode(item.alumexCode) : '';
    if (aSan && !itemByAlumexSan.has(aSan)) itemByAlumexSan.set(aSan, item);

    const sKey = normalizeMatchCode(item.swisstekCode);
    if (sKey && !itemBySwisstek.has(sKey)) itemBySwisstek.set(sKey, item);
    const sSan = item.swisstekCode ? sanitizeCode(item.swisstekCode) : '';
    if (sSan && !itemBySwisstekSan.has(sSan)) itemBySwisstekSan.set(sSan, item);
  }

  const directItem = itemByCode.get(norm) || itemByCodeSan.get(sanitized);
  if (directItem) {
    return {
      match: {
        item: directItem,
        matchedVia: 'direct',
        matchedCode: directItem.itemCode,
      },
    };
  }

  const alumexItem = itemByAlumex.get(norm) || itemByAlumexSan.get(sanitized);
  if (alumexItem) {
    return {
      match: {
        item: alumexItem,
        matchedVia: 'alumex',
        matchedCode: alumexItem.alumexCode || norm,
      },
    };
  }

  const swisstekItem = itemBySwisstek.get(norm) || itemBySwisstekSan.get(sanitized);
  if (swisstekItem) {
    return {
      match: {
        item: swisstekItem,
        matchedVia: 'swisstek',
        matchedCode: swisstekItem.swisstekCode || norm,
      },
    };
  }

  if (params.conversionsCatalog && params.conversionsCatalog.length > 0) {
    const convByCode = new Map<string, ItemCodeConversionRecord>();
    for (const conv of params.conversionsCatalog) {
      const cKey = normalizeMatchCode(conv.otherItemCode);
      if (cKey && !convByCode.has(cKey)) convByCode.set(cKey, conv);
      const cSan = sanitizeCode(conv.otherItemCode);
      if (cSan && !convByCode.has(cSan)) convByCode.set(cSan, conv);
    }

    const conversion = convByCode.get(norm) || convByCode.get(sanitized);
    if (conversion) {
      if (!conversion.isActive) {
        return { match: null, inactiveConversion: true };
      }
      const mappedCode = normalizeMatchCode(conversion.ultraItemCode);
      const mappedItem = itemByCode.get(mappedCode) || itemByCodeSan.get(sanitizeCode(mappedCode));
      if (!mappedItem) {
        return { match: null, missingMappedCode: mappedCode };
      }
      return {
        match: {
          item: mappedItem,
          matchedVia: 'conversion',
          matchedCode: conversion.otherItemCode,
          conversion,
        },
      };
    }
  }

  return { match: null };
}

/**
 * Resolves a user-entered code in the Sales Order or Conversion Item Code field:
 *   1. Exact match in Ultra Item Master (itemCode, alumexCode, or swisstekCode)
 *   2. Fallback match in Item Code Conversion Master (otherItemCode)
 *   3. Validates active status and optional PR/NB series matching.
 */
export function resolveItemCodeForOrder(params: {
  rawInput: string;
  orderSeries: OrderSeries | 'ALL';
  itemsCatalog: ItemMasterRecord[];
  conversionsCatalog: ItemCodeConversionRecord[];
}): ResolveItemCodeResult {
  const normalized = normalizeMatchCode(params.rawInput);
  if (!normalized) {
    return {
      ok: false,
      error: 'Item code not found in Ultra Item Master or Item Code Conversion Master.',
    };
  }

  const lookup = findItemByAnyCompanyCode({
    rawInput: normalized,
    itemsCatalog: params.itemsCatalog,
    conversionsCatalog: params.conversionsCatalog,
    preferredSeries: params.orderSeries,
  });

  if (lookup.inactiveConversion) {
    return {
      ok: false,
      error: 'This item code conversion is inactive. Please contact Sales Administration.',
    };
  }

  if (lookup.missingMappedCode) {
    return {
      ok: false,
      error: `Mapped Ultra Item Code "${lookup.missingMappedCode}" does not exist in Item Master. Please contact Sales Administration.`,
    };
  }

  if (!lookup.match) {
    return {
      ok: false,
      error: 'Item code not found in Ultra Item Master or Item Code Conversion Master.',
    };
  }

  const { item, matchedVia, matchedCode, conversion } = lookup.match;

  if (!item.isActive) {
    return {
      ok: false,
      error: `Item "${item.itemCode}" is inactive in Item Master and cannot be added to a Sales Order.`,
    };
  }

  const itemSeriesNorm = String(item.itemSeries || '').trim().toUpperCase();
  if (params.orderSeries !== 'ALL') {
    if (itemSeriesNorm !== 'PR' && itemSeriesNorm !== 'NB') {
      return {
        ok: false,
        error: `Item "${item.itemCode}" is unclassified in Item Master. Please classify it as PR or NB before ordering.`,
      };
    }

    if (itemSeriesNorm !== params.orderSeries) {
      const viaLabel =
        matchedVia === 'alumex'
          ? ` (from Alumex "${matchedCode}")`
          : matchedVia === 'swisstek'
            ? ` (from Swisstek "${matchedCode}")`
            : matchedVia === 'conversion'
              ? ` (from "${matchedCode}")`
              : '';
      return {
        ok: false,
        error: `Item "${item.itemCode}"${viaLabel} belongs to the ${itemSeriesNorm} series and cannot be used in a ${params.orderSeries} Sales Order.`,
      };
    }
  }

  return {
    ok: true,
    matchedVia,
    matchedCode,
    item,
    sourceOtherItemCode:
      matchedVia === 'direct' ? undefined : matchedCode,
    conversion,
  };
}

export interface ItemSeriesClassification {
  series: ItemSeries;
  status: 'PR' | 'NB' | 'unclassified' | 'conflict';
  label: 'PR' | 'NB' | 'Unclassified' | 'Review Required';
  source: 'name' | 'code_suffix' | 'conflict' | 'none';
  reason: string;
}

const PR_TOKEN_REGEX = /(?:^|[^a-zA-Z0-9])PR(?:[^a-zA-Z0-9]|$)/i;
const NB_TOKEN_REGEX = /(?:^|[^a-zA-Z0-9])NB(?:[^a-zA-Z0-9]|$)/i;
const CODE_ENDS_PR_REGEX = /-PR$/i;
const CODE_ENDS_NB_REGEX = /-NB$/i;

/**
 * Classifies an item as PR or NB using:
 *   1. Primary rule: distinct case-insensitive PR / NB token in Item Name
 *   2. Secondary fallback: Item Code ending with -PR or -NB (case-insensitive)
 *   3. Conflict handling: flags for manual review if both PR and NB appear in Name
 *      or if Name and Code disagree.
 */
export function classifyItemSeries(
  itemName: string,
  itemCode?: string
): ItemSeriesClassification {
  const name = String(itemName || '').trim();
  const code = String(itemCode || '').trim();

  const nameHasPR = PR_TOKEN_REGEX.test(name);
  const nameHasNB = NB_TOKEN_REGEX.test(name);

  if (nameHasPR && nameHasNB) {
    return {
      series: '',
      status: 'conflict',
      label: 'Review Required',
      source: 'conflict',
      reason: 'Item Name contains both PR and NB identifiers.',
    };
  }

  const nameSeries: 'PR' | 'NB' | '' = nameHasPR ? 'PR' : nameHasNB ? 'NB' : '';
  const codeSeries: 'PR' | 'NB' | '' = CODE_ENDS_PR_REGEX.test(code)
    ? 'PR'
    : CODE_ENDS_NB_REGEX.test(code)
      ? 'NB'
      : '';

  if (nameSeries && codeSeries && nameSeries !== codeSeries) {
    return {
      series: '',
      status: 'conflict',
      label: 'Review Required',
      source: 'conflict',
      reason: `Item Name indicates ${nameSeries} but Item Code ends with -${codeSeries}.`,
    };
  }

  if (nameSeries) {
    return {
      series: nameSeries,
      status: nameSeries,
      label: nameSeries,
      source: 'name',
      reason: `Matched ${nameSeries} in Item Name.`,
    };
  }

  if (codeSeries) {
    return {
      series: codeSeries,
      status: codeSeries,
      label: codeSeries,
      source: 'code_suffix',
      reason: `Matched -${codeSeries} suffix in Item Code.`,
    };
  }

  return {
    series: '',
    status: 'unclassified',
    label: 'Unclassified',
    source: 'none',
    reason: 'No PR or NB identifier found in Item Name or Item Code suffix.',
  };
}

/**
 * Convenience wrapper for name-only callers.
 */
export function classifyItemSeriesFromName(itemName: string): ItemSeriesClassification {
  return classifyItemSeries(itemName, '');
}

export interface ItemFieldDiff {
  field: string;
  previousValue: string;
  updatedValue: string;
}

export function diffItemFields(
  prev: {
    itemName?: string;
    description: string;
    category: string;
    itemSeries?: ItemSeries;
    productType?: string;
    colour?: string;
    lengthSize?: string;
    unitOfMeasurement?: string;
    alumexCode?: string;
    swisstekCode?: string;
    stockItemName?: string;
    unitWeight: number;
    weightUnit: string;
    isActive: boolean;
  },
  next: {
    itemName?: string;
    description: string;
    category: string;
    itemSeries?: ItemSeries;
    productType?: string;
    colour?: string;
    lengthSize?: string;
    unitOfMeasurement?: string;
    alumexCode?: string;
    swisstekCode?: string;
    stockItemName?: string;
    unitWeight: number;
    weightUnit: string;
    isActive: boolean;
  }
): ItemFieldDiff[] {
  const diffs: ItemFieldDiff[] = [];
  const prevWeight = Number(Number(prev.unitWeight || 0).toFixed(4));
  const nextWeight = Number(Number(next.unitWeight || 0).toFixed(4));

  const checks: [string, string, string][] = [
    ['Item Name', prev.itemName || '', next.itemName || ''],
    ['Description', prev.description || '', next.description || ''],
    ['Category', prev.category || '', next.category || ''],
    ['Order Series', prev.itemSeries || 'Unclassified', next.itemSeries || 'Unclassified'],
    ['Product Type', prev.productType || '', next.productType || ''],
    ['Colour', prev.colour || '', next.colour || ''],
    ['Length / Size', prev.lengthSize || '', next.lengthSize || ''],
    ['UOM', prev.unitOfMeasurement || '', next.unitOfMeasurement || ''],
    ['Alumex Code', prev.alumexCode || '', next.alumexCode || ''],
    ['Swisstek Code', prev.swisstekCode || '', next.swisstekCode || ''],
    ['Stock Item Name', prev.stockItemName || '', next.stockItemName || ''],
    ['Weight Unit', prev.weightUnit || '', next.weightUnit || ''],
    ['Active Status', prev.isActive ? 'Active' : 'Inactive', next.isActive ? 'Active' : 'Inactive'],
  ];

  for (const [field, previousValue, updatedValue] of checks) {
    if (previousValue !== updatedValue) {
      diffs.push({
        field,
        previousValue: previousValue || '—',
        updatedValue: updatedValue || '—',
      });
    }
  }

  if (prevWeight !== nextWeight) {
    diffs.push({
      field: 'Item Weight',
      previousValue: String(prevWeight),
      updatedValue: String(nextWeight),
    });
  }

  return diffs;
}

export function normalizeIsoDate(raw: unknown, fallback = todayIsoDate()): string {
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    return raw.toISOString().slice(0, 10);
  }
  const str = String(raw ?? '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
  const slashMatch = str.match(/^(\d{1,2})[/\-](\d{1,2})[/\-](\d{4})$/);
  if (slashMatch) {
    const first = Number(slashMatch[1]);
    const second = Number(slashMatch[2]);
    const year = slashMatch[3];
    // Handle DD/MM/YYYY vs MM/DD/YYYY gracefully
    const day = first > 12 ? first : second;
    const month = first > 12 ? second : first;
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }
  const parsed = Date.parse(str);
  if (!Number.isNaN(parsed) && str.length >= 6) {
    return new Date(parsed).toISOString().slice(0, 10);
  }
  return fallback;
}

export function validateAndSanitizeCustomerMaster(input: {
  dealerId: string;
  dealerName: string;
  businessName?: string;
  region: string;
  mc: string;
  asm: string;
  cluster: string;
  isActive: boolean;
  createdDate?: string;
  email?: string;
  phone?: string;
  address?: string;
  taxId?: string;
  assignedSalesExecUid?: string;
  assignedSalesExecName?: string;
  assignedSalesExecEmail?: string;
  customerLoginStatus?: 'active' | 'inactive';
  emailAuthorized?: boolean;
  phoneAuthorized?: boolean;
}) {
  const dealerId = sanitizeCode(input.dealerId);
  const dealerName = sanitizeString(input.dealerName, FIELD_LIMITS.customerNameMax);
  const businessName = sanitizeString(input.businessName || dealerName, FIELD_LIMITS.customerNameMax);
  const region = sanitizeString(input.region, FIELD_LIMITS.regionMax);
  const mc = sanitizeString(input.mc, FIELD_LIMITS.mcMax);
  const asm = sanitizeString(input.asm, FIELD_LIMITS.asmMax);
  const cluster = sanitizeString(input.cluster, FIELD_LIMITS.clusterMax);
  const createdDate = normalizeIsoDate(input.createdDate, todayIsoDate());
  const email = sanitizeString(input.email || '', FIELD_LIMITS.customerEmailMax).toLowerCase();
  const phone = sanitizeString(input.phone || '', FIELD_LIMITS.phoneMax);
  const address = sanitizeString(input.address || '', FIELD_LIMITS.shippingAddressMax);
  const taxId = sanitizeString(input.taxId || '', FIELD_LIMITS.taxIdMax);
  const assignedSalesExecUid = sanitizeString(input.assignedSalesExecUid || '', 128);
  const assignedSalesExecName = sanitizeString(input.assignedSalesExecName || '', 100);
  const assignedSalesExecEmail = sanitizeString(input.assignedSalesExecEmail || '', FIELD_LIMITS.customerEmailMax).toLowerCase();
  const customerLoginStatus: 'active' | 'inactive' =
    input.customerLoginStatus === 'active' ? 'active' : 'inactive';
  const emailAuthorized = Boolean(input.emailAuthorized);
  const phoneAuthorized = Boolean(input.phoneAuthorized);
  const phoneDigits = phone.replace(/\D/g, '');

  let error: string | null = null;
  if (dealerId.length < FIELD_LIMITS.codeMin || !/^[A-Z0-9_-]+$/.test(dealerId)) {
    error = 'Dealer ID must be 2–40 uppercase letters, numbers, hyphens, or underscores.';
  } else if (dealerName.length < FIELD_LIMITS.customerNameMin) {
    error = 'Customer Name must be at least 2 characters.';
  } else if (region.length < 1) {
    error = 'Region is required.';
  } else if (mc.length < 1) {
    error = 'MC classification is required.';
  } else if (asm.length < 1) {
    error = 'ASM (Area Sales Manager) is required.';
  } else if (cluster.length < 1) {
    error = 'Cluster is required.';
  } else if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    error = 'If provided, Authorized Email Address must be a valid email address.';
  } else if (assignedSalesExecEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(assignedSalesExecEmail)) {
    error = 'If provided, Assigned Sales Executive Email must be a valid email address.';
  } else if (customerLoginStatus === 'active') {
    if (!input.isActive) {
      error = 'Cannot enable Customer Login Status while the dealer account is inactive.';
    } else if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      error = 'A valid Authorized Email Address is required before enabling Customer Login.';
    } else if (phoneDigits.length < 7) {
      error = 'A valid Contact Number is required before enabling Customer Login.';
    } else if (!emailAuthorized || !phoneAuthorized) {
      error = 'Both Authorized Email and Contact Number must be verified/authorized before enabling Customer Login.';
    }
  }

  return {
    error,
    sanitized: {
      dealerId,
      dealerName,
      businessName,
      region,
      mc,
      asm,
      cluster,
      createdDate,
      customerCode: dealerId,
      customerName: dealerName,
      email,
      phone,
      address,
      taxId,
      assignedSalesExecUid,
      assignedSalesExecName,
      assignedSalesExecEmail,
      customerLoginStatus,
      emailAuthorized,
      phoneAuthorized,
      isActive: Boolean(input.isActive),
    },
  };
}

export function normalizeCustomerRecord(raw: Partial<{
  id: string;
  dealerId: string;
  dealerName: string;
  businessName?: string;
  region: string;
  mc: string;
  asm: string;
  cluster: string;
  createdDate: string;
  customerCode: string;
  customerName: string;
  email: string;
  phone: string;
  address: string;
  taxId: string;
  assignedSalesExecUid?: string;
  assignedSalesExecName?: string;
  assignedSalesExecEmail?: string;
  customerLoginStatus?: 'active' | 'inactive';
  emailAuthorized?: boolean;
  phoneAuthorized?: boolean;
  isActive: boolean;
  createdBy: string;
  createdByEmail: string;
  updatedBy?: string;
  updatedByEmail?: string;
  createdAt: any;
  updatedAt: any;
}>) {
  const dealerId = raw.dealerId || raw.customerCode || raw.id || '';
  const dealerName = raw.dealerName || raw.customerName || '';
  const createdDate =
    raw.createdDate ||
    (raw.createdAt && typeof raw.createdAt.toDate === 'function'
      ? raw.createdAt.toDate().toISOString().slice(0, 10)
      : todayIsoDate());
  return {
    id: raw.id || dealerId,
    dealerId,
    dealerName,
    businessName: raw.businessName || dealerName,
    region: raw.region || 'Unassigned',
    mc: raw.mc || 'Standard',
    asm: raw.asm || 'Unassigned',
    cluster: raw.cluster || 'General',
    createdDate,
    customerCode: dealerId,
    customerName: dealerName,
    email: raw.email || '',
    phone: raw.phone || '',
    address: raw.address || '',
    taxId: raw.taxId || '',
    assignedSalesExecUid: raw.assignedSalesExecUid || '',
    assignedSalesExecName: raw.assignedSalesExecName || '',
    assignedSalesExecEmail: raw.assignedSalesExecEmail || '',
    customerLoginStatus: raw.customerLoginStatus === 'active' ? ('active' as const) : ('inactive' as const),
    emailAuthorized: Boolean(raw.emailAuthorized),
    phoneAuthorized: Boolean(raw.phoneAuthorized),
    isActive: raw.isActive ?? true,
    createdBy: raw.createdBy || '',
    createdByEmail: raw.createdByEmail || '',
    updatedBy: raw.updatedBy,
    updatedByEmail: raw.updatedByEmail,
    createdAt: raw.createdAt || null,
    updatedAt: raw.updatedAt || null,
  };
}

export interface CustomerFieldDiff {
  field: string;
  previousValue: string;
  updatedValue: string;
}

export function diffCustomerFields(
  prev: {
    dealerName: string;
    businessName?: string;
    region: string;
    mc: string;
    asm: string;
    cluster: string;
    isActive: boolean;
    email?: string;
    phone?: string;
    address?: string;
    taxId?: string;
    assignedSalesExecName?: string;
    assignedSalesExecEmail?: string;
    customerLoginStatus?: 'active' | 'inactive';
    emailAuthorized?: boolean;
    phoneAuthorized?: boolean;
  },
  next: {
    dealerName: string;
    businessName?: string;
    region: string;
    mc: string;
    asm: string;
    cluster: string;
    isActive: boolean;
    email?: string;
    phone?: string;
    address?: string;
    taxId?: string;
    assignedSalesExecName?: string;
    assignedSalesExecEmail?: string;
    customerLoginStatus?: 'active' | 'inactive';
    emailAuthorized?: boolean;
    phoneAuthorized?: boolean;
  }
): CustomerFieldDiff[] {
  const diffs: CustomerFieldDiff[] = [];
  const checks: [string, string, string][] = [
    ['Customer Name', prev.dealerName || '', next.dealerName || ''],
    ['Business Name', prev.businessName || '', next.businessName || ''],
    ['Region', prev.region || '', next.region || ''],
    ['MC', prev.mc || '', next.mc || ''],
    ['ASM', prev.asm || '', next.asm || ''],
    ['Cluster', prev.cluster || '', next.cluster || ''],
    ['Assigned Sales Exec', prev.assignedSalesExecName || '', next.assignedSalesExecName || ''],
    ['Sales Exec Email', prev.assignedSalesExecEmail || '', next.assignedSalesExecEmail || ''],
    ['Active Status', prev.isActive ? 'Active' : 'Inactive', next.isActive ? 'Active' : 'Inactive'],
    ['Customer Login Status', prev.customerLoginStatus === 'active' ? 'Active' : 'Inactive', next.customerLoginStatus === 'active' ? 'Active' : 'Inactive'],
    ['Email Authorized', prev.emailAuthorized ? 'Yes' : 'No', next.emailAuthorized ? 'Yes' : 'No'],
    ['Phone Authorized', prev.phoneAuthorized ? 'Yes' : 'No', next.phoneAuthorized ? 'Yes' : 'No'],
    ['Authorized Email', prev.email || '', next.email || ''],
    ['Contact Number', prev.phone || '', next.phone || ''],
    ['Full Address', prev.address || '', next.address || ''],
    ['Taxation Number (TIN)', prev.taxId || '', next.taxId || ''],
  ];

  for (const [field, previousValue, updatedValue] of checks) {
    if (previousValue !== updatedValue) {
      diffs.push({
        field,
        previousValue: previousValue || '—',
        updatedValue: updatedValue || '—',
      });
    }
  }
  return diffs;
}

export function isLineBlank(line: Pick<OrderLineItem, 'itemCode' | 'itemName' | 'quantity'>): boolean {
  return (
    !line.itemCode.trim() &&
    !line.itemName.trim() &&
    Number(line.quantity || 0) === 0
  );
}

export function isLineCompleted(line: Pick<OrderLineItem, 'itemCode' | 'itemName' | 'quantity'>): boolean {
  return Boolean(line.itemCode.trim() && line.itemName.trim()) && Number(line.quantity) > 0;
}

export function computeLineItem(
  line: Pick<OrderLineItem, 'lineNumber' | 'itemCode' | 'itemName' | 'quantity' | 'masterWeight' | 'sourceOtherItemCode'>
): OrderLineItem {
  const quantity = Math.max(0, Number(Number(line.quantity || 0).toFixed(3)));
  const masterWeight = Math.max(0, Number(Number(line.masterWeight || 0).toFixed(4)));
  const totalWeight = Number((quantity * masterWeight).toFixed(3));
  const sourceOtherItemCode = line.sourceOtherItemCode
    ? sanitizeString(line.sourceOtherItemCode.toUpperCase(), FIELD_LIMITS.codeMax)
    : undefined;

  return {
    lineNumber: line.lineNumber,
    itemCode: sanitizeString(line.itemCode.toUpperCase(), FIELD_LIMITS.codeMax),
    itemName: sanitizeString(line.itemName, FIELD_LIMITS.itemSummaryMax),
    quantity,
    masterWeight,
    totalWeight,
    ...(sourceOtherItemCode ? { sourceOtherItemCode } : {}),
  };
}

export function sanitizeOrderDiscountPercentage(rawDiscountPercentage: number): number {
  return Number.isFinite(rawDiscountPercentage)
    ? Math.min(100, Math.max(0, Number(Number(rawDiscountPercentage).toFixed(2))))
    : 0;
}

export function validateSalesOrderSubmission(
  header: OrderHeaderInput,
  rawLines: OrderLineItem[]
): {
  error: string | null;
  sanitizedHeader: OrderHeaderInput & {
    itemSummary: string;
    lineItemCount: number;
    quantity: number;
    totalWeight: number;
    discountPercentage: number;
  };
  sanitizedLines: OrderLineItem[];
} {
  const orderNumber = sanitizeString(header.orderNumber.toUpperCase(), FIELD_LIMITS.orderNumberMax);
  const orderDate = /^\d{4}-\d{2}-\d{2}$/.test(header.orderDate) ? header.orderDate : todayIsoDate();
  const deliveryDate = /^\d{4}-\d{2}-\d{2}$/.test(header.deliveryDate) ? header.deliveryDate : '';
  const customerCode = sanitizeString(header.customerCode.toUpperCase(), FIELD_LIMITS.codeMax);
  const customerName = sanitizeString(header.customerName, FIELD_LIMITS.customerNameMax);
  const customerEmail = sanitizeString(header.customerEmail, FIELD_LIMITS.customerEmailMax);
  const customerPhone = sanitizeString(header.customerPhone, FIELD_LIMITS.phoneMax);
  const shippingAddress = sanitizeString(header.shippingAddress, FIELD_LIMITS.shippingAddressMax);
  const salesExecutiveId = sanitizeString(header.salesExecutiveId, 128);
  const salesExecutiveName = sanitizeString(header.salesExecutiveName, FIELD_LIMITS.displayNameMax);
  const narration = sanitizeString(header.narration, FIELD_LIMITS.narrationMax);
  const notes = sanitizeString(header.notes, FIELD_LIMITS.notesMax);
  const assignedTo = sanitizeString(header.assignedTo, 128);
  const assignedStaffName = sanitizeString(header.assignedStaffName || '', FIELD_LIMITS.displayNameMax);
  const specialTag = sanitizeString(header.specialTag || '', 60);
  const convertShortStockToPr = Boolean(header.convertShortStockToPr);
  const category = sanitizeString(header.category || 'Aluminium Extrusions', 60);
  const rawDiscountPct = Number(header.discountPercentage);

  // Trim trailing completely blank auto-generated rows (never drop partial/incomplete rows)
  const workingLines = [...rawLines];
  while (workingLines.length > 0 && isLineBlank(workingLines[workingLines.length - 1])) {
    workingLines.pop();
  }

  const sanitizedLines = workingLines.map((line, index) =>
    computeLineItem({
      lineNumber: index + 1,
      itemCode: line.itemCode,
      itemName: line.itemName,
      quantity: line.quantity,
      masterWeight: line.masterWeight,
      sourceOtherItemCode: line.sourceOtherItemCode,
    })
  );

  let error: string | null = null;
  if (!/^[A-Z0-9-]+$/.test(orderNumber) || orderNumber.length < FIELD_LIMITS.orderNumberMin) {
    error = 'Sales order serial number must be 4–32 uppercase alphanumeric characters.';
  } else if (customerName.length < FIELD_LIMITS.customerNameMin) {
    error = 'Please select a customer from the Customer Master.';
  } else if (customerEmail.length < FIELD_LIMITS.customerEmailMin || !customerEmail.includes('@')) {
    error = 'Selected customer must have a valid email address.';
  } else if (shippingAddress.length < FIELD_LIMITS.shippingAddressMin) {
    error = 'Shipping address must be at least 5 characters.';
  } else if (sanitizedLines.length < 1) {
    error = 'Please complete at least one item line (select an item from Item Master and enter quantity > 0).';
  } else if (sanitizedLines.length > FIELD_LIMITS.maxLineItems) {
    error = `Sales order can contain at most ${FIELD_LIMITS.maxLineItems} item lines.`;
  } else if (Number.isNaN(rawDiscountPct) || rawDiscountPct < 0 || rawDiscountPct > 100) {
    error = 'Order Discount Percentage must be between 0% and 100%.';
  } else {
    for (const line of sanitizedLines) {
      if (isLineBlank(line)) {
        error = `Line #${line.lineNumber} is blank. Complete the item line or remove it before confirming.`;
        break;
      }
      if (!line.itemCode || !line.itemName) {
        error = `Line #${line.lineNumber} is incomplete: please select an item from the Item Master.`;
        break;
      }
      if (Number.isNaN(line.quantity) || line.quantity <= 0 || line.quantity > FIELD_LIMITS.quantityMax) {
        error = `Line #${line.lineNumber} is incomplete: quantity must be greater than 0 and at most ${FIELD_LIMITS.quantityMax.toLocaleString()}.`;
        break;
      }
    }
  }

  const totalQty = Number(sanitizedLines.reduce((sum, l) => sum + l.quantity, 0).toFixed(3));
  const totalWeight = Number(sanitizedLines.reduce((sum, l) => sum + l.totalWeight, 0).toFixed(3));
  const discountPercentage = sanitizeOrderDiscountPercentage(rawDiscountPct);

  const firstItem = sanitizedLines[0];
  const itemSummary = sanitizeString(
    firstItem
      ? sanitizedLines.length > 1
        ? `${firstItem.itemCode} — ${firstItem.itemName} (+${sanitizedLines.length - 1} more)`
        : `${firstItem.itemCode} — ${firstItem.itemName}`
      : 'Sales Order Items',
    FIELD_LIMITS.itemSummaryMax
  );

  return {
    error,
    sanitizedHeader: {
      ...header,
      orderNumber,
      orderDate,
      deliveryDate,
      customerCode,
      customerName,
      customerEmail,
      customerPhone,
      shippingAddress,
      salesExecutiveId,
      salesExecutiveName,
      narration,
      category,
      notes,
      assignedTo,
      assignedStaffName,
      specialTag,
      convertShortStockToPr,
      itemSummary,
      lineItemCount: sanitizedLines.length,
      quantity: totalQty,
      totalWeight,
      discountPercentage,
    },
    sanitizedLines,
  };
}

export function formatWeight(kg: number | undefined): string {
  const val = Number(kg || 0);
  return `${val.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 3 })} kg`;
}

export function formatTimestamp(ts: { toDate?: () => Date } | null | undefined): string {
  if (!ts || typeof ts.toDate !== 'function') return 'Just now';
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(ts.toDate());
}

export interface CompetitorCodeEntry {
  label: string;
  code: string;
}

/**
 * Returns deduplicated competitor / alias codes for an Ultra Item Code,
 * combining Item Master fields (Alumex, Swisstek) with any active conversion mappings.
 */
export function getCompetitorCodesForItem(
  itemCode: string | undefined,
  masterItem: Pick<ItemMasterRecord, 'alumexCode' | 'swisstekCode'> | undefined,
  conversionsCatalog: Pick<ItemCodeConversionRecord, 'ultraItemCode' | 'otherItemCode' | 'isActive'>[]
): CompetitorCodeEntry[] {
  const entries: CompetitorCodeEntry[] = [];
  const seen = new Set<string>();

  const pushUnique = (label: string, rawCode: string | undefined) => {
    const code = (rawCode || '').trim();
    if (!code) return;
    const key = code.toUpperCase();
    if (seen.has(key)) return;
    seen.add(key);
    entries.push({ label, code });
  };

  pushUnique('Alumex', masterItem?.alumexCode);
  pushUnique('Swisstek', masterItem?.swisstekCode);

  const normalizedUltra = (itemCode || '').trim().toUpperCase();
  if (normalizedUltra) {
    for (const conv of conversionsCatalog) {
      if (!conv.isActive) continue;
      if ((conv.ultraItemCode || '').trim().toUpperCase() !== normalizedUltra) continue;
      pushUnique('Other', conv.otherItemCode);
    }
  }

  return entries;
}
