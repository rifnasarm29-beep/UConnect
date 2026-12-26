import ExcelJS from 'exceljs';
import {
  classifyItemSeries,
  diffItemFields,
  normalizeMatchCode,
  sanitizeCode,
  sanitizeCompanyCode,
  sanitizeString,
  validateAndSanitizeItemMaster,
  type ItemFieldDiff,
  type ItemSeriesClassification,
} from './validation.ts';
import {
  ORDER_CATEGORIES,
  type ItemMasterRecord,
  type ItemSeries,
  type OrderCategory,
  type WeightUnit,
} from '../types.ts';

export type ExistingRecordStatus = 'new' | 'existing';
export type ImportRowAction = 'insert' | 'update' | 'unchanged' | 'skip';

export interface ParsedItemImportRow {
  rowNumber: number;
  itemCode: string;
  itemName: string;
  description: string;
  category: OrderCategory;
  itemSeries: ItemSeries;
  classificationStatus: ItemSeriesClassification['status'];
  productType: string;
  colour: string;
  lengthSize: string;
  unitOfMeasurement: string;
  alumexCode: string;
  swisstekCode: string;
  stockItemName: string;
  weightUnit: WeightUnit;
  unitWeight: number;
  rawWeight: string;
  isActive: boolean;
  rawStatus: string;
  existingStatus: ExistingRecordStatus;
  importAction: ImportRowAction;
  fieldDiffs: ItemFieldDiff[];
  status: 'new' | 'existing' | 'duplicate_in_file' | 'error';
  error: string | null;
}

export interface ItemImportParseResult {
  rows: ParsedItemImportRow[];
  missingColumns: string[];
  fatalError: string | null;
}

function normalizeHeaderKey(header: string): string {
  return header
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function parseActiveStatus(raw: unknown): { value: boolean; valid: boolean; label: string } {
  if (typeof raw === 'boolean') {
    return { value: raw, valid: true, label: raw ? 'Active' : 'Inactive' };
  }
  if (typeof raw === 'number') {
    if (raw === 1) return { value: true, valid: true, label: 'Active' };
    if (raw === 0) return { value: false, valid: true, label: 'Inactive' };
    return { value: true, valid: false, label: String(raw) };
  }
  const str = String(raw ?? '').trim();
  const lower = str.toLowerCase();
  if (lower === 'active' || lower === 'true' || lower === 'yes' || lower === 'y' || lower === '1' || lower === 'enabled') {
    return { value: true, valid: true, label: 'Active' };
  }
  if (lower === 'inactive' || lower === 'false' || lower === 'no' || lower === 'n' || lower === '0' || lower === 'disabled') {
    return { value: false, valid: true, label: 'Inactive' };
  }
  return { value: true, valid: false, label: str };
}

function inferWeightUnit(uom: string): WeightUnit {
  const norm = uom.trim().toLowerCase();
  if (norm === 'kg/bar' || norm.includes('bar') || norm.includes('length') || norm.includes('profile')) {
    return 'kg/bar';
  }
  if (norm === 'kg/m' || norm === 'm' || norm === 'meter' || norm === 'metre' || norm === 'mtr' || norm.includes('/m')) {
    return 'kg/m';
  }
  return 'kg/unit';
}

function normalizeCategory(raw: string): OrderCategory {
  const trimmed = raw.trim();
  if (!trimmed) return 'Aluminium Extrusions';
  const match = ORDER_CATEGORIES.find((cat) => cat.toLowerCase() === trimmed.toLowerCase());
  if (match) return match;
  return sanitizeString(trimmed, 60) as OrderCategory;
}

function cellValueToString(val: ExcelJS.CellValue): string {
  if (val === null || val === undefined) return '';
  if (val instanceof Date) return val.toISOString().slice(0, 10);
  if (typeof val === 'object') {
    if ('text' in val && typeof val.text === 'string') return val.text;
    if ('result' in val && val.result !== undefined && val.result !== null) {
      return cellValueToString(val.result as ExcelJS.CellValue);
    }
    if ('richText' in val && Array.isArray(val.richText)) {
      return val.richText.map((r) => r.text).join('');
    }
  }
  return String(val);
}

function parseCsvLines(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '"') {
      if (inQuotes && next === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      row.push(current.trim());
      current = '';
    } else if ((ch === '\n' || ch === '\r') && !inQuotes) {
      if (ch === '\r' && next === '\n') i++;
      row.push(current.trim());
      if (row.some((cell) => cell !== '')) {
        rows.push(row);
      }
      row = [];
      current = '';
    } else {
      current += ch;
    }
  }
  if (current !== '' || row.length > 0) {
    row.push(current.trim());
    if (row.some((cell) => cell !== '')) {
      rows.push(row);
    }
  }
  return rows;
}

const COLUMN_ALIASES: Record<string, string[]> = {
  itemCode: ['itemcode', 'code', 'sku', 'itemno', 'itemnumber', 'materialcode'],
  itemName: ['itemname', 'name', 'productname', 'title'],
  description: ['itemdescription', 'description', 'desc', 'details'],
  category: ['productcategory', 'category', 'itemcategory', 'group'],
  itemSeries: ['orderseries', 'series', 'itemseries', 'prnb', 'prnbseries'],
  productType: ['producttype', 'type', 'itemtype', 'subtype'],
  colour: ['colour', 'color', 'finish', 'shade'],
  lengthSize: ['lengthsize', 'length', 'size', 'dimension', 'dimensions'],
  unitOfMeasurement: ['unitofmeasurement', 'uom', 'unit', 'weightunit', 'measure'],
  itemWeight: ['itemweight', 'weight', 'unitweight', 'masterweight', 'weightkg'],
  activeStatus: ['activeinactivestatus', 'status', 'active', 'activestatus', 'isactive', 'itemstatus'],
  alumexCode: ['alumexcode', 'alumex', 'alumexitemcode'],
  swisstekCode: ['swisstekcode', 'swisstek', 'swisstekitemcode'],
  stockItemName: ['stockitemname', 'stockname', 'stockitemdetails', 'itemdetails', 'stocklinkname'],
};

function resolveColumnMap(headers: string[]): Record<string, number> {
  const normalized = headers.map((h) => normalizeHeaderKey(h));
  const map: Record<string, number> = {};
  for (const [field, aliases] of Object.entries(COLUMN_ALIASES)) {
    const idx = normalized.findIndex((h) => aliases.includes(h));
    if (idx !== -1) {
      map[field] = idx;
    }
  }
  return map;
}

export type ExistingItemLookup = Map<
  string,
  Partial<ItemMasterRecord> & { itemCode: string }
>;

export async function parseItemImportFile(
  buffer: ArrayBuffer,
  fileName: string,
  existingItems: ExistingItemLookup
): Promise<ItemImportParseResult> {
  const lower = fileName.toLowerCase();
  let matrix: unknown[][] = [];

  if (!lower.endsWith('.xlsx') && !lower.endsWith('.csv')) {
    return {
      rows: [],
      missingColumns: [],
      fatalError: 'Unsupported file format. Please upload an .xlsx or .csv file.',
    };
  }

  try {
    if (lower.endsWith('.csv')) {
      const text = new TextDecoder('utf-8').decode(new Uint8Array(buffer));
      matrix = parseCsvLines(text);
    } else {
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(buffer);
      const sheet = workbook.worksheets[0];
      if (!sheet) {
        return {
          rows: [],
          missingColumns: [],
          fatalError: 'The uploaded Excel file does not contain any worksheet.',
        };
      }
      sheet.eachRow({ includeEmpty: false }, (excelRow) => {
        const values: unknown[] = [];
        const colCount = Math.max(excelRow.cellCount, excelRow.actualCellCount, 10);
        for (let c = 1; c <= colCount; c++) {
          const cellVal = excelRow.getCell(c).value;
          values.push(cellVal instanceof Date ? cellVal : cellValueToString(cellVal));
        }
        if (values.some((v) => String(v ?? '').trim() !== '')) {
          matrix.push(values);
        }
      });
    }
  } catch (err) {
    return {
      rows: [],
      missingColumns: [],
      fatalError:
        err instanceof Error
          ? `Unable to parse file: ${err.message}`
          : 'Unable to read the uploaded file. Please upload a valid .xlsx or .csv file.',
    };
  }

  if (matrix.length < 2) {
    return {
      rows: [],
      missingColumns: [],
      fatalError: 'File must include a header row and at least one item record.',
    };
  }

  const headerCells = matrix[0].map((v) => String(v ?? ''));
  const colMap = resolveColumnMap(headerCells);
  const requiredFields: [string, string][] = [
    ['itemCode', 'Item Code'],
    ['itemName', 'Item Name'],
    ['itemWeight', 'Item Weight'],
  ];

  const missingColumns = requiredFields
    .filter(([key]) => colMap[key] === undefined)
    .map(([, label]) => label);

  if (missingColumns.length > 0) {
    return {
      rows: [],
      missingColumns,
      fatalError: `Missing required columns: ${missingColumns.join(', ')}. Download the Item Master template for the exact column format.`,
    };
  }

  const seenInFile = new Set<string>();
  const seenCompanyCodesInFile = new Map<string, string>(); // normalized alt code -> itemCode
  // O(1) uniqueness index mapping normalized itemCode, alumexCode, and swisstekCode -> owning itemCode
  const existingCodeOwners = new Map<string, string>();
  for (const item of existingItems.values()) {
    const ownerCode = normalizeMatchCode(item.itemCode);
    if (!ownerCode) continue;
    existingCodeOwners.set(ownerCode, item.itemCode);
    const normExAlumex = normalizeMatchCode(item.alumexCode);
    if (normExAlumex && !existingCodeOwners.has(normExAlumex)) {
      existingCodeOwners.set(normExAlumex, item.itemCode);
    }
    const normExSwisstek = normalizeMatchCode(item.swisstekCode);
    if (normExSwisstek && !existingCodeOwners.has(normExSwisstek)) {
      existingCodeOwners.set(normExSwisstek, item.itemCode);
    }
  }
  const rows: ParsedItemImportRow[] = [];

  for (let i = 1; i < matrix.length; i++) {
    const rawRow = matrix[i];
    const readStr = (key: string): string => {
      const idx = colMap[key];
      if (idx === undefined) return '';
      const raw = rawRow[idx];
      if (raw instanceof Date) return raw.toISOString().slice(0, 10);
      return String(raw ?? '').trim();
    };

    const rawItemCode = readStr('itemCode');
    const rawItemName = readStr('itemName');
    const rawDescription = readStr('description');
    const rawCategory = readStr('category');
    const rawSeries = readStr('itemSeries').toUpperCase();
    const rawProductType = readStr('productType');
    const rawColour = readStr('colour');
    const rawLengthSize = readStr('lengthSize');
    const rawUom = readStr('unitOfMeasurement');
    const rawAlumexCode = readStr('alumexCode');
    const rawSwisstekCode = readStr('swisstekCode');
    const rawStockItemName = readStr('stockItemName');
    const rawWeight = readStr('itemWeight');
    const rawStatus =
      colMap.activeStatus !== undefined ? readStr('activeStatus') : 'Active';

    // Skip completely empty rows
    if (
      !rawItemCode &&
      !rawItemName &&
      !rawDescription &&
      !rawWeight &&
      !rawCategory &&
      !rawProductType
    ) {
      continue;
    }

    const rowErrors: string[] = [];

    if (!rawItemCode) {
      rowErrors.push('Item Code is mandatory.');
    }
    if (!rawItemName) {
      rowErrors.push('Item Name is mandatory.');
    }

    // Look up existing item by normalized uppercase Item Code
    const candidateCode = sanitizeCode(rawItemCode);
    const existingItem = candidateCode ? existingItems.get(candidateCode) : undefined;
    const isExisting = Boolean(existingItem);

    // Validate weight strictly
    const cleanedWeightStr = rawWeight.replace(/,/g, '').trim();
    const parsedWeight = cleanedWeightStr === '' ? Number.NaN : Number(cleanedWeightStr);
    if (cleanedWeightStr === '') {
      rowErrors.push('Item Weight is mandatory.');
    } else if (!Number.isFinite(parsedWeight) || parsedWeight < 0 || parsedWeight > 100000) {
      rowErrors.push('Item Weight must be a valid non-negative number (0 to 100,000).');
    }

    // Validate Active / Inactive status (preserve existing if blank on update; default Active if column omitted)
    let resolvedIsActive = isExisting ? (existingItem?.isActive ?? true) : true;
    let activeLabel = resolvedIsActive ? 'Active' : 'Inactive';
    if (colMap.activeStatus !== undefined) {
      if (rawStatus === '') {
        if (!isExisting) {
          rowErrors.push('Invalid status "(blank)". Use Active or Inactive.');
          activeLabel = '(blank)';
        }
      } else {
        const activeParsed = parseActiveStatus(rawStatus);
        if (!activeParsed.valid) {
          rowErrors.push(`Invalid status "${rawStatus}". Use Active or Inactive.`);
          activeLabel = rawStatus;
        } else {
          resolvedIsActive = activeParsed.value;
          activeLabel = activeParsed.label;
        }
      }
    }

    // Automatically derive PR/NB classification:
    // Primary rule: distinct token in Item Name; Secondary fallback: Item Code ending in -PR / -NB
    const autoClassification = classifyItemSeries(rawItemName, candidateCode || rawItemCode);
    let resolvedSeries: ItemSeries = autoClassification.series;
    let classificationStatus: ItemSeriesClassification['status'] = autoClassification.status;

    if (autoClassification.status === 'conflict') {
      rowErrors.push(
        `${autoClassification.reason} Manual review required before importing.`
      );
      resolvedSeries = '';
    } else if (rawSeries !== '' && rawSeries !== 'PR' && rawSeries !== 'NB') {
      rowErrors.push(`Invalid Order Series "${rawSeries}". Use PR, NB, or leave blank.`);
    }

    // Preserve existing optional fields when Excel cells are blank on update
    const resolvedDescription =
      rawDescription || (isExisting && existingItem?.description ? existingItem.description : rawItemName);
    const resolvedCategory =
      rawCategory
        ? normalizeCategory(rawCategory)
        : isExisting && existingItem?.category
          ? (existingItem.category as OrderCategory)
          : normalizeCategory('');
    const resolvedProductType =
      rawProductType || (isExisting ? existingItem?.productType || '' : '');
    const resolvedColour =
      rawColour || (isExisting ? existingItem?.colour || '' : '');
    const resolvedLengthSize =
      rawLengthSize || (isExisting ? existingItem?.lengthSize || '' : '');
    const resolvedWeightUnit =
      rawUom
        ? inferWeightUnit(rawUom)
        : isExisting && existingItem?.weightUnit
          ? existingItem.weightUnit
          : inferWeightUnit('');
    const resolvedUom = sanitizeString(
      rawUom || (isExisting ? existingItem?.unitOfMeasurement || existingItem?.weightUnit || '' : resolvedWeightUnit),
      40
    );
    const resolvedAlumexCode =
      colMap.alumexCode !== undefined && rawAlumexCode !== ''
        ? sanitizeCompanyCode(rawAlumexCode)
        : isExisting
          ? sanitizeCompanyCode(existingItem?.alumexCode)
          : '';
    const resolvedSwisstekCode =
      colMap.swisstekCode !== undefined && rawSwisstekCode !== ''
        ? sanitizeCompanyCode(rawSwisstekCode)
        : isExisting
          ? sanitizeCompanyCode(existingItem?.swisstekCode)
          : '';
    const resolvedStockItemName =
      colMap.stockItemName !== undefined && rawStockItemName !== ''
        ? sanitizeString(rawStockItemName.replace(/\s+/g, ' '), 200)
        : isExisting
          ? sanitizeString(existingItem?.stockItemName || '', 200)
          : '';

    const validation = validateAndSanitizeItemMaster({
      itemCode: rawItemCode,
      itemName: rawItemName,
      description: resolvedDescription,
      unitWeight: Number.isFinite(parsedWeight) ? parsedWeight : 0,
      weightUnit: resolvedWeightUnit,
      category: resolvedCategory,
      itemSeries: resolvedSeries,
      productType: resolvedProductType,
      colour: resolvedColour,
      lengthSize: resolvedLengthSize,
      unitOfMeasurement: resolvedUom,
      alumexCode: resolvedAlumexCode,
      swisstekCode: resolvedSwisstekCode,
      stockItemName: resolvedStockItemName,
      isActive: resolvedIsActive,
    });

    if (validation.error && rawItemCode && rawItemName && Number.isFinite(parsedWeight)) {
      rowErrors.push(validation.error);
    }

    const normalizedCode = validation.sanitized.itemCode || candidateCode;
    const normSelf = normalizeMatchCode(normalizedCode);
    const normAlumex = normalizeMatchCode(validation.sanitized.alumexCode);
    const normSwisstek = normalizeMatchCode(validation.sanitized.swisstekCode);

    if (normAlumex && normSwisstek && normAlumex === normSwisstek) {
      rowErrors.push(
        `Alumex Code and Swisstek Code cannot be identical ("${validation.sanitized.alumexCode}").`
      );
    }
    if (normAlumex) {
      const owner = existingCodeOwners.get(normAlumex);
      if (owner && normalizeMatchCode(owner) !== normSelf) {
        rowErrors.push(
          `Alumex Code "${validation.sanitized.alumexCode}" is already assigned to Ultra item "${owner}". Each alternative code must map to only one Ultra item.`
        );
      }
    }
    if (normSwisstek) {
      const owner = existingCodeOwners.get(normSwisstek);
      if (owner && normalizeMatchCode(owner) !== normSelf) {
        rowErrors.push(
          `Swisstek Code "${validation.sanitized.swisstekCode}" is already assigned to Ultra item "${owner}". Each alternative code must map to only one Ultra item.`
        );
      }
    }
    if (normAlumex) {
      const owner = seenCompanyCodesInFile.get(normAlumex);
      if (owner && owner !== normalizedCode) {
        rowErrors.push(`Duplicate Alumex Code "${validation.sanitized.alumexCode}" in uploaded file (also used on "${owner}").`);
      }
    }
    if (normSwisstek) {
      const owner = seenCompanyCodesInFile.get(normSwisstek);
      if (owner && owner !== normalizedCode) {
        rowErrors.push(`Duplicate Swisstek Code "${validation.sanitized.swisstekCode}" in uploaded file (also used on "${owner}").`);
      }
    }
    let status: ParsedItemImportRow['status'] = 'new';
    let error: string | null = rowErrors.length > 0 ? rowErrors.join(' ') : null;
    let fieldDiffs: ItemFieldDiff[] = [];
    let importAction: ImportRowAction = 'insert';

    if (error) {
      status = 'error';
      importAction = 'skip';
    } else if (seenInFile.has(normalizedCode)) {
      status = 'duplicate_in_file';
      importAction = 'skip';
      error = `Duplicate Item Code "${normalizedCode}" inside uploaded file.`;
    } else if (existingItem) {
      status = 'existing';
      fieldDiffs = diffItemFields(
        {
          itemName: existingItem.itemName || '',
          description: existingItem.description || '',
          category: existingItem.category || 'Aluminium Extrusions',
          itemSeries: existingItem.itemSeries || '',
          productType: existingItem.productType || '',
          colour: existingItem.colour || '',
          lengthSize: existingItem.lengthSize || '',
          unitOfMeasurement: existingItem.unitOfMeasurement || '',
          alumexCode: existingItem.alumexCode || '',
          swisstekCode: existingItem.swisstekCode || '',
          stockItemName: existingItem.stockItemName || '',
          unitWeight: Number(existingItem.unitWeight || 0),
          weightUnit: existingItem.weightUnit || 'kg/bar',
          isActive: existingItem.isActive ?? true,
        },
        {
          itemName: validation.sanitized.itemName,
          description: validation.sanitized.description,
          category: validation.sanitized.category,
          itemSeries: validation.sanitized.itemSeries,
          productType: validation.sanitized.productType,
          colour: validation.sanitized.colour,
          lengthSize: validation.sanitized.lengthSize,
          unitOfMeasurement: validation.sanitized.unitOfMeasurement,
          alumexCode: validation.sanitized.alumexCode,
          swisstekCode: validation.sanitized.swisstekCode,
          stockItemName: validation.sanitized.stockItemName,
          unitWeight: validation.sanitized.unitWeight,
          weightUnit: validation.sanitized.weightUnit,
          isActive: validation.sanitized.isActive,
        }
      );
      importAction = fieldDiffs.length > 0 ? 'update' : 'unchanged';
    } else {
      status = 'new';
      importAction = 'insert';
    }

    if (normalizedCode) {
      seenInFile.add(normalizedCode);
      if (normAlumex && !seenCompanyCodesInFile.has(normAlumex)) {
        seenCompanyCodesInFile.set(normAlumex, normalizedCode);
      }
      if (normSwisstek && !seenCompanyCodesInFile.has(normSwisstek)) {
        seenCompanyCodesInFile.set(normSwisstek, normalizedCode);
      }
    }

    rows.push({
      rowNumber: i + 1,
      itemCode: normalizedCode || rawItemCode,
      itemName: validation.sanitized.itemName || rawItemName,
      description: validation.sanitized.description || resolvedDescription,
      category: validation.sanitized.category || resolvedCategory,
      itemSeries: validation.sanitized.itemSeries,
      classificationStatus,
      productType: validation.sanitized.productType,
      colour: validation.sanitized.colour,
      lengthSize: validation.sanitized.lengthSize,
      unitOfMeasurement: validation.sanitized.unitOfMeasurement || resolvedUom,
      alumexCode: validation.sanitized.alumexCode,
      swisstekCode: validation.sanitized.swisstekCode,
      stockItemName: validation.sanitized.stockItemName,
      weightUnit: validation.sanitized.weightUnit,
      unitWeight: Number.isFinite(parsedWeight) ? validation.sanitized.unitWeight : 0,
      rawWeight,
      isActive: resolvedIsActive,
      rawStatus: activeLabel,
      existingStatus: isExisting ? 'existing' : 'new',
      importAction,
      fieldDiffs,
      status,
      error,
    });
  }

  return {
    rows,
    missingColumns: [],
    fatalError: null,
  };
}

export async function buildItemTemplateExcelBuffer(): Promise<ArrayBuffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Ultra Aluminium Pvt Ltd — UConnect';
  const sheet = wb.addWorksheet('Item Master');

  sheet.columns = [
    { header: 'Item Code', key: 'itemCode', width: 18 },
    { header: 'Item Name', key: 'itemName', width: 32 },
    { header: 'Item Description', key: 'description', width: 42 },
    { header: 'Product Category', key: 'category', width: 24 },
    { header: 'Product Type', key: 'productType', width: 20 },
    { header: 'Colour', key: 'colour', width: 16 },
    { header: 'Length / Size', key: 'lengthSize', width: 16 },
    { header: 'Unit of Measurement', key: 'unitOfMeasurement', width: 20 },
    { header: 'Item Weight', key: 'itemWeight', width: 14 },
    { header: 'Active / Inactive Status', key: 'activeStatus', width: 22 },
    { header: 'Order Series', key: 'itemSeries', width: 16 },
    { header: 'Alumex Code', key: 'alumexCode', width: 22 },
    { header: 'Swisstek Code', key: 'swisstekCode', width: 22 },
    { header: 'Stock Item Name', key: 'stockItemName', width: 34 },
  ];

  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  headerRow.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF0F172A' },
  };

  sheet.addRow({
    itemCode: '80-SW-01-BLK-21-NB',
    itemName: 'Ultra 80 SW 01 (BLK905)',
    description: 'Ultra 80 SW 01 (BLK905) Sliding Window Profile (21ft)',
    category: 'Architectural Profiles',
    productType: 'Extrusion',
    colour: 'Black',
    lengthSize: '21ft',
    unitOfMeasurement: 'kg/bar',
    itemWeight: 4.15,
    activeStatus: 'Active',
    itemSeries: 'NB',
    alumexCode: '80S-2001 BLK 21 NB',
    swisstekCode: 'SW-8012 BLK 21 NB',
    stockItemName: '',
  });

  sheet.addRow({
    itemCode: 'UA-CSM-220',
    itemName: 'Casement Sash Section',
    description: 'Heavy Duty Casement Window Sash Section 6063-T5 (6.0m)',
    category: 'Aluminium Extrusions',
    productType: 'Window Profile',
    colour: 'Anodized Bronze',
    lengthSize: '6.0m',
    unitOfMeasurement: 'kg/bar',
    itemWeight: 5.25,
    activeStatus: 'Active',
    itemSeries: 'NB',
    alumexCode: '',
    swisstekCode: '',
    stockItemName: '',
  });

  sheet.addRow({
    itemCode: 'UA-SHT-3MM',
    itemName: 'Aluminium Sheet 3mm',
    description: '6061-T6 Aluminium Sheet 3mm (1220x2440mm)',
    category: 'Sheets & Plates',
    productType: 'Flat Sheet',
    colour: 'Natural Silver',
    lengthSize: '1220x2440mm',
    unitOfMeasurement: 'kg/unit',
    itemWeight: 24.15,
    activeStatus: 'Inactive',
    itemSeries: 'PR',
    alumexCode: '',
    swisstekCode: '',
    stockItemName: '',
  });

  return wb.xlsx.writeBuffer();
}

export function generateItemImportRefNumber(): string {
  const now = new Date();
  const datePart = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
  const rand = Math.random().toString(36).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5).padEnd(5, '0');
  return `IMP-ITM-${datePart}-${rand}`;
}
