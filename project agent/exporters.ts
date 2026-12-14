// BoQ, Material Schedule & Takeoff export: XLSX (with live Excel formulas), CSV, PDF and project JSON bundle.
import type { AggregatedMaterial, BoqLine, BoqTotals, Project } from './types';

export async function exportBoqXlsx(project: Project, lines: BoqLine[], totals: BoqTotals): Promise<void> {
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Bill of Quantities');

  ws.addRow(['Renovation Estimation Agent – Bill of Quantities']).font = { bold: true, size: 14 };
  ws.addRow([`Property: ${project.address}   |   Folder: /projects/${project.slug}/   |   All prices exclude VAT`]);
  ws.addRow([]);

  const head = ws.addRow([
    'Section',
    'Room',
    'Category',
    'Description',
    'Qty',
    'Unit',
    'Rate (£)',
    'Total (£)',
  ]);
  head.font = { bold: true };

  const firstRow = 5;
  let currentRow = firstRow;
  let roomStartRow = firstRow;
  const subtotalRowIndices: number[] = [];

  lines.forEach((l, idx) => {
    const r = currentRow;
    const rate = +(l.materialRate + l.labourRate).toFixed(2);
    const row = ws.addRow([
      l.section,
      l.room,
      l.category,
      l.description,
      l.qty,
      l.unit,
      rate,
      { formula: `E${r}*G${r}`, result: +(l.qty * rate).toFixed(2) },
    ]);
    for (const c of [7, 8]) row.getCell(c).numFmt = '£#,##0.00';
    currentRow++;

    const next = lines[idx + 1];
    const isLastInRoom = !next || next.room !== l.room || next.section !== l.section;
    if (isLastInRoom) {
      const roomEndRow = currentRow - 1;
      const roomTot = totals.rooms?.find((rm) => rm.section === l.section && rm.room === l.room)?.total ?? 0;
      const subRow = ws.addRow([
        l.section,
        l.room,
        '',
        `${l.room} subtotal`,
        '',
        '',
        '',
        { formula: `SUM(H${roomStartRow}:H${roomEndRow})`, result: roomTot },
      ]);
      subRow.font = { bold: true };
      subRow.getCell(8).numFmt = '£#,##0.00';
      subRow.eachCell((cell) => {
        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'FFF8FAFC' },
        };
      });
      subtotalRowIndices.push(currentRow);
      currentRow++;
      roomStartRow = currentRow;
    }
  });

  ws.addRow([]);
  const sumFormula = subtotalRowIndices.length ? subtotalRowIndices.map((i) => `H${i}`).join('+') : '0';
  const sumRow = ws.addRow([
    '',
    '',
    '',
    'Net construction cost (excl. VAT)',
    '',
    '',
    '',
    { formula: sumFormula, result: totals.net },
  ]);
  sumRow.font = { bold: true };
  const netRowIdx = sumRow.number;

  const contRow = ws.addRow([
    '',
    '',
    '',
    `Contingency (${project.settings.contingencyPercent}%)`,
    '',
    '',
    '',
    { formula: `H${netRowIdx}*${project.settings.contingencyPercent / 100}`, result: totals.contingency },
  ]);
  const exRow = ws.addRow([
    '',
    '',
    '',
    'Total excluding VAT',
    '',
    '',
    '',
    { formula: `H${netRowIdx}+H${contRow.number}`, result: totals.exVat },
  ]);
  exRow.font = { bold: true };

  const vatRate = project.settings.vatEnabled ? project.settings.vatPercent / 100 : 0;
  const vatRow = ws.addRow([
    '',
    '',
    '',
    project.settings.vatEnabled ? `VAT (${project.settings.vatPercent}%)` : 'VAT (not applied)',
    '',
    '',
    '',
    { formula: `H${exRow.number}*${vatRate}`, result: totals.vat },
  ]);
  const grandRow = ws.addRow([
    '',
    '',
    '',
    'Estimated grand total',
    '',
    '',
    '',
    { formula: `H${exRow.number}+H${vatRow.number}`, result: totals.grand },
  ]);
  grandRow.font = { bold: true, size: 12 };
  for (const r of [sumRow, contRow, exRow, vatRow, grandRow])
    r.getCell(8).numFmt = '£#,##0.00';

  ws.columns = [18, 18, 16, 36, 9, 8, 14, 16].map((width) => ({ width }));
  const buf = await wb.xlsx.writeBuffer();
  downloadBlob(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `${project.slug}-boq.xlsx`);
}

export function exportBoqCsv(project: Project, lines: BoqLine[], totals: BoqTotals): void {
  const q = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const dataRows: (string | number)[][] = [];

  lines.forEach((l, idx) => {
    const rate = +(l.materialRate + l.labourRate).toFixed(2);
    const lineTot = +(l.qty * rate).toFixed(2);
    dataRows.push([
      l.section,
      l.room,
      l.category,
      l.description,
      l.qty,
      l.unit,
      rate,
      lineTot,
    ]);

    const next = lines[idx + 1];
    const isLastInRoom = !next || next.room !== l.room || next.section !== l.section;
    if (isLastInRoom) {
      const roomTot = totals.rooms?.find((rm) => rm.section === l.section && rm.room === l.room)?.total ?? lineTot;
      dataRows.push([
        l.section,
        l.room,
        '',
        `${l.room} subtotal`,
        '',
        '',
        '',
        roomTot,
      ]);
    }
  });

  const rows: (string | number)[][] = [
    ['Property', project.address, 'All prices exclude VAT'],
    ['Section', 'Room', 'Category', 'Description', 'Qty', 'Unit', 'Rate (£)', 'Total (£)'],
    ...dataRows,
    ['', '', '', 'Net construction cost (excl. VAT)', '', '', '', totals.net],
    ['', '', '', `Contingency (${project.settings.contingencyPercent}%)`, '', '', '', totals.contingency],
    ['', '', '', 'Total excluding VAT', '', '', '', totals.exVat],
    ['', '', '', project.settings.vatEnabled ? `VAT (${project.settings.vatPercent}%)` : 'VAT (off)', '', '', '', totals.vat],
    ['', '', '', 'Estimated grand total', '', '', '', totals.grand],
  ];
  const csv = rows.map((r) => r.map(q).join(',')).join('\n');
  downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `${project.slug}-boq.csv`);
}

export async function exportBoqPdf(project: Project, lines: BoqLine[], totals: BoqTotals): Promise<void> {
  const { jsPDF } = await import('jspdf');
  const autoTable = (await import('jspdf-autotable')).default;
  const doc = new jsPDF({ orientation: 'landscape' });
  const gbp = (n: number) => '£' + Math.round(n).toLocaleString('en-GB');

  doc.setFontSize(14);
  doc.text('Renovation Estimation Agent – Bill of Quantities', 14, 14);
  doc.setFontSize(9);
  doc.text(`${project.address}   |   /projects/${project.slug}/   |   All unit prices exclude VAT`, 14, 20);

  const bodyRows: (string | number)[][] = [];
  lines.forEach((l, idx) => {
    bodyRows.push([
      l.section,
      l.room,
      l.category,
      l.description,
      l.qty,
      l.unit,
      gbp(l.materialRate + l.labourRate),
      gbp(l.qty * (l.materialRate + l.labourRate)),
    ]);

    const next = lines[idx + 1];
    const isLastInRoom = !next || next.room !== l.room || next.section !== l.section;
    if (isLastInRoom) {
      const roomTot = totals.rooms?.find((rm) => rm.section === l.section && rm.room === l.room)?.total ?? 0;
      bodyRows.push([
        l.section,
        l.room,
        '',
        `${l.room} subtotal`,
        '',
        '',
        '',
        gbp(roomTot),
      ]);
    }
  });

  autoTable(doc, {
    startY: 24,
    head: [['Section', 'Room', 'Category', 'Description', 'Qty', 'Unit', 'Rate (£)', 'Total (£)']],
    body: [
      ...bodyRows,
      ['', '', '', 'Net construction cost (excl. VAT)', '', '', '', gbp(totals.net)],
      ['', '', '', `Contingency (${project.settings.contingencyPercent}%)`, '', '', '', gbp(totals.contingency)],
      ['', '', '', 'Total excluding VAT', '', '', '', gbp(totals.exVat)],
      ...(project.settings.vatEnabled ? [['', '', '', `VAT (${project.settings.vatPercent}%)`, '', '', '', gbp(totals.vat)]] : []),
      ['', '', '', 'Estimated grand total', '', '', '', gbp(totals.grand)],
    ],
    didParseCell: (data) => {
      const raw = data.row.raw as (string | number)[] | undefined;
      if (raw && typeof raw[3] === 'string') {
        const desc = raw[3];
        if (desc.includes('subtotal')) {
          data.cell.styles.fontStyle = 'bold';
          data.cell.styles.fillColor = [248, 250, 252];
        } else if (desc.includes('Net construction cost')) {
          data.cell.styles.fontStyle = 'bold';
          data.cell.styles.fillColor = [254, 243, 199];
        } else if (desc.startsWith('Contingency')) {
          data.cell.styles.fontStyle = 'bold';
          data.cell.styles.fillColor = [254, 249, 195];
        } else if (desc.includes('Total excluding VAT')) {
          data.cell.styles.fontStyle = 'bold';
        } else if (desc.toLowerCase().includes('grand total')) {
          data.cell.styles.fontStyle = 'bold';
          data.cell.styles.fontSize = 10;
          data.cell.styles.fillColor = [254, 240, 138];
          data.cell.styles.textColor = [15, 23, 42];
        }
      }
    },
    columnStyles: {
      4: { halign: 'right' },
      6: { halign: 'right' },
      7: { halign: 'right' },
    },
    styles: { fontSize: 9 },
  });
  doc.save(`${project.slug}-boq.pdf`);
}

export async function exportMaterialsPdf(
  project: Project,
  items: AggregatedMaterial[],
  showMaterialBreakdown = false,
  showLabourBreakdown = false,
): Promise<void> {
  const { jsPDF } = await import('jspdf');
  const autoTable = (await import('jspdf-autotable')).default;
  const doc = new jsPDF({ orientation: 'landscape' });
  const gbp = (n: number) => '£' + Math.round(n).toLocaleString('en-GB');
  const fmtRate = (n: number) => '£' + (Number.isInteger(n) ? n.toLocaleString('en-GB') : n.toFixed(2));

  doc.setFontSize(14);
  doc.text('Renovation Estimation Agent – Material Schedule', 14, 14);
  doc.setFontSize(9);
  doc.text(`${project.address}   |   /projects/${project.slug}/   |   All unit prices exclude VAT`, 14, 20);

  const headers: string[] = ['Material / Item', 'Surface / Element', 'Category', 'Total Qty', 'Unit'];
  if (showMaterialBreakdown) headers.push('Material Rate (£)', 'Material Cost (£)');
  if (showLabourBreakdown) headers.push('Labour Rate (£)', 'Labour Cost (£)');
  headers.push(showMaterialBreakdown || showLabourBreakdown ? 'Combined Rate (£)' : 'Unit Rate (£)', 'Total Cost (£)', 'Rooms / Locations');

  const totalCost = items.reduce((sum, m) => sum + (m.totalCost || 0), 0);
  const totalMat = items.reduce((sum, m) => sum + (m.materialCost || 0), 0);
  const totalLab = items.reduce((sum, m) => sum + (m.labourCost || 0), 0);

  const bodyRows: (string | number)[][] = items.map((m) => {
    const locations = m.occurrences.map((o) => `${o.room} (${o.qty} ${o.unit})`).join(', ');
    const qtyStr = typeof m.totalQty === 'number' ? (Number.isInteger(m.totalQty) ? m.totalQty : +m.totalQty.toFixed(2)) : m.totalQty;
    const row: (string | number)[] = [m.name, m.element || '—', m.category, qtyStr, m.unit];
    if (showMaterialBreakdown) row.push(fmtRate(m.materialRate), gbp(m.materialCost));
    if (showLabourBreakdown) row.push(fmtRate(m.labourRate), gbp(m.labourCost));
    row.push(fmtRate(m.unitRate), gbp(m.totalCost), locations);
    return row;
  });

  const summaryRow: (string | number)[] = ['Total Schedule Cost (excl. VAT)', '', '', '', ''];
  if (showMaterialBreakdown) summaryRow.push('', gbp(totalMat));
  if (showLabourBreakdown) summaryRow.push('', gbp(totalLab));
  summaryRow.push('', gbp(totalCost), '');
  bodyRows.push(summaryRow);

  const rightAlignCols: number[] = [3];
  let cIdx = 5;
  if (showMaterialBreakdown) {
    rightAlignCols.push(cIdx, cIdx + 1);
    cIdx += 2;
  }
  if (showLabourBreakdown) {
    rightAlignCols.push(cIdx, cIdx + 1);
    cIdx += 2;
  }
  rightAlignCols.push(cIdx, cIdx + 1);

  const columnStyles: Record<number, { halign: 'right' }> = {};
  for (const c of rightAlignCols) {
    columnStyles[c] = { halign: 'right' };
  }

  autoTable(doc, {
    startY: 24,
    head: [headers],
    body: bodyRows,
    didParseCell: (data) => {
      const raw = data.row.raw as (string | number)[] | undefined;
      if (raw && typeof raw[0] === 'string' && raw[0].includes('Total Schedule Cost')) {
        data.cell.styles.fontStyle = 'bold';
        data.cell.styles.fontSize = 9.5;
        data.cell.styles.fillColor = [254, 240, 138];
        data.cell.styles.textColor = [15, 23, 42];
      }
    },
    columnStyles,
    styles: { fontSize: 8.5 },
  });

  doc.save(`${project.slug}-material-schedule.pdf`);
}

export async function exportMaterialsXlsx(
  project: Project,
  items: AggregatedMaterial[],
  showMaterialBreakdown = false,
  showLabourBreakdown = false,
): Promise<void> {
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Material Schedule');

  ws.addRow(['Renovation Estimation Agent – Material Schedule']).font = { bold: true, size: 14 };
  ws.addRow([`Property: ${project.address}   |   All prices exclude VAT`]);
  ws.addRow([]);

  const headers: string[] = ['Material / Item', 'Surface / Element', 'Category', 'Total Qty', 'Unit'];
  if (showMaterialBreakdown) headers.push('Material Rate (£)', 'Material Cost (£)');
  if (showLabourBreakdown) headers.push('Labour Rate (£)', 'Labour Cost (£)');
  headers.push(showMaterialBreakdown || showLabourBreakdown ? 'Combined Rate (£)' : 'Unit Rate (£)', 'Total Cost (£)', 'Rooms / Locations');

  const head = ws.addRow(headers);
  head.font = { bold: true };

  items.forEach((m) => {
    const locations = m.occurrences.map((o) => `${o.room} (${o.qty} ${o.unit})`).join(', ');
    const rowData: (string | number)[] = [m.name, m.element || '—', m.category, m.totalQty, m.unit];
    if (showMaterialBreakdown) rowData.push(m.materialRate, m.materialCost);
    if (showLabourBreakdown) rowData.push(m.labourRate, m.labourCost);
    rowData.push(m.unitRate, m.totalCost, locations);

    const row = ws.addRow(rowData);
    // Currency format for all numeric rate and cost columns
    for (let c = 6; c <= rowData.length - 1; c++) {
      row.getCell(c).numFmt = '£#,##0.00';
    }
  });

  const buf = await wb.xlsx.writeBuffer();
  downloadBlob(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `${project.slug}-material-schedule.xlsx`);
}

export function exportMaterialsCsv(
  project: Project,
  items: AggregatedMaterial[],
  showMaterialBreakdown = false,
  showLabourBreakdown = false,
): void {
  const q = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const headers: string[] = ['Material / Item', 'Surface / Element', 'Category', 'Total Qty', 'Unit'];
  if (showMaterialBreakdown) headers.push('Material Rate (£)', 'Material Cost (£)');
  if (showLabourBreakdown) headers.push('Labour Rate (£)', 'Labour Cost (£)');
  headers.push(showMaterialBreakdown || showLabourBreakdown ? 'Combined Rate (£)' : 'Unit Rate (£)', 'Total Cost (£)', 'Rooms / Locations');

  const dataRows = items.map((m) => {
    const locations = m.occurrences.map((o) => `${o.room} (${o.qty} ${o.unit})`).join('; ');
    const rowData: (string | number)[] = [m.name, m.element || '', m.category, m.totalQty, m.unit];
    if (showMaterialBreakdown) rowData.push(m.materialRate, m.materialCost);
    if (showLabourBreakdown) rowData.push(m.labourRate, m.labourCost);
    rowData.push(m.unitRate, m.totalCost, locations);
    return rowData;
  });

  const rows: (string | number)[][] = [
    ['Property', project.address, 'Material Schedule (excl. VAT)'],
    headers,
    ...dataRows,
  ];
  const csv = rows.map((r) => r.map(q).join(',')).join('\n');
  downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `${project.slug}-material-schedule.csv`);
}

export function downloadText(text: string, filename: string, mime = 'application/json') {
  downloadBlob(new Blob([text], { type: mime }), filename);
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
