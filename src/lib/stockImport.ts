import ExcelJS from 'exceljs';
import * as XLSX from 'xlsx';
import type { ItemMasterRecord, OrderSeries, StockBalanceRecord, StockItemRecord } from '../types.ts';
import {
  getItemStockMatchNames,
  makeStockItemKey,
  normalizeStockItemName,
  sanitizeCode,
  sanitizeString,
  todayIsoDate,
} from './validation.ts';

export type StockImportRowStatus = 'create' | 'update' | 'unchanged' | 'duplicate' | 'error';

export interface ParsedStockImportRow {
  rowNumber: number;
  itemCode: string;
  itemName: string;
  previousStock: number;
  newStock: number;
  delta: number;
  reservedQuantity: number;
  projectedAvailable: number;
  lastUpdatedDate: string;
  rawQuantity: string;
  rawDate: string;
  status: StockImportRowStatus;
  error: string | null;
}

export interface StockImportParseResult {
  rows: ParsedStockImportRow[];
  missingColumns: string[];
  fatalError: string | null;
  summary: {
    totalUploaded: number;
    createdCount: number;
    updatedCount: number;
    unchangedCount: number;
    duplicateCount: number;
    invalidCount: number;
  };
}

function normalizeHeaderKey(header: string): string {
  return header
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

const ITEM_CODE_KEYS = new Set([
  'itemcode',
  'itemcodeultracode',
  'ultracode',
  'ultritemcode',
  'ultraitemcode',
  'code',
  'sku',
]);

const ITEM_NAME_KEYS = new Set([
  'itemname',
  'name',
  'description',
  'itemdescription',
  'ultraitemname',
]);

const QUANTITY_KEYS = new Set([
  'availablestockquantity',
  'availablestock',
  'stockquantity',
  'stockqty',
  'physicalstock',
  'physicalstockquantity',
  'quantity',
  'qty',
  'stock',
  'onhand',
  'onhandqty',
]);

const DATE_KEYS = new Set([
  'lastupdateddate',
  'updateddate',
  'stockdate',
  'asofdate',
  'date',
  'lastupdated',
]);

function roundStock(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function parseExcelDate(value: unknown): { iso: string; raw: string; invalid: boolean } {
  if (value === null || value === undefined || String(value).trim() === '') {
    return { iso: todayIsoDate(), raw: '', invalid: false };
  }

  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    const iso = `${y}-${m}-${d}`;
    return { iso, raw: iso, invalid: false };
  }

  if (typeof value === 'number' && Number.isFinite(value) && value > 20000 && value < 100000) {
    // Excel serial date
    const parsed = XLSX.SSF.parse_date_code(value);
    if (parsed && parsed.y && parsed.m && parsed.d) {
      const iso = `${String(parsed.y).padStart(4, '0')}-${String(parsed.m).padStart(2, '0')}-${String(parsed.d).padStart(2, '0')}`;
      return { iso, raw: iso, invalid: false };
    }
  }

  const raw = String(value).trim();
  const isoMatch = raw.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (isoMatch) {
    const y = Number(isoMatch[1]);
    const m = Number(isoMatch[2]);
    const d = Number(isoMatch[3]);
    if (y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return {
        iso: `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
        raw,
        invalid: false,
      };
    }
  }

  const dmyMatch = raw.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (dmyMatch) {
    const d = Number(dmyMatch[1]);
    const m = Number(dmyMatch[2]);
    const y = Number(dmyMatch[3]);
    if (y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return {
        iso: `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
        raw,
        invalid: false,
      };
    }
  }

  const fallbackDate = new Date(raw);
  if (!Number.isNaN(fallbackDate.getTime())) {
    const y = fallbackDate.getFullYear();
    const m = String(fallbackDate.getMonth() + 1).padStart(2, '0');
    const d = String(fallbackDate.getDate()).padStart(2, '0');
    return { iso: `${y}-${m}-${d}`, raw, invalid: false };
  }

  return { iso: '', raw, invalid: true };
}

export function generateStockUploadRefNumber(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `STK-${y}${m}${d}-${rand}`;
}

export async function buildStockTemplateExcelBuffer(): Promise<ArrayBuffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'UConnect — Ultra Aluminium Pvt Ltd';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet('Stock Upload', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  sheet.columns = [
    { header: 'Item Code (Ultra Code)', key: 'itemCode', width: 26 },
    { header: 'Item Name', key: 'itemName', width: 42 },
    { header: 'Available Stock Quantity', key: 'stockQty', width: 26 },
    { header: 'Last Updated Date', key: 'lastUpdatedDate', width: 22 },
  ];

  const headerRow = sheet.getRow(1);
  headerRow.height = 28;
  headerRow.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF39B54A' },
    };
    cell.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FF2E943C' } },
      bottom: { style: 'medium', color: { argb: 'FF2E943C' } },
      left: { style: 'thin', color: { argb: 'FF2E943C' } },
      right: { style: 'thin', color: { argb: 'FF2E943C' } },
    };
  });

  // Format data columns for clean entry
  sheet.getColumn(3).numFmt = '#,##0.###';
  sheet.getColumn(4).numFmt = 'yyyy-mm-dd';

  // Add Instructions sheet with sample guidance so upload sheet remains clean
  const guide = workbook.addWorksheet('Instructions');
  guide.columns = [
    { header: 'Column Name', width: 28 },
    { header: 'Required', width: 12 },
    { header: 'Format / Rule', width: 58 },
    { header: 'Example', width: 26 },
  ];
  const guideHeader = guide.getRow(1);
  guideHeader.height = 24;
  guideHeader.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF6D6D6D' } };
    cell.alignment = { vertical: 'middle' };
  });
  guide.addRow([
    'Item Code (Ultra Code)',
    'Yes',
    'Must match an existing Ultra Code in Item Master. Duplicate codes are rejected.',
    'UA-EXT-1001',
  ]);
  guide.addRow([
    'Item Name',
    'Yes',
    'Display name for preview. Automatically synced with Item Master if blank.',
    'Sliding Window Outer Frame',
  ]);
  guide.addRow([
    'Available Stock Quantity',
    'Yes',
    'Physical warehouse stock count (0 or positive number).',
    '120',
  ]);
  guide.addRow([
    'Last Updated Date',
    'No',
    'Date of physical stock count in YYYY-MM-DD format. Defaults to today if left blank.',
    todayIsoDate(),
  ]);

  const buffer = await workbook.xlsx.writeBuffer();
  return buffer as ArrayBuffer;
}

export async function parseStockImportFile(
  file: File,
  itemsCatalog: ItemMasterRecord[],
  existingBalances: Map<string, StockBalanceRecord>
): Promise<StockImportParseResult> {
  const emptySummary = {
    totalUploaded: 0,
    createdCount: 0,
    updatedCount: 0,
    unchangedCount: 0,
    duplicateCount: 0,
    invalidCount: 0,
  };

  const lowerName = file.name.toLowerCase();
  if (!lowerName.endsWith('.xlsx') && !lowerName.endsWith('.xls') && !lowerName.endsWith('.csv')) {
    return {
      rows: [],
      missingColumns: [],
      fatalError: 'Unsupported file format. Please upload an .xlsx, .xls, or .csv Excel file.',
      summary: emptySummary,
    };
  }

  let workbook: XLSX.WorkBook;
  try {
    const buffer = await file.arrayBuffer();
    workbook = XLSX.read(buffer, { type: 'array', cellDates: true });
  } catch {
    return {
      rows: [],
      missingColumns: [],
      fatalError: 'Unable to read the uploaded Excel file. Ensure it is a valid, uncorrupted workbook.',
      summary: emptySummary,
    };
  }

  const firstSheetName = workbook.SheetNames[0];
  if (!firstSheetName) {
    return {
      rows: [],
      missingColumns: [],
      fatalError: 'The uploaded workbook contains no worksheets.',
      summary: emptySummary,
    };
  }

  const worksheet = workbook.Sheets[firstSheetName];
  const rawGrid = XLSX.utils.sheet_to_json<unknown[]>(worksheet, {
    header: 1,
    defval: '',
    blankrows: false,
  });

  if (rawGrid.length === 0) {
    return {
      rows: [],
      missingColumns: [],
      fatalError: 'The uploaded worksheet is empty.',
      summary: emptySummary,
    };
  }

  const headerRow = (rawGrid[0] || []).map((cell) => normalizeHeaderKey(String(cell ?? '')));
  const codeCol = headerRow.findIndex((h) => ITEM_CODE_KEYS.has(h));
  const nameCol = headerRow.findIndex((h) => ITEM_NAME_KEYS.has(h));
  const qtyCol = headerRow.findIndex((h) => QUANTITY_KEYS.has(h));
  const dateCol = headerRow.findIndex((h) => DATE_KEYS.has(h));

  const missingColumns: string[] = [];
  if (codeCol === -1) missingColumns.push('Item Code (Ultra Code)');
  if (qtyCol === -1) missingColumns.push('Available Stock Quantity');

  if (missingColumns.length > 0) {
    return {
      rows: [],
      missingColumns,
      fatalError: `Missing required column(s): ${missingColumns.join(', ')}. Download the template to match the required format.`,
      summary: emptySummary,
    };
  }

  const itemMasterMap = new Map<string, ItemMasterRecord>();
  for (const item of itemsCatalog) {
    itemMasterMap.set(item.itemCode.trim().toUpperCase(), item);
  }

  const seenCodes = new Set<string>();
  const rows: ParsedStockImportRow[] = [];

  for (let i = 1; i < rawGrid.length; i++) {
    const rawRow = rawGrid[i] || [];
    const rawCodeVal = rawRow[codeCol];
    const rawNameVal = nameCol >= 0 ? rawRow[nameCol] : '';
    const rawQtyVal = rawRow[qtyCol];
    const rawDateVal = dateCol >= 0 ? rawRow[dateCol] : '';

    // Skip completely empty trailing rows
    if (
      String(rawCodeVal ?? '').trim() === '' &&
      String(rawNameVal ?? '').trim() === '' &&
      String(rawQtyVal ?? '').trim() === ''
    ) {
      continue;
    }

    const rowNumber = i + 1;
    const itemCode = sanitizeCode(String(rawCodeVal ?? '')).slice(0, 40);
    const providedName = sanitizeString(String(rawNameVal ?? ''), 200);
    const rawQtyStr = String(rawQtyVal ?? '').trim();

    if (!itemCode || itemCode.length < 2) {
      rows.push({
        rowNumber,
        itemCode: String(rawCodeVal ?? '').trim() || '(Blank)',
        itemName: providedName,
        previousStock: 0,
        newStock: 0,
        delta: 0,
        reservedQuantity: 0,
        projectedAvailable: 0,
        lastUpdatedDate: todayIsoDate(),
        rawQuantity: rawQtyStr,
        rawDate: String(rawDateVal ?? '').trim(),
        status: 'error',
        error: 'Item Code is required and must be at least 2 characters.',
      });
      continue;
    }

    const masterItem = itemMasterMap.get(itemCode);
    if (!masterItem) {
      rows.push({
        rowNumber,
        itemCode,
        itemName: providedName,
        previousStock: 0,
        newStock: 0,
        delta: 0,
        reservedQuantity: 0,
        projectedAvailable: 0,
        lastUpdatedDate: todayIsoDate(),
        rawQuantity: rawQtyStr,
        rawDate: String(rawDateVal ?? '').trim(),
        status: 'error',
        error: `Item Code "${itemCode}" does not exist in Item Master.`,
      });
      continue;
    }

    const resolvedName = sanitizeString(
      masterItem.itemName || masterItem.description || providedName || itemCode,
      200
    );

    if (seenCodes.has(itemCode)) {
      const existing = existingBalances.get(itemCode);
      const prevQty = existing ? roundStock(existing.physicalStock) : 0;
      rows.push({
        rowNumber,
        itemCode,
        itemName: resolvedName,
        previousStock: prevQty,
        newStock: 0,
        delta: 0,
        reservedQuantity: 0,
        projectedAvailable: prevQty,
        lastUpdatedDate: todayIsoDate(),
        rawQuantity: rawQtyStr,
        rawDate: String(rawDateVal ?? '').trim(),
        status: 'duplicate',
        error: `Duplicate entry for "${itemCode}" found inside this Excel file.`,
      });
      continue;
    }
    seenCodes.add(itemCode);

    const parsedQty = Number(rawQtyStr.replace(/,/g, ''));
    if (rawQtyStr === '' || !Number.isFinite(parsedQty) || parsedQty < 0 || parsedQty > 100000000) {
      const existing = existingBalances.get(itemCode);
      const prevQty = existing ? roundStock(existing.physicalStock) : 0;
      rows.push({
        rowNumber,
        itemCode,
        itemName: resolvedName,
        previousStock: prevQty,
        newStock: 0,
        delta: 0,
        reservedQuantity: 0,
        projectedAvailable: prevQty,
        lastUpdatedDate: todayIsoDate(),
        rawQuantity: rawQtyStr,
        rawDate: String(rawDateVal ?? '').trim(),
        status: 'error',
        error: 'Available Stock Quantity must be a valid non-negative number.',
      });
      continue;
    }

    const parsedDate = parseExcelDate(rawDateVal);
    if (parsedDate.invalid) {
      const existing = existingBalances.get(itemCode);
      const prevQty = existing ? roundStock(existing.physicalStock) : 0;
      rows.push({
        rowNumber,
        itemCode,
        itemName: resolvedName,
        previousStock: prevQty,
        newStock: roundStock(parsedQty),
        delta: 0,
        reservedQuantity: 0,
        projectedAvailable: roundStock(parsedQty),
        lastUpdatedDate: '',
        rawQuantity: rawQtyStr,
        rawDate: parsedDate.raw,
        status: 'error',
        error: `Invalid Last Updated Date "${parsedDate.raw}". Use YYYY-MM-DD format.`,
      });
      continue;
    }

    const newStock = roundStock(parsedQty);
    const existing = existingBalances.get(itemCode);
    const previousStock = existing ? roundStock(existing.physicalStock) : 0;
    const reservedQuantity = 0;
    const delta = roundStock(newStock - previousStock);
    const projectedAvailable = newStock;

    let status: StockImportRowStatus;
    if (!existing) {
      status = 'create';
    } else if (Math.abs(delta) < 0.0005 && existing.lastUpdatedDate === parsedDate.iso) {
      status = 'unchanged';
    } else {
      status = 'update';
    }

    rows.push({
      rowNumber,
      itemCode,
      itemName: resolvedName,
      previousStock,
      newStock,
      delta,
      reservedQuantity,
      projectedAvailable,
      lastUpdatedDate: parsedDate.iso,
      rawQuantity: rawQtyStr,
      rawDate: parsedDate.raw,
      status,
      error: null,
    });
  }

  if (rows.length === 0) {
    return {
      rows: [],
      missingColumns: [],
      fatalError: 'No stock data rows found below the header row.',
      summary: emptySummary,
    };
  }

  const summary = {
    totalUploaded: rows.length,
    createdCount: rows.filter((r) => r.status === 'create').length,
    updatedCount: rows.filter((r) => r.status === 'update').length,
    unchangedCount: rows.filter((r) => r.status === 'unchanged').length,
    duplicateCount: rows.filter((r) => r.status === 'duplicate').length,
    invalidCount: rows.filter((r) => r.status === 'error').length,
  };

  return {
    rows,
    missingColumns: [],
    fatalError: null,
    summary,
  };
}

// =============================================================================
// PR / NB Grade-Isolated Stock Update Excel Parser & Template (Item Name Keyed)
// =============================================================================

export type GradeStockRowStatus =
  | 'update'
  | 'new'
  | 'missing_zero'
  | 'pending_verification'
  | 'wrong_grade_skip'
  | 'duplicate'
  | 'negative'
  | 'error';

export interface ParsedGradeStockRow {
  rowNumber: number; // 1-based Excel row (0 for missing-from-file rows)
  stockKey: string;
  normalizedName: string;
  itemName: string;
  grade: OrderSeries;
  linkedItemCode: string;
  masterGrade: OrderSeries | '';
  verificationStatus: 'verified' | 'pending_verification';
  previousQty: number;
  newQty: number;
  delta: number;
  reservedQty: number;
  projectedAvailable: number;
  unit: string;
  weightKg: number;
  stockDate: string;
  rawQty: string;
  rawWeight: string;
  status: GradeStockRowStatus;
  error: string | null;
}

export interface GradeStockParseResult {
  grade: OrderSeries;
  stockDate: string;
  stockDateRaw: string;
  rows: ParsedGradeStockRow[];
  fatalError: string | null;
  summary: {
    totalInFile: number;
    updateCount: number;
    newCount: number;
    missingZeroCount: number;
    pendingVerificationCount: number;
    omittedNotInMasterCount: number;
    wrongGradeSkippedCount: number;
    duplicateCount: number;
    negativeCount: number;
    errorCount: number;
  };
}

function parseAsOnDateString(rawVal: unknown): { iso: string; raw: string; found: boolean } {
  if (rawVal === null || rawVal === undefined) {
    return { iso: '', raw: '', found: false };
  }
  if (rawVal instanceof Date && !Number.isNaN(rawVal.getTime())) {
    const y = rawVal.getFullYear();
    const m = String(rawVal.getMonth() + 1).padStart(2, '0');
    const d = String(rawVal.getDate()).padStart(2, '0');
    return { iso: `${y}-${m}-${d}`, raw: `${d}-${m}-${y}`, found: true };
  }
  const str = String(rawVal).trim();
  if (!str) return { iso: '', raw: '', found: false };

  // Match "As On : DD-MM-YYYY", "As On: 15/12/2026", "As On 15-12-2026", or bare DD-MM-YYYY / YYYY-MM-DD
  const asOnMatch = str.match(/as\s*on\s*:?\s*(\d{1,2})[/\-](\d{1,2})[/\-](\d{4})/i);
  if (asOnMatch) {
    const d = Number(asOnMatch[1]);
    const m = Number(asOnMatch[2]);
    const y = Number(asOnMatch[3]);
    if (y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return {
        iso: `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
        raw: str,
        found: true,
      };
    }
  }
  const asOnIso = str.match(/as\s*on\s*:?\s*(\d{4})[/\-](\d{1,2})[/\-](\d{1,2})/i);
  if (asOnIso) {
    const y = Number(asOnIso[1]);
    const m = Number(asOnIso[2]);
    const d = Number(asOnIso[3]);
    if (y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return {
        iso: `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
        raw: str,
        found: true,
      };
    }
  }
  const parsed = parseExcelDate(str);
  if (!parsed.invalid && parsed.iso && parsed.raw) {
    return { iso: parsed.iso, raw: parsed.raw, found: true };
  }
  return { iso: '', raw: str, found: false };
}

function isTotalsRowLabel(itemName: string): boolean {
  const cleaned = itemName.trim().toLowerCase().replace(/\s+/g, ' ');
  return /^(grand\s*)?totals?:?$/.test(cleaned);
}

/**
 * Formats an ISO YYYY-MM-DD date string to DD-MM-YYYY for Excel templates.
 */
function isoToDmy(iso: string): string {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return iso;
  return `${m[3]}-${m[2]}-${m[1]}`;
}

function getGradeCompanyHeader(grade: OrderSeries): string {
  return grade === 'PR'
    ? 'ULTRA ALUMINIUM (PVT) LTD. Store'
    : 'Ultra Lanka Marketing (Pvt) Ltd.';
}

/**
 * Parses a single CSV line from the PR/NB Stock Status report.
 * Handles commas inside quoted numbers (e.g. "5,238.00") and unescaped inch
 * marks inside quoted Item Details (e.g. "Ultra Show Corner 11/4" NA (Premium)").
 */
function parseStockCsvLine(line: string): string[] {
  const fields: string[] = [];
  let i = 0;
  const n = line.length;

  while (i < n) {
    if (line[i] === '"') {
      i++; // skip opening quote
      let val = '';
      while (i < n) {
        if (line[i] === '"') {
          const next = line[i + 1];
          // Doubled quote "" -> literal "
          if (next === '"') {
            val += '"';
            i += 2;
            continue;
          }
          // Closing quote only when followed by end-of-line or comma
          if (next === undefined || next === ',') {
            i++;
            break;
          }
          // Unescaped inch mark inside item name (e.g. 11/4" NA)
          val += '"';
          i++;
          continue;
        }
        val += line[i++];
      }
      fields.push(val);
      if (i < n && line[i] === ',') {
        i++;
        if (i === n) fields.push('');
      }
    } else {
      let val = '';
      while (i < n && line[i] !== ',') {
        val += line[i++];
      }
      fields.push(val);
      if (i < n && line[i] === ',') {
        i++;
        if (i === n) fields.push('');
      }
    }
  }

  return fields;
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/**
 * Builds a CSV template matching the exact PR / NB Stock Status report format:
 * Row 1: Company Name
 * Row 2: Stock Status
 * Row 3: As On : DD-MM-YYYY
 * Row 4: All Items,MC : Warehouse
 * Row 5: Item Details,Qty.,Unit,Qty.,Unit
 * Row 6+: Data rows
 * Final row: Totals
 */
export function buildGradeStockCsvTemplate(grade: OrderSeries): string {
  const company = getGradeCompanyHeader(grade);
  const asOn = `As On : ${isoToDmy(todayIsoDate())}`;
  const sampleRows =
    grade === 'PR'
      ? [
          ["Sample Profile NA 12' (Premium)", '100.00', 'Bar', '110.00', 'Kg'],
          ["Sample Profile White 20' (Premium)", '1,250.00', 'Bar', '1,500.00', 'Kg'],
        ]
      : [
          ["Sample Profile NA 12'", '100.00', 'Bar', '110.00', 'Kg'],
          ["Sample Profile White 20'", '1,250.00', 'Bar', '1,500.00', 'Kg'],
        ];

  const lines = [
    company,
    'Stock Status',
    asOn,
    'All Items,MC : Warehouse',
    'Item Details,Qty.,Unit,Qty.,Unit',
    ...sampleRows.map((row) => row.map(escapeCsvCell).join(',')),
    ['Totals', '1,350.00', '', '1,610.00', ''].map(escapeCsvCell).join(','),
  ];

  return `${lines.join('\r\n')}\r\n`;
}

export async function buildGradeStockTemplateBuffer(grade: OrderSeries): Promise<ArrayBuffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'UConnect — Ultra Aluminium Pvt Ltd';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet(`${grade} Stock`, {
    views: [{ state: 'frozen', ySplit: 5 }],
  });

  sheet.columns = [
    { width: 44 }, // A: Item Details
    { width: 16 }, // B: Qty.
    { width: 14 }, // C: Unit
    { width: 16 }, // D: Qty. (Weight)
    { width: 14 }, // E: Unit (Kg)
  ];

  // Row 1: Company Name
  sheet.mergeCells('A1:E1');
  const r1 = sheet.getCell('A1');
  r1.value = getGradeCompanyHeader(grade);
  r1.font = { bold: true, size: 13, color: { argb: 'FF1E293B' } };
  r1.alignment = { vertical: 'middle', horizontal: 'left' };
  sheet.getRow(1).height = 24;

  // Row 2: Stock Status
  sheet.mergeCells('A2:E2');
  const r2 = sheet.getCell('A2');
  r2.value = 'Stock Status';
  r2.font = { bold: true, size: 11, color: { argb: 'FF334155' } };
  r2.alignment = { vertical: 'middle', horizontal: 'left' };
  sheet.getRow(2).height = 20;

  // Row 3: Stock Date ("As On : DD-MM-YYYY")
  sheet.mergeCells('A3:E3');
  const r3 = sheet.getCell('A3');
  r3.value = `As On : ${isoToDmy(todayIsoDate())}`;
  r3.font = { bold: true, size: 11, color: { argb: grade === 'PR' ? 'FF166534' : 'FF1D4ED8' } };
  r3.alignment = { vertical: 'middle', horizontal: 'left' };
  sheet.getRow(3).height = 20;

  // Row 4: All Items | MC : Warehouse
  const r4 = sheet.getRow(4);
  r4.values = ['All Items', 'MC : Warehouse'];
  r4.font = { size: 10, color: { argb: 'FF475569' } };
  r4.height = 18;

  // Row 5: Headings — Item Details | Qty. | Unit | Qty. | Unit
  const headerRow = sheet.getRow(5);
  headerRow.values = ['Item Details', 'Qty.', 'Unit', 'Qty.', 'Unit'];
  headerRow.height = 26;
  const headerColor = grade === 'PR' ? 'FF39B54A' : 'FF1D4ED8';
  headerRow.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: headerColor },
    };
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FF334155' } },
      bottom: { style: 'medium', color: { argb: 'FF334155' } },
      left: { style: 'thin', color: { argb: 'FF334155' } },
      right: { style: 'thin', color: { argb: 'FF334155' } },
    };
  });
  headerRow.getCell(1).alignment = { vertical: 'middle', horizontal: 'left' };

  sheet.getColumn(2).numFmt = '#,##0.00';
  sheet.getColumn(4).numFmt = '#,##0.00';

  // Instructions sheet
  const guide = workbook.addWorksheet('Instructions');
  guide.columns = [
    { header: 'Row / Location', width: 22 },
    { header: 'Required Format', width: 56 },
    { header: 'Example', width: 34 },
  ];
  const gh = guide.getRow(1);
  gh.height = 24;
  gh.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF6D6D6D' } };
  });
  guide.addRow(['Row 1', 'Company name', getGradeCompanyHeader(grade)]);
  guide.addRow(['Row 2', 'Report title', 'Stock Status']);
  guide.addRow(['Row 3', 'Stock date written as "As On : DD-MM-YYYY"', `As On : ${isoToDmy(todayIsoDate())}`]);
  guide.addRow(['Row 4', 'Scope and warehouse', 'All Items | MC : Warehouse']);
  guide.addRow(['Row 5', 'Headings: Item Details | Qty. | Unit | Qty. | Unit (Row 6 also supported)', 'Item Details | Qty. | Unit | Qty. | Unit']);
  guide.addRow(['Row 6+', 'One row per stock item: Name | Quantity | Unit | Weight | Kg', "Sample Profile NA 12' | 120.00 | Bar | 480.00 | Kg"]);
  guide.addRow(['Totals Row', 'Blank rows and "Totals" rows are automatically ignored.', 'Totals | 120.00 | | 480.00 |']);
  guide.addRow(['Matching Rule', 'Matches Item Master "Stock Item Name" or "Item Name" ignoring capital letters and extra spaces only.', 'Exact name match only']);
  guide.addRow(['Grade Isolation', `This upload updates ONLY ${grade} stock. Opposite-grade items are skipped.`, `${grade} only`]);

  const buffer = await workbook.xlsx.writeBuffer();
  return buffer as ArrayBuffer;
}

export async function parseGradeStockExcelFile(params: {
  file: File;
  grade: OrderSeries;
  itemsCatalog: ItemMasterRecord[];
  existingStockItems: StockItemRecord[];
}): Promise<GradeStockParseResult> {
  const { file, grade, itemsCatalog, existingStockItems } = params;
  const emptySummary = {
    totalInFile: 0,
    updateCount: 0,
    newCount: 0,
    missingZeroCount: 0,
    pendingVerificationCount: 0,
    omittedNotInMasterCount: 0,
    wrongGradeSkippedCount: 0,
    duplicateCount: 0,
    negativeCount: 0,
    errorCount: 0,
  };

  const lowerName = file.name.toLowerCase();
  const isCsv = lowerName.endsWith('.csv');
  if (!lowerName.endsWith('.xlsx') && !lowerName.endsWith('.xls') && !isCsv) {
    return {
      grade,
      stockDate: '',
      stockDateRaw: '',
      rows: [],
      fatalError: 'Unsupported file format. Please upload an .xlsx, .xls, or .csv file.',
      summary: emptySummary,
    };
  }

  let rawGrid: unknown[][];
  try {
    if (isCsv) {
      const text = (await file.text()).replace(/^\uFEFF/, '');
      rawGrid = text.split(/\r?\n/).map((line) => (line.trim() === '' ? [] : parseStockCsvLine(line)));
    } else {
      const buffer = await file.arrayBuffer();
      const workbook = XLSX.read(buffer, { type: 'array', cellDates: true });
      const firstSheetName = workbook.SheetNames[0];
      if (!firstSheetName) {
        return {
          grade,
          stockDate: '',
          stockDateRaw: '',
          rows: [],
          fatalError: 'The uploaded workbook contains no worksheets.',
          summary: emptySummary,
        };
      }
      const worksheet = workbook.Sheets[firstSheetName];
      // IMPORTANT: blankrows: true preserves exact 1-based row numbers
      rawGrid = XLSX.utils.sheet_to_json<unknown[]>(worksheet, {
        header: 1,
        defval: '',
        blankrows: true,
      });
    }
  } catch {
    return {
      grade,
      stockDate: '',
      stockDateRaw: '',
      rows: [],
      fatalError: isCsv
        ? 'Unable to read the uploaded CSV file. Ensure it is a valid UTF-8 CSV.'
        : 'Unable to read the uploaded Excel file. Ensure it is a valid, uncorrupted workbook.',
      summary: emptySummary,
    };
  }

  if (rawGrid.length < 6) {
    return {
      grade,
      stockDate: '',
      stockDateRaw: '',
      rows: [],
      fatalError:
        'Invalid file layout. Row 3 must contain "As On : DD-MM-YYYY", Row 5 (or Row 6) must have headings (Item Details | Qty. | Unit | Qty. | Unit), and data must follow immediately below.',
      summary: emptySummary,
    };
  }

  // 1. Auto-detect heading row: supports Row 5 (index 4, CSV Stock Status report) and Row 6 (index 5, earlier Excel format)
  let headerRowIndex = -1;
  const maxHeaderScan = Math.min(rawGrid.length, 10);
  for (const preferred of [4, 5]) {
    if (preferred < rawGrid.length) {
      const col0 = normalizeHeaderKey(String(rawGrid[preferred]?.[0] ?? ''));
      if (col0 === 'itemdetails' || col0 === 'itemname') {
        headerRowIndex = preferred;
        break;
      }
    }
  }
  if (headerRowIndex === -1) {
    for (let r = 0; r < maxHeaderScan; r++) {
      const col0 = normalizeHeaderKey(String(rawGrid[r]?.[0] ?? ''));
      if (col0 === 'itemdetails' || col0 === 'itemname') {
        headerRowIndex = r;
        break;
      }
    }
  }
  if (headerRowIndex === -1) {
    const sampleRow = rawGrid[4] || rawGrid[5] || [];
    return {
      grade,
      stockDate: '',
      stockDateRaw: '',
      rows: [],
      fatalError: `Heading row not found (checked Row 5 "${String(sampleRow[0] ?? '(blank)')}"). Expected "Item Details | Qty. | Unit | Qty. | Unit" on Row 5 (CSV format) or Row 6.`,
      summary: emptySummary,
    };
  }

  // 2. Parse Stock Date from Row 3 (index 2), falling back to any row above the heading row
  let stockDate = '';
  let stockDateRaw = '';
  const dateRowIndices = [2, ...Array.from({ length: headerRowIndex }, (_, idx) => idx).filter((idx) => idx !== 2)];
  for (const rIdx of dateRowIndices) {
    const candidateRow = rawGrid[rIdx] || [];
    for (const cell of candidateRow) {
      const parsed = parseAsOnDateString(cell);
      if (parsed.found) {
        stockDate = parsed.iso;
        stockDateRaw = parsed.raw;
        break;
      }
      if (rIdx === 2 && !stockDateRaw && parsed.raw) {
        stockDateRaw = parsed.raw;
      }
    }
    if (stockDate) break;
  }
  if (!stockDate) {
    return {
      grade,
      stockDate: '',
      stockDateRaw,
      rows: [],
      fatalError: `Stock date missing or invalid on Row 3${stockDateRaw ? ` (found "${stockDateRaw}")` : ''}. Expected format: "As On : DD-MM-YYYY".`,
      summary: emptySummary,
    };
  }

  const dataStartIndex = headerRowIndex + 1;

  // 3. Build exact normalized lookup from Item Master using Stock Item Name and Item Name (NO fuzzy matching)
  const masterByNormName = new Map<string, ItemMasterRecord[]>();
  for (const item of itemsCatalog) {
    const candidateNames = getItemStockMatchNames(item);
    for (const norm of candidateNames) {
      const list = masterByNormName.get(norm);
      if (list) list.push(item);
      else masterByNormName.set(norm, [item]);
    }
  }

  // Index existing stockItems by normalizedName AND by stockKey
  const existingByNormName = new Map<string, StockItemRecord>();
  for (const st of existingStockItems) {
    existingByNormName.set(st.normalizedName || normalizeStockItemName(st.itemName), st);
  }

  const seenNamesInFile = new Set<string>();
  const rows: ParsedGradeStockRow[] = [];
  let omittedNotInMasterCount = 0;

  // 4. Parse data starting immediately below the heading row (Row 6 for CSV/new report, Row 7 for legacy Excel)
  for (let i = dataStartIndex; i < rawGrid.length; i++) {
    const r = rawGrid[i] || [];
    const excelRowNum = i + 1;
    const rawName = String(r[0] ?? '').trim().replace(/\s+/g, ' ');
    const rawQtyStr = String(r[1] ?? '').trim();
    const rawUnit = sanitizeString(String(r[2] ?? '').trim(), 40);
    const rawWeightStr = String(r[3] ?? '').trim();

    // Ignore blank rows
    if (!rawName && !rawQtyStr && !rawUnit && !rawWeightStr) {
      continue;
    }

    // Ignore "Totals" / "Total" / "Grand Total" rows
    if (rawName && isTotalsRowLabel(rawName)) {
      continue;
    }

    if (!rawName) {
      rows.push({
        rowNumber: excelRowNum,
        stockKey: '',
        normalizedName: '',
        itemName: '(Blank)',
        grade,
        linkedItemCode: '',
        masterGrade: '',
        verificationStatus: 'pending_verification',
        previousQty: 0,
        newQty: 0,
        delta: 0,
        reservedQty: 0,
        projectedAvailable: 0,
        unit: rawUnit,
        weightKg: 0,
        stockDate,
        rawQty: rawQtyStr,
        rawWeight: rawWeightStr,
        status: 'error',
        error: 'Item Details (Item Name) is blank.',
      });
      continue;
    }

    const safeDisplayName = sanitizeString(rawName, 200);
    const normalizedName = normalizeStockItemName(safeDisplayName);
    const stockKey = makeStockItemKey(normalizedName);
    const existingStock = existingByNormName.get(normalizedName);
    const previousQty = existingStock ? roundStock(existingStock.stockQty) : 0;
    const reservedQty = 0;

    // Omit stock items not included in Item Master (do not include them)
    const preMatchedMasterList = masterByNormName.get(normalizedName);
    if (!preMatchedMasterList || preMatchedMasterList.length === 0) {
      if (
        existingStock &&
        existingStock.verificationStatus === 'verified' &&
        existingStock.grade !== grade
      ) {
        seenNamesInFile.add(normalizedName);
        rows.push({
          rowNumber: excelRowNum,
          stockKey,
          normalizedName,
          itemName: safeDisplayName,
          grade,
          linkedItemCode: existingStock.linkedItemCode,
          masterGrade: existingStock.grade,
          verificationStatus: 'verified',
          previousQty,
          newQty: 0,
          delta: 0,
          reservedQty,
          projectedAvailable: roundStock(previousQty - reservedQty),
          unit: rawUnit,
          weightKg: 0,
          stockDate,
          rawQty: rawQtyStr,
          rawWeight: rawWeightStr,
          status: 'wrong_grade_skip',
          error: `Belongs to ${existingStock.grade} stock — skipped in ${grade} upload.`,
        });
        continue;
      }
      omittedNotInMasterCount += 1;
      continue;
    }

    // Duplicate name check (mark BEFORE updating seen set so existing stock won't be zeroed as missing)
    if (seenNamesInFile.has(normalizedName)) {
      rows.push({
        rowNumber: excelRowNum,
        stockKey,
        normalizedName,
        itemName: safeDisplayName,
        grade,
        linkedItemCode: existingStock?.linkedItemCode || '',
        masterGrade: existingStock?.grade || '',
        verificationStatus: existingStock?.verificationStatus || 'pending_verification',
        previousQty,
        newQty: 0,
        delta: 0,
        reservedQty,
        projectedAvailable: roundStock(previousQty - reservedQty),
        unit: rawUnit,
        weightKg: 0,
        stockDate,
        rawQty: rawQtyStr,
        rawWeight: rawWeightStr,
        status: 'duplicate',
        error: `Duplicate item name "${safeDisplayName}" found in this file.`,
      });
      continue;
    }
    seenNamesInFile.add(normalizedName);

    // Quantity validation
    const cleanedQty = rawQtyStr.replace(/,/g, '').trim();
    const parsedQty = cleanedQty === '' ? Number.NaN : Number(cleanedQty);
    const cleanedWeight = rawWeightStr.replace(/,/g, '').trim();
    const parsedWeight = cleanedWeight === '' ? 0 : Number(cleanedWeight);
    const weightKg = Number.isFinite(parsedWeight) && parsedWeight >= 0 ? roundStock(parsedWeight) : 0;

    if (!Number.isFinite(parsedQty)) {
      rows.push({
        rowNumber: excelRowNum,
        stockKey,
        normalizedName,
        itemName: safeDisplayName,
        grade,
        linkedItemCode: existingStock?.linkedItemCode || '',
        masterGrade: existingStock?.grade || '',
        verificationStatus: existingStock?.verificationStatus || 'pending_verification',
        previousQty,
        newQty: 0,
        delta: 0,
        reservedQty,
        projectedAvailable: roundStock(previousQty - reservedQty),
        unit: rawUnit,
        weightKg,
        stockDate,
        rawQty: rawQtyStr,
        rawWeight: rawWeightStr,
        status: 'error',
        error: `Invalid quantity "${rawQtyStr || '(blank)'}".`,
      });
      continue;
    }

    if (parsedQty < 0) {
      rows.push({
        rowNumber: excelRowNum,
        stockKey,
        normalizedName,
        itemName: safeDisplayName,
        grade,
        linkedItemCode: existingStock?.linkedItemCode || '',
        masterGrade: existingStock?.grade || '',
        verificationStatus: existingStock?.verificationStatus || 'pending_verification',
        previousQty,
        newQty: roundStock(parsedQty),
        delta: 0,
        reservedQty,
        projectedAvailable: roundStock(previousQty - reservedQty),
        unit: rawUnit,
        weightKg,
        stockDate,
        rawQty: rawQtyStr,
        rawWeight: rawWeightStr,
        status: 'negative',
        error: `Negative quantity (${parsedQty}) is not allowed and will be skipped.`,
      });
      continue;
    }

    if (parsedQty > 100000000) {
      rows.push({
        rowNumber: excelRowNum,
        stockKey,
        normalizedName,
        itemName: safeDisplayName,
        grade,
        linkedItemCode: existingStock?.linkedItemCode || '',
        masterGrade: existingStock?.grade || '',
        verificationStatus: existingStock?.verificationStatus || 'pending_verification',
        previousQty,
        newQty: roundStock(parsedQty),
        delta: 0,
        reservedQty,
        projectedAvailable: roundStock(previousQty - reservedQty),
        unit: rawUnit,
        weightKg,
        stockDate,
        rawQty: rawQtyStr,
        rawWeight: rawWeightStr,
        status: 'error',
        error: 'Quantity exceeds maximum allowed limit (100,000,000).',
      });
      continue;
    }

    const newQty = roundStock(parsedQty);
    const delta = roundStock(newQty - previousQty);
    const projectedAvailable = newQty;

    // Match against Item Master by exact normalized Stock Item Name / Item Name
    const matchedMasterList = preMatchedMasterList;

    // Prefer a master item matching the current upload grade, otherwise pick the first matched record
    const gradeMatchedMaster = matchedMasterList.find((m) => m.itemSeries === grade);
    const oppositeMaster = matchedMasterList.find(
      (m) => (m.itemSeries === 'PR' || m.itemSeries === 'NB') && m.itemSeries !== grade
    );
    const primaryMaster = gradeMatchedMaster || oppositeMaster || matchedMasterList[0];
    const masterSeries: OrderSeries | '' =
      primaryMaster.itemSeries === 'PR' || primaryMaster.itemSeries === 'NB'
        ? primaryMaster.itemSeries
        : '';

    // Wrong upload grade (e.g., NB item in PR file) -> SKIP
    if (masterSeries && masterSeries !== grade) {
      rows.push({
        rowNumber: excelRowNum,
        stockKey,
        normalizedName,
        itemName: safeDisplayName,
        grade,
        linkedItemCode: primaryMaster.itemCode,
        masterGrade: masterSeries,
        verificationStatus: 'verified',
        previousQty,
        newQty,
        delta: 0,
        reservedQty,
        projectedAvailable: roundStock(previousQty - reservedQty),
        unit: rawUnit,
        weightKg,
        stockDate,
        rawQty: rawQtyStr,
        rawWeight: rawWeightStr,
        status: 'wrong_grade_skip',
        error: `Item Master (${primaryMaster.itemCode}) is ${masterSeries} — skipped in ${grade} upload.`,
      });
      continue;
    }

    rows.push({
      rowNumber: excelRowNum,
      stockKey,
      normalizedName,
      itemName: safeDisplayName,
      grade,
      linkedItemCode: primaryMaster.itemCode,
      masterGrade: grade,
      verificationStatus: 'verified',
      previousQty,
      newQty,
      delta,
      reservedQty,
      projectedAvailable,
      unit: rawUnit,
      weightKg,
      stockDate,
      rawQty: rawQtyStr,
      rawWeight: rawWeightStr,
      status: existingStock ? 'update' : 'new',
      error: null,
    });
  }

  // 5. Identify existing verified Item Master stock items for THIS grade that are missing from the file -> set Qty to 0
  for (const existing of existingStockItems) {
    if (existing.grade !== grade) continue;
    if (existing.verificationStatus !== 'verified' || !existing.linkedItemCode) continue;
    const norm = existing.normalizedName || normalizeStockItemName(existing.itemName);
    if (!norm || seenNamesInFile.has(norm)) continue;

    // Only include items whose current stockQty is not already 0 (or still flag as missing_zero if > 0)
    if (roundStock(existing.stockQty) > 0) {
      rows.push({
        rowNumber: 0,
        stockKey: existing.stockKey || existing.id,
        normalizedName: norm,
        itemName: existing.itemName,
        grade,
        linkedItemCode: existing.linkedItemCode || '',
        masterGrade: existing.verificationStatus === 'verified' ? grade : '',
        verificationStatus: existing.verificationStatus,
        previousQty: roundStock(existing.stockQty),
        newQty: 0,
        delta: roundStock(0 - existing.stockQty),
        reservedQty: 0,
        projectedAvailable: 0,
        unit: existing.unit || '',
        weightKg: 0,
        stockDate,
        rawQty: '0',
        rawWeight: '0',
        status: 'missing_zero',
        error: null,
      });
    }
  }

  if (rows.length === 0) {
    return {
      grade,
      stockDate,
      stockDateRaw,
      rows: [],
      fatalError:
        omittedNotInMasterCount > 0
          ? `No items in this file matched Item Master (${omittedNotInMasterCount} item${omittedNotInMasterCount === 1 ? '' : 's'} not in Item Master omitted).`
          : `No stock data rows found starting at Row ${dataStartIndex + 1}.`,
      summary: {
        ...emptySummary,
        omittedNotInMasterCount,
      },
    };
  }

  const summary = {
    totalInFile: rows.filter((r) => r.rowNumber > 0).length,
    updateCount: rows.filter((r) => r.status === 'update').length,
    newCount: rows.filter((r) => r.status === 'new').length,
    missingZeroCount: rows.filter((r) => r.status === 'missing_zero').length,
    pendingVerificationCount: 0,
    omittedNotInMasterCount,
    wrongGradeSkippedCount: rows.filter((r) => r.status === 'wrong_grade_skip').length,
    duplicateCount: rows.filter((r) => r.status === 'duplicate').length,
    negativeCount: rows.filter((r) => r.status === 'negative').length,
    errorCount: rows.filter((r) => r.status === 'error').length,
  };

  return {
    grade,
    stockDate,
    stockDateRaw,
    rows,
    fatalError: null,
    summary,
  };
}
