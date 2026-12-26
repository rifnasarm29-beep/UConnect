import ExcelJS from 'exceljs';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import { COMPANY_NAME, type OrderLineItem, type OrderRecord } from '../types.ts';

export interface OrderDocumentPayload {
  order: Pick<
    OrderRecord,
    | 'orderNumber'
    | 'series'
    | 'orderDate'
    | 'deliveryDate'
    | 'customerCode'
    | 'customerName'
    | 'customerEmail'
    | 'customerPhone'
    | 'shippingAddress'
    | 'salesExecutiveId'
    | 'salesExecutiveName'
    | 'createdByEmail'
    | 'narration'
    | 'status'
    | 'priority'
    | 'quantity'
    | 'totalWeight'
    | 'discountPercentage'
    | 'assignedStaffName'
    | 'specialTag'
    | 'convertShortStockToPr'
    | 'adminConfirmedBy'
    | 'adminConfirmedAt'
  >;
  lines: OrderLineItem[];
}

function fmtWeight(kg: number | undefined): string {
  return `${Number(kg || 0).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 3,
  })} kg`;
}

function resolveDiscountPercentage(order: OrderDocumentPayload['order']): number {
  return typeof order.discountPercentage === 'number' && Number.isFinite(order.discountPercentage)
    ? Number(Math.min(100, Math.max(0, order.discountPercentage)).toFixed(2))
    : 0;
}

function appendOrderToPdf(doc: jsPDF, payload: OrderDocumentPayload, isFirstPage: boolean): void {
  if (!isFirstPage) {
    doc.addPage();
  }

  const { order, lines } = payload;

  // Header Banner
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(16);
  doc.setTextColor(15, 23, 42);
  doc.text(COMPANY_NAME, 14, 18);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9.5);
  doc.setTextColor(71, 85, 105);
  doc.text('SALES ORDER DOCUMENT', 14, 24);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(12);
  doc.setTextColor(15, 23, 42);
  doc.text(`Serial No: ${order.orderNumber}`, 196, 18, { align: 'right' });

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(71, 85, 105);
  doc.text(`Order Date: ${order.orderDate || '—'}`, 196, 24, { align: 'right' });
  doc.text(`Expected Delivery: ${order.deliveryDate || 'Pending Admin Schedule'}`, 196, 29, {
    align: 'right',
  });

  doc.setDrawColor(226, 232, 240);
  doc.line(14, 33, 196, 33);

  // Two-column metadata block
  doc.setFontSize(9);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(15, 23, 42);
  doc.text('Customer Details', 14, 40);
  doc.text('Sales Executive & Status', 110, 40);

  doc.setFont('helvetica', 'normal');
  doc.setTextColor(51, 65, 85);
  const customerLines = [
    `${order.customerName}${order.customerCode ? ` (${order.customerCode})` : ''}`,
    `Email: ${order.customerEmail}`,
    `Phone: ${order.customerPhone || '—'}`,
    `Address: ${order.shippingAddress}`,
  ];
  doc.text(doc.splitTextToSize(customerLines.join('\n'), 90), 14, 45);

  const execLines = [
    `Sales Executive: ${order.salesExecutiveName || order.createdByEmail}`,
    `Assigned Staff: ${order.assignedStaffName || 'Mamthooh'}`,
    `Status: ${order.status.replace(/_/g, ' ').toUpperCase()}`,
    `Series: ${order.series || 'PR'} · Priority: ${order.priority.toUpperCase()}`,
  ];
  if (order.specialTag) {
    execLines.push(`Special Tag: ${order.specialTag}`);
  }
  if (order.series === 'NB') {
    execLines.push(
      `Short Stock → PR: ${order.convertShortStockToPr ? 'Yes (Convert)' : 'No (NB Only)'}`
    );
  }
  if (order.adminConfirmedBy) {
    execLines.push(`Admin Confirmed By: ${order.adminConfirmedBy}`);
  }
  doc.text(doc.splitTextToSize(execLines.join('\n'), 86), 110, 45);

  let tableStartY = 72;
  if (order.narration) {
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(15, 23, 42);
    doc.text('Narration / Remarks:', 14, 71);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(51, 65, 85);
    const wrapped = doc.splitTextToSize(order.narration, 182);
    doc.text(wrapped, 14, 76);
    tableStartY = 78 + wrapped.length * 4.5;
  }

  const effectiveLines: OrderLineItem[] =
    lines.length > 0
      ? lines
      : [
          {
            lineNumber: 1,
            itemCode: 'ITEM',
            itemName: 'Order Line Summary',
            quantity: order.quantity,
            masterWeight: 0,
            totalWeight: order.totalWeight || 0,
          },
        ];

  autoTable(doc, {
    startY: tableStartY,
    head: [['#', 'Item Code', 'Item Description', 'Qty', 'Master Wt (kg)', 'Total Wt (kg)']],
    body: effectiveLines.map((line) => [
      String(line.lineNumber),
      line.itemCode,
      line.itemName,
      line.quantity.toLocaleString(),
      line.masterWeight.toFixed(3),
      line.totalWeight.toFixed(3),
    ]),
    styles: { fontSize: 8.5, cellPadding: 2.5, textColor: [30, 41, 59] },
    headStyles: { fillColor: [15, 23, 42], textColor: [255, 255, 255], fontStyle: 'bold' },
    columnStyles: {
      0: { halign: 'right', cellWidth: 12 },
      1: { cellWidth: 34 },
      3: { halign: 'right', cellWidth: 22 },
      4: { halign: 'right', cellWidth: 28 },
      5: { halign: 'right', cellWidth: 28 },
    },
    margin: { left: 14, right: 14 },
  });

  const finalY =
    (doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ??
    tableStartY + 20;

  let drawY = finalY + 8;
  if (drawY > 250) {
    doc.addPage();
    drawY = 20;
  }

  const totalQty = effectiveLines.reduce((s, l) => s + l.quantity, 0);
  const totalWt = effectiveLines.reduce((s, l) => s + l.totalWeight, 0);
  const discountPercentage = resolveDiscountPercentage(order);

  doc.setDrawColor(226, 232, 240);
  doc.setFillColor(248, 250, 252);
  doc.roundedRect(14, drawY, 182, 26, 2, 2, 'FD');

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);
  doc.setTextColor(15, 23, 42);
  doc.text('Sales Order Summary', 18, drawY + 7);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(51, 65, 85);
  doc.text(`Total Line Items: ${effectiveLines.length}`, 18, drawY + 14);
  doc.text(`Total Item Quantity: ${totalQty.toLocaleString()}`, 18, drawY + 20);

  doc.text(`Total Item Weight: ${fmtWeight(totalWt)}`, 192, drawY + 14, {
    align: 'right',
  });
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(15, 23, 42);
  doc.text(`Order Discount (%): ${discountPercentage.toFixed(2)}%`, 192, drawY + 20, {
    align: 'right',
  });
}

export function buildSingleOrderPdfArrayBuffer(payload: OrderDocumentPayload): ArrayBuffer {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  appendOrderToPdf(doc, payload, true);
  return doc.output('arraybuffer');
}

export function buildCombinedOrdersPdfArrayBuffer(payloads: OrderDocumentPayload[]): ArrayBuffer {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  payloads.forEach((payload, index) => {
    appendOrderToPdf(doc, payload, index === 0);
  });
  return doc.output('arraybuffer');
}

export async function buildOrdersExcelArrayBuffer(payloads: OrderDocumentPayload[]): Promise<ArrayBuffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = COMPANY_NAME;
  workbook.created = new Date();

  const summarySheet = workbook.addWorksheet('Sales Orders Summary');
  summarySheet.columns = [
    { header: 'Serial Number', key: 'orderNumber', width: 20 },
    { header: 'Series', key: 'series', width: 10 },
    { header: 'Order Date', key: 'orderDate', width: 14 },
    { header: 'Delivery Date', key: 'deliveryDate', width: 16 },
    { header: 'Customer Code', key: 'customerCode', width: 16 },
    { header: 'Customer Name', key: 'customerName', width: 28 },
    { header: 'Customer Email', key: 'customerEmail', width: 26 },
    { header: 'Sales Executive', key: 'salesExecutiveName', width: 24 },
    { header: 'Assigned Staff', key: 'assignedStaffName', width: 20 },
    { header: 'Special Tag', key: 'specialTag', width: 20 },
    { header: 'Short Stock -> PR', key: 'convertShortStockToPr', width: 18 },
    { header: 'Status', key: 'status', width: 24 },
    { header: 'Line Count', key: 'lineCount', width: 12 },
    { header: 'Total Qty', key: 'totalQty', width: 12 },
    { header: 'Total Weight (kg)', key: 'totalWeight', width: 18 },
    { header: 'Order Discount (%)', key: 'discountPercentage', width: 18 },
    { header: 'Narration', key: 'narration', width: 38 },
  ];

  summarySheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  summarySheet.getRow(1).fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF0F172A' },
  };

  const linesSheet = workbook.addWorksheet('Sales Order Line Items');
  linesSheet.columns = [
    { header: 'Sales Order No', key: 'orderNumber', width: 20 },
    { header: 'Order Date', key: 'orderDate', width: 14 },
    { header: 'Delivery Date', key: 'deliveryDate', width: 16 },
    { header: 'Customer Name', key: 'customerName', width: 28 },
    { header: 'Sales Executive', key: 'salesExecutiveName', width: 24 },
    { header: 'Line #', key: 'lineNumber', width: 10 },
    { header: 'Item Code', key: 'itemCode', width: 18 },
    { header: 'Item Description', key: 'itemName', width: 38 },
    { header: 'Quantity', key: 'quantity', width: 12 },
    { header: 'Master Weight (kg)', key: 'masterWeight', width: 18 },
    { header: 'Total Weight (kg)', key: 'totalWeight', width: 18 },
  ];

  linesSheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  linesSheet.getRow(1).fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF0F172A' },
  };

  for (const { order, lines } of payloads) {
    const totalWeight =
      lines.length > 0
        ? lines.reduce((s, l) => s + l.totalWeight, 0)
        : Number(order.totalWeight || 0);
    const totalQty =
      lines.length > 0 ? lines.reduce((s, l) => s + l.quantity, 0) : Number(order.quantity || 0);
    const discountPercentage = resolveDiscountPercentage(order);

    summarySheet.addRow({
      orderNumber: order.orderNumber,
      series: order.series || 'PR',
      orderDate: order.orderDate || '',
      deliveryDate: order.deliveryDate || 'Pending Schedule',
      customerCode: order.customerCode || '',
      customerName: order.customerName,
      customerEmail: order.customerEmail,
      salesExecutiveName: order.salesExecutiveName || order.createdByEmail,
      assignedStaffName: order.assignedStaffName || 'Mamthooh',
      specialTag: order.specialTag || '',
      convertShortStockToPr:
        order.series === 'NB' ? (order.convertShortStockToPr ? 'Yes' : 'No') : 'N/A',
      status: order.status,
      lineCount: lines.length || 1,
      totalQty,
      totalWeight: Number(totalWeight.toFixed(3)),
      discountPercentage,
      narration: order.narration || '',
    });

    const effectiveLines: OrderLineItem[] =
      lines.length > 0
        ? lines
        : [
            {
              lineNumber: 1,
              itemCode: 'ITEM',
              itemName: 'Order Line Summary',
              quantity: totalQty,
              masterWeight: 0,
              totalWeight,
            },
          ];

    for (const line of effectiveLines) {
      linesSheet.addRow({
        orderNumber: order.orderNumber,
        orderDate: order.orderDate || '',
        deliveryDate: order.deliveryDate || 'Pending Schedule',
        customerName: order.customerName,
        salesExecutiveName: order.salesExecutiveName || order.createdByEmail,
        lineNumber: line.lineNumber,
        itemCode: line.itemCode,
        itemName: line.itemName,
        quantity: line.quantity,
        masterWeight: line.masterWeight,
        totalWeight: line.totalWeight,
      });
    }
  }

  const out = await workbook.xlsx.writeBuffer();
  if (out instanceof ArrayBuffer) {
    return out;
  }
  const source = new Uint8Array(out);
  const copy = new Uint8Array(source.byteLength);
  copy.set(source);
  return copy.buffer;
}
