// Reports as a PDF or an Excel file, laid out as on the screen: company, title and period at the top, sections with their totals, amounts to the right.
// Both are made from one plain description of the report (a ReportDoc), which is made from the same rows the CSV export uses, so the three always agree.
// The Excel file holds amounts as numbers (they add up and sort), the PDF shows them as the company formats them.
import PDFDocument from 'pdfkit';
import { useBodyFonts } from './pdf-fonts.ts';
import { formatAmount, type NumberStyle } from '../../shared/src/index.ts';

export type DocCol = { key: string; label: string; num: boolean };
export type DocRow = { kind: 'heading' | 'line' | 'total'; cells: Record<string, string> };
export type ReportDoc = { company: string; currency: string; title: string; subtitle: string[]; columns: DocCol[]; rows: DocRow[]; notes: string[]; logo?: Buffer | null; madeOn: string; decimals: number; format: ReportFormat };
export type ReportFormat = { amountDecimals: number; numberFormat: NumberStyle; dateFormat: string };
type Table = { cols: { key: string; label: string; num?: boolean }[]; rows: Record<string, unknown>[] };

const TITLES: Record<string, string> = {
  trial_balance: 'Trial balance', income_statement: 'Income statement', balance_sheet: 'Balance sheet', cash_flow: 'Statement of cash flows',
  sales_tax: 'Sales tax summary', ar_aging: 'Receivables aging', ap_aging: 'Payables aging',
};
const LABELS: Record<string, string> = {
  code: 'Code', name: 'Name', type: 'Type', debit: 'Debit', credit: 'Credit', amount: 'Amount', rate_percent: 'Rate %', taxable_sales: 'Taxable sales', tax_charged: 'Tax charged',
  credit_memos: 'Credit memos', tax_credited: 'Tax credited', net_taxable: 'Net taxable', net_tax_due: 'Net tax due', current: 'Current', days1to30: '1 to 30',
  days31to60: '31 to 60', days61to90: '61 to 90', over90: 'Over 90', owed: 'Owed',
};
const TOTAL_ROW = /^(total|net |cash from|cash at|change in cash)/i;

export const reportTitle = (name: string): string | null => TITLES[name] ?? null;

/** The description of a report: the same rows as its CSV, with section headings and total rows marked. */
export function buildReportDoc(name: string, table: Table, meta: { company: string; currency: string; decimals: number; madeOn: string; subtitle: string[]; party?: string; format: ReportFormat }): ReportDoc {
  const title = TITLES[name];
  if (!title) throw new Error(`no report called ${name}`);
  const amountLabel = table.cols.find((c) => c.key === 'amount')?.label ?? '';
  const inBrackets = amountLabel.match(/\((.*)\)$/)?.[1];
  const columns: DocCol[] = table.cols.filter((c) => c.key !== 'section').map((c) => ({
    key: c.key, num: !!c.num,
    label: c.key === 'name' && meta.party ? meta.party : LABELS[c.key] ?? LABELS[c.label] ?? c.label,
  }));
  const rows: DocRow[] = [];
  let section: string | undefined;
  const hasSection = table.cols.some((c) => c.key === 'section');
  for (const r of table.rows) {
    const cells = Object.fromEntries(columns.map((c) => [c.key, r[c.key] === undefined || r[c.key] === null ? '' : String(r[c.key])]));
    if (hasSection) {
      const s = String(r.section ?? '');
      if (s && s !== section) { rows.push({ kind: 'heading', cells: { [columns[0]!.key]: s } }); }
      section = s || undefined;
    }
    const isTotal = TOTAL_ROW.test(cells.name ?? '') && !(cells.code ?? '');
    rows.push({ kind: isTotal ? 'total' : 'line', cells });
  }
  const notes: string[] = [];
  if (name === 'ar_aging' || name === 'ap_aging') notes.push('The columns after Current count days past the due date.');
  if ((name === 'income_statement' || name === 'balance_sheet') && /cash basis/i.test(inBrackets ?? '')) notes.push('Cash basis: ' + (name === 'balance_sheet' ? 'unpaid receivables, unpaid payables and tax not yet collected are left out' : 'revenue and expenses are counted when money moves') + '. This is not GAAP (accrual) reporting.');
  if (name === 'income_statement' || name === 'cash_flow') notes.push('Year-end closing entries are not included.');
  return { company: meta.company, currency: meta.currency, title, subtitle: [...meta.subtitle, ...(inBrackets ? [inBrackets.charAt(0).toUpperCase() + inBrackets.slice(1)] : [])], columns, rows, notes, madeOn: meta.madeOn, decimals: meta.decimals, format: meta.format };
}

// ================================================================= PDF
export function renderReportPdf(doc: ReportDoc, opts: { compress?: boolean } = {}): Promise<Buffer> {
  const fmt = doc.format;
  const pdf = new PDFDocument({ size: 'LETTER', margin: 50, compress: opts.compress ?? true, bufferPages: true,
    info: { Title: `${doc.title} ${doc.company}`, Author: doc.company, Subject: doc.title } });
  const F = useBodyFonts(pdf);
  const chunks: Buffer[] = [];
  pdf.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => { pdf.on('end', () => resolve(Buffer.concat(chunks))); pdf.on('error', reject); });
  const left = 50, right = pdf.page.width - 50, bottom = pdf.page.height - 60;
  const money = (v: string) => (v === '' ? '' : formatAmount(v, fmt.amountDecimals, fmt.numberFormat));
  // columns: numeric ones get a fixed width at the right, the name column takes what is left, others a modest width
  const numW = doc.columns.filter((c) => c.num).length >= 6 ? 62 : 90;
  const fixedW = (c: DocCol) => (c.num ? numW : c.key === 'code' ? 46 : c.key === 'type' ? 64 : 0);
  const rest = (right - left) - doc.columns.reduce((a, c) => a + fixedW(c), 0);
  const flex = doc.columns.filter((c) => fixedW(c) === 0);
  const widths = doc.columns.map((c) => fixedW(c) || Math.max(80, rest / Math.max(1, flex.length)));
  const xs: number[] = []; widths.reduce((x, w, i) => { xs[i] = x; return x + w; }, left);

  const head = (first: boolean) => {
    let y = 50;
    if (first) {
      if (doc.logo) { try { pdf.image(doc.logo, left, 42, { fit: [170, 50] }); y = 98; } catch { /* a picture that cannot be drawn never stops the report */ } }
      pdf.font(F.bold).fontSize(16).fillColor('#000').text(doc.company, left, y, { width: right - left });
      pdf.font(F.bold).fontSize(13).text(doc.title, left, pdf.y + 2, { width: right - left });
      pdf.font(F.regular).fontSize(10).fillColor('#444');
      for (const s of doc.subtitle) pdf.text(s, left, pdf.y + 1, { width: right - left });
      pdf.text(`Amounts in ${doc.currency}`, left, pdf.y + 1, { width: right - left });
      y = pdf.y + 12;
    }
    pdf.font(F.bold).fontSize(9).fillColor('#000');
    doc.columns.forEach((c, i) => pdf.text(c.label, xs[i]!, y, { width: widths[i]! - 6, align: c.num ? 'right' : 'left', lineBreak: false }));
    y += 14;
    pdf.moveTo(left, y - 2).lineTo(right, y - 2).lineWidth(0.7).strokeColor('#000').stroke();
    return y + 2;
  };
  let y = head(true);
  for (const r of doc.rows) {
    if (y > bottom) { pdf.addPage(); y = head(false); }
    const bold = r.kind !== 'line';
    pdf.font(bold ? F.bold : F.regular).fontSize(9.5).fillColor('#000');
    if (r.kind === 'heading') { y += 6; pdf.text(Object.values(r.cells)[0] ?? '', left, y, { width: right - left, lineBreak: false }); y += 15; continue; }
    if (r.kind === 'total') { pdf.moveTo(xs[doc.columns.length - 1]!, y - 1).lineTo(right, y - 1).lineWidth(0.4).strokeColor('#666').stroke(); }
    doc.columns.forEach((c, i) => {
      const v = r.cells[c.key] ?? '';
      pdf.text(c.num ? money(v) : v, xs[i]!, y, { width: widths[i]! - 6, align: c.num ? 'right' : 'left', lineBreak: false, ellipsis: true });
    });
    y += 14;
  }
  y += 10;
  pdf.font(F.regular).fontSize(8.5).fillColor('#444');
  for (const n of doc.notes) { if (y > bottom) { pdf.addPage(); y = 50; } pdf.text(n, left, y, { width: right - left }); y = pdf.y + 3; }
  const pages = pdf.bufferedPageRange();
  for (let i = 0; i < pages.count; i++) {
    pdf.switchToPage(pages.start + i);
    pdf.font(F.regular).fontSize(8).fillColor('#666').text(`${doc.company} · ${doc.title} · made ${doc.madeOn} · page ${i + 1} of ${pages.count}`, left, pdf.page.height - 40, { width: right - left, align: 'center', lineBreak: false });
  }
  pdf.end();
  return done;
}

// ================================================================= Excel (.xlsx: a ZIP of XML parts, written by hand; no library)
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!)).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
const colName = (i: number) => String.fromCharCode(65 + i);
const NUMBER = /^-?\d+(\.\d+)?$/;

export function renderReportXlsx(doc: ReportDoc, zipFiles: (files: { name: string; data: Buffer }[]) => Buffer): Buffer {
  const fmtCode = doc.decimals > 0 ? `#,##0.${'0'.repeat(doc.decimals)}` : '#,##0';
  const rows: string[] = [];
  let r = 0;
  const text = (c: number, v: string, s = 0) => `<c r="${colName(c)}${r}" t="inlineStr"${s ? ` s="${s}"` : ''}><is><t xml:space="preserve">${esc(v)}</t></is></c>`;
  const line = (cells: string[]) => rows.push(`<row r="${r}">${cells.join('')}</row>`);
  r++; line([text(0, doc.company, 1)]);
  r++; line([text(0, doc.title, 1)]);
  for (const s of doc.subtitle) { r++; line([text(0, s)]); }
  r++; line([text(0, `Amounts in ${doc.currency}`)]);
  r++; // blank
  r++; const headerRow = r;
  line(doc.columns.map((c, i) => text(i, c.label, c.num ? 5 : 4)));
  for (const row of doc.rows) {
    r++;
    if (row.kind === 'heading') { line([text(0, Object.values(row.cells)[0] ?? '', 1)]); continue; }
    const total = row.kind === 'total';
    line(doc.columns.map((c, i) => {
      const v = row.cells[c.key] ?? '';
      if (c.num && v !== '' && NUMBER.test(v)) return `<c r="${colName(i)}${r}" s="${total ? 3 : 2}"><v>${v}</v></c>`;
      return v === '' ? '' : text(i, v, total ? 1 : 0);
    }));
  }
  r += 2;
  for (const n of doc.notes) { line([text(0, n)]); r++; }
  const widths = doc.columns.map((c) => (c.num ? 16 : c.key === 'code' ? 9 : c.key === 'name' ? 44 : 18));
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="${headerRow}" topLeftCell="A${headerRow + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols><sheetData>${rows.join('')}</sheetData><pageSetup orientation="portrait" fitToWidth="1" fitToHeight="0"/></worksheet>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="${esc(fmtCode)}"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="3"><border><left/><right/><top/><bottom/><diagonal/></border><border><left/><right/><top style="thin"/><bottom/><diagonal/></border><border><left/><right/><top/><bottom style="thin"/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="6"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="164" fontId="1" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1"/><xf numFmtId="0" fontId="1" fillId="0" borderId="2" xfId="0" applyFont="1" applyBorder="1"/><xf numFmtId="0" fontId="1" fillId="0" borderId="2" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right"/></xf></cellXfs></styleSheet>`;
  const part = (s: string) => Buffer.from(s, 'utf8');
  return zipFiles([
    { name: '[Content_Types].xml', data: part('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>') },
    { name: '_rels/.rels', data: part('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>') },
    { name: 'xl/workbook.xml', data: part(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${esc(doc.title.slice(0, 31))}" sheetId="1" r:id="rId1"/></sheets></workbook>`) },
    { name: 'xl/_rels/workbook.xml.rels', data: part('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>') },
    { name: 'xl/styles.xml', data: part(styles) },
    { name: 'xl/worksheets/sheet1.xml', data: part(sheet) },
  ]);
}
