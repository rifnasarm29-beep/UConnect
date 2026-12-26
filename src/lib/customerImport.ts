import ExcelJS from 'exceljs';
import {
  diffCustomerFields,
  normalizeIsoDate,
  sanitizeCode,
  todayIsoDate,
  validateAndSanitizeCustomerMaster,
  type CustomerFieldDiff,
} from './validation.ts';
import type { CustomerMasterRecord } from '../types.ts';

export type CustomerExistingStatus = 'new' | 'existing';
export type CustomerImportAction = 'insert' | 'update' | 'unchanged' | 'skip';

export interface ParsedCustomerImportRow {
  rowNumber: number;
  dealerId: string;
  dealerName: string;
  region: string;
  mc: string;
  asm: string;
  cluster: string;
  isActive: boolean;
  createdDate: string;
  email: string;
  phone: string;
  address: string;
  taxId: string;
  existingStatus: CustomerExistingStatus;
  importAction: CustomerImportAction;
  fieldDiffs: CustomerFieldDiff[];
  status: 'new' | 'existing' | 'duplicate_in_file' | 'error';
  error: string | null;
}

export interface CustomerImportParseResult {
  rows: ParsedCustomerImportRow[];
  missingColumns: string[];
  fatalError: string | null;
}

function normalizeHeaderKey(header: string): string {
  return header
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function parseActiveBoolean(raw: unknown): { value: boolean; valid: boolean } {
  if (typeof raw === 'boolean') return { value: raw, valid: true };
  if (typeof raw === 'number') {
    if (raw === 1) return { value: true, valid: true };
    if (raw === 0) return { value: false, valid: true };
  }
  const str = String(raw ?? '').trim().toLowerCase();
  if (str === '' || str === 'active' || str === 'true' || str === 'yes' || str === 'y' || str === '1' || str === 'enabled') {
    return { value: true, valid: true };
  }
  if (str === 'inactive' || str === 'false' || str === 'no' || str === 'n' || str === '0' || str === 'disabled') {
    return { value: false, valid: true };
  }
  return { value: true, valid: false };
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
  dealerId: ['dealerid', 'dealer_id', 'customercode', 'dealercode', 'id'],
  dealerName: ['dealername', 'dealer_name', 'customername', 'name'],
  region: ['region', 'salesregion'],
  mc: ['mc', 'mcclassification', 'classification'],
  asm: ['asm', 'areasalesmanager'],
  cluster: ['cluster', 'salescluster'],
  active: ['active', 'status', 'activestatus', 'isactive'],
  createdDate: ['createddate', 'createdon', 'createdat', 'date'],
  email: ['email', 'emailaddress'],
  phone: ['phone', 'mobile', 'contact'],
  address: ['address', 'shippingaddress', 'deliveryaddress'],
  taxId: ['taxid', 'gst', 'gstin', 'vat'],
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

export type ExistingCustomerLookup = Map<
  string,
  Partial<CustomerMasterRecord> & { dealerId: string }
>;

export async function parseCustomerImportFile(
  buffer: ArrayBuffer,
  fileName: string,
  existingCustomers: ExistingCustomerLookup
): Promise<CustomerImportParseResult> {
  const lower = fileName.toLowerCase();
  let matrix: unknown[][] = [];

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
        const colCount = Math.max(excelRow.cellCount, excelRow.actualCellCount, 8);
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
      fatalError: 'File must include a header row and at least one dealer record.',
    };
  }

  const headerCells = matrix[0].map((v) => String(v ?? ''));
  const colMap = resolveColumnMap(headerCells);
  const requiredFields: [string, string][] = [
    ['dealerId', 'Dealer ID'],
    ['dealerName', 'Dealer Name'],
    ['region', 'Region'],
    ['mc', 'MC'],
    ['asm', 'ASM'],
    ['cluster', 'Cluster'],
  ];

  const missingColumns = requiredFields
    .filter(([key]) => colMap[key] === undefined)
    .map(([, label]) => label);

  if (missingColumns.length > 0) {
    return {
      rows: [],
      missingColumns,
      fatalError: `Missing required columns: ${missingColumns.join(', ')}.`,
    };
  }

  const seenInFile = new Set<string>();
  const rows: ParsedCustomerImportRow[] = [];

  for (let i = 1; i < matrix.length; i++) {
    const rawRow = matrix[i];
    const readStr = (key: string): string => {
      const idx = colMap[key];
      if (idx === undefined) return '';
      const raw = rawRow[idx];
      if (raw instanceof Date) return raw.toISOString().slice(0, 10);
      return String(raw ?? '').trim();
    };

    const rawDealerId = readStr('dealerId');
    const rawDealerName = readStr('dealerName');
    const rawRegion = readStr('region');
    const rawMc = readStr('mc');
    const rawAsm = readStr('asm');
    const rawCluster = readStr('cluster');

    // Skip completely empty rows
    if (!rawDealerId && !rawDealerName && !rawRegion && !rawMc && !rawAsm && !rawCluster) {
      continue;
    }

    const candidateId = sanitizeCode(rawDealerId);
    const existingCustomer = candidateId ? existingCustomers.get(candidateId) : undefined;
    const isExisting = Boolean(existingCustomer);

    const activeIdx = colMap.active;
    const rawActiveVal = activeIdx !== undefined ? rawRow[activeIdx] : '';
    const isActiveBlank = String(rawActiveVal ?? '').trim() === '';
    const activeParsed =
      isExisting && isActiveBlank
        ? { value: existingCustomer?.isActive ?? true, valid: true }
        : parseActiveBoolean(activeIdx !== undefined ? rawActiveVal : 'Active');

    const createdRaw = colMap.createdDate !== undefined ? rawRow[colMap.createdDate] : '';
    const createdDate = isExisting && existingCustomer?.createdDate
      ? existingCustomer.createdDate
      : normalizeIsoDate(createdRaw || todayIsoDate(), todayIsoDate());

    // Preserve existing optional fields when Excel cells are blank on update
    const rawEmail = readStr('email');
    const rawPhone = readStr('phone');
    const rawAddress = readStr('address');
    const rawTaxId = readStr('taxId');

    const resolvedEmail = rawEmail || (isExisting ? existingCustomer?.email || '' : '');
    const resolvedPhone = rawPhone || (isExisting ? existingCustomer?.phone || '' : '');
    const resolvedAddress = rawAddress || (isExisting ? existingCustomer?.address || '' : '');
    const resolvedTaxId = rawTaxId || (isExisting ? existingCustomer?.taxId || '' : '');

    const validation = validateAndSanitizeCustomerMaster({
      dealerId: rawDealerId,
      dealerName: rawDealerName,
      region: rawRegion,
      mc: rawMc,
      asm: rawAsm,
      cluster: rawCluster,
      isActive: activeParsed.value,
      createdDate,
      email: resolvedEmail,
      phone: resolvedPhone,
      address: resolvedAddress,
      taxId: resolvedTaxId,
    });

    const normalizedId = validation.sanitized.dealerId || candidateId;
    let status: ParsedCustomerImportRow['status'] = 'new';
    let error: string | null = validation.error;
    let fieldDiffs: CustomerFieldDiff[] = [];
    let importAction: CustomerImportAction = 'insert';

    if (!activeParsed.valid && !error) {
      error = 'Active column must be Active / Inactive (or True / False).';
    }

    if (error) {
      status = 'error';
      importAction = 'skip';
    } else if (seenInFile.has(normalizedId)) {
      status = 'duplicate_in_file';
      importAction = 'skip';
      error = `Duplicate Dealer ID "${normalizedId}" inside uploaded file.`;
    } else if (existingCustomer) {
      status = 'existing';
      fieldDiffs = diffCustomerFields(
        {
          dealerName: existingCustomer.dealerName || '',
          region: existingCustomer.region || '',
          mc: existingCustomer.mc || '',
          asm: existingCustomer.asm || '',
          cluster: existingCustomer.cluster || '',
          isActive: existingCustomer.isActive ?? true,
          email: existingCustomer.email || '',
          phone: existingCustomer.phone || '',
          address: existingCustomer.address || '',
          taxId: existingCustomer.taxId || '',
        },
        {
          dealerName: validation.sanitized.dealerName,
          region: validation.sanitized.region,
          mc: validation.sanitized.mc,
          asm: validation.sanitized.asm,
          cluster: validation.sanitized.cluster,
          isActive: validation.sanitized.isActive,
          email: validation.sanitized.email,
          phone: validation.sanitized.phone,
          address: validation.sanitized.address,
          taxId: validation.sanitized.taxId,
        }
      );
      importAction = fieldDiffs.length > 0 ? 'update' : 'unchanged';
    } else {
      status = 'new';
      importAction = 'insert';
    }

    if (normalizedId) {
      seenInFile.add(normalizedId);
    }

    rows.push({
      rowNumber: i + 1,
      dealerId: normalizedId || rawDealerId,
      dealerName: validation.sanitized.dealerName || rawDealerName,
      region: validation.sanitized.region || rawRegion,
      mc: validation.sanitized.mc || rawMc,
      asm: validation.sanitized.asm || rawAsm,
      cluster: validation.sanitized.cluster || rawCluster,
      isActive: validation.sanitized.isActive,
      createdDate: validation.sanitized.createdDate,
      email: validation.sanitized.email,
      phone: validation.sanitized.phone,
      address: validation.sanitized.address,
      taxId: validation.sanitized.taxId,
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

export async function buildCustomerTemplateExcelBuffer(): Promise<ArrayBuffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Ultra Aluminium Pvt Ltd — UConnect';
  const sheet = wb.addWorksheet('Customer Master');

  sheet.columns = [
    { header: 'Dealer ID', key: 'dealerId', width: 18 },
    { header: 'Dealer Name', key: 'dealerName', width: 38 },
    { header: 'Region', key: 'region', width: 18 },
    { header: 'MC', key: 'mc', width: 16 },
    { header: 'ASM', key: 'asm', width: 24 },
    { header: 'Cluster', key: 'cluster', width: 20 },
    { header: 'Active', key: 'active', width: 14 },
    { header: 'Created Date', key: 'createdDate', width: 16 },
  ];

  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  headerRow.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF0F172A' },
  };

  sheet.addRow({
    dealerId: 'DLR-WEST-001',
    dealerName: 'Metro Facade & Glazing Systems Pvt Ltd',
    region: 'West',
    mc: 'MC-A',
    asm: 'Rajesh Sharma',
    cluster: 'Pune Metro',
    active: 'Active',
    createdDate: todayIsoDate(),
  });

  sheet.addRow({
    dealerId: 'DLR-SOUTH-002',
    dealerName: 'Skyline Architectural Builders',
    region: 'South',
    mc: 'MC-B',
    asm: 'Anitha Nair',
    cluster: 'Bengaluru East',
    active: 'Active',
    createdDate: todayIsoDate(),
  });

  return wb.xlsx.writeBuffer();
}

export function generateCustomerImportRefNumber(): string {
  const now = new Date();
  const datePart = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
  const rand = Math.random().toString(36).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5).padEnd(5, '0');
  return `IMP-CUS-${datePart}-${rand}`;
}
