// Invoice PDFs. The user sends the PDF themselves; the app only makes it. Text is set in an embedded Unicode font
// (Latin, Greek, Cyrillic; see pdf-fonts.ts), so names and currency signs outside Western Europe print correctly.
import PDFDocument from 'pdfkit';
import { useBodyFonts } from './pdf-fonts.ts';
import { formatAmount, parseAmount, toCanonical, type NumberStyle } from '../../shared/src/index.ts';

export type InvoicePdfData = {
  company: { name: string; currency: string };
  customer: { name: string; address: string; email: string; taxId: string };
  invoice: {
    label: string; status: string; issueDate: string; dueDate: string; reference: string; memo: string;
    /** true: each unit price holds its tax, so the amount column shows what is paid for the line and the tax is shown as included */
    pricesIncludeTax?: boolean;
    subtotal: string; taxTotal: string; total: string; applied: string; writtenOff: string; balance: string;
    lines: { description: string; quantity: string; unitPrice: string; discountPercent?: string; taxName: string | null; taxPercent: string | null; net: string; tax: string }[];
  };
  format: { amountDecimals: number; unitDecimals: number; numberFormat: NumberStyle; dateFormat: string };
  /** The company logo (PNG or JPEG bytes), drawn above the company name when there is one. */
  logo?: Buffer | null;
};

/** The date as the company likes to read it. */
export function formatDate(iso: string, fmt: string): string {
  const [y, m, d] = iso.split('-');
  return fmt === 'MM/DD/YYYY' ? `${m}/${d}/${y}` : fmt === 'DD/MM/YYYY' ? `${d}/${m}/${y}` : iso;
}

export function renderInvoicePdf(data: InvoicePdfData, opts: { compress?: boolean } = {}): Promise<Buffer> {
  const { company, customer, invoice: inv, format } = data;
  const money = (v: string) => formatAmount(v, format.amountDecimals, format.numberFormat);
  const unit = (v: string) => formatAmount(v, format.unitDecimals, format.numberFormat);
  const date = (d: string) => formatDate(d, format.dateFormat);
  const doc = new PDFDocument({
    size: 'LETTER', margin: 50, compress: opts.compress ?? true,
    info: { Title: `${inv.label} ${company.name}`, Author: company.name, Subject: `Invoice ${inv.label} for ${customer.name}` },
  });
  const F = useBodyFonts(doc);
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => { doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject); });

  const left = 50;
  const right = doc.page.width - 50;
  let nameY = 50;
  if (data.logo) { try { doc.image(data.logo, left, 42, { fit: [170, 50] }); nameY = 98; } catch { /* a picture that cannot be drawn never stops the invoice */ } }
  doc.font(F.bold).fontSize(20).text(company.name, left, nameY, { width: 300 });
  doc.font(F.bold).fontSize(24).text('INVOICE', 350, 50, { width: right - 350, align: 'right' });
  doc.font(F.regular).fontSize(10).fillColor('#444')
    .text(inv.label, 350, 80, { width: right - 350, align: 'right' })
    .text(`Issued ${date(inv.issueDate)}`, 350, 94, { width: right - 350, align: 'right' })
    .text(`Due ${date(inv.dueDate)}`, 350, 108, { width: right - 350, align: 'right' });
  if (inv.reference) doc.text(`Reference ${inv.reference}`, 350, 122, { width: right - 350, align: 'right' });

  doc.fillColor('#000').font(F.bold).fontSize(10).text('BILL TO', left, 150);
  doc.font(F.regular).fontSize(11).text(customer.name, left, 166);
  doc.fontSize(10).fillColor('#444');
  if (customer.address) doc.text(customer.address, left, doc.y, { width: 260 });
  if (customer.email) doc.text(customer.email, left, doc.y);
  if (customer.taxId) doc.text(`Tax ID ${customer.taxId}`, left, doc.y);

  if (inv.pricesIncludeTax) doc.font(F.regular).fontSize(9).fillColor('#444').text('Prices include tax', 350, 128, { width: right - 350, align: 'right' });

  // lines table
  let y = Math.max(doc.y + 24, 230);
  const discounted = inv.lines.some((l) => l.discountPercent && l.discountPercent !== '0');
  const cols = discounted ? { desc: left, qty: 270, price: 320, disc: 385, tax: 440, amt: 495 } : { desc: left, qty: 300, price: 360, disc: 0, tax: 430, amt: 490 };
  const descW = discounted ? 210 : 240;
  const header = () => {
    doc.fillColor('#000').font(F.bold).fontSize(9);
    doc.text('DESCRIPTION', cols.desc, y, { width: descW });
    doc.text('QTY', cols.qty, y, { width: 45, align: 'right' });
    doc.text('UNIT PRICE', cols.price, y, { width: 60, align: 'right' });
    if (discounted) doc.text('DISC', cols.disc, y, { width: 50, align: 'right' });
    doc.text('TAX', cols.tax, y, { width: 50, align: 'right' });
    doc.text('AMOUNT', cols.amt, y, { width: right - cols.amt, align: 'right' });
    doc.moveTo(left, y + 14).lineTo(right, y + 14).strokeColor('#999').stroke();
    y += 22;
  };
  header();
  doc.font(F.regular).fontSize(10).fillColor('#000');
  for (const l of inv.lines) {
    const h = doc.heightOfString(l.description, { width: descW });
    if (y + h > doc.page.height - 190) { doc.addPage(); y = 50; header(); doc.font(F.regular).fontSize(10); }
    doc.text(l.description, cols.desc, y, { width: descW });
    doc.text(unit(l.quantity), cols.qty, y, { width: 45, align: 'right' });
    doc.text(unit(l.unitPrice), cols.price, y, { width: 60, align: 'right' });
    if (discounted) doc.text(l.discountPercent && l.discountPercent !== '0' ? `${l.discountPercent}%` : '', cols.disc, y, { width: 50, align: 'right' });
    doc.text(l.taxPercent ? `${l.taxPercent}%` : '', cols.tax, y, { width: 50, align: 'right' });
    doc.text(money(inv.pricesIncludeTax ? toCanonical(parseAmount(l.net) + parseAmount(l.tax)) : l.net), cols.amt, y, { width: right - cols.amt, align: 'right' });
    y += Math.max(h, 12) + 6;
  }

  // totals
  if (y > doc.page.height - 190) { doc.addPage(); y = 50; }
  y += 8;
  doc.moveTo(300, y).lineTo(right, y).strokeColor('#999').stroke();
  y += 8;
  const row = (name: string, value: string, bold = false) => {
    doc.font(bold ? F.bold : F.regular).fontSize(bold ? 12 : 10).fillColor('#000');
    doc.text(name, 300, y, { width: 130 });
    doc.text(value, 430, y, { width: right - 430, align: 'right' });
    y += bold ? 20 : 15;
  };
  if (!inv.pricesIncludeTax) row('Subtotal', money(inv.subtotal));
  // tax per rate, added up exactly (never with floating point)
  const taxes = new Map<string, bigint>();
  for (const l of inv.lines) {
    if (!l.taxName) continue;
    const k = `${l.taxName} (${l.taxPercent}%)`;
    taxes.set(k, (taxes.get(k) ?? 0n) + parseAmount(l.tax));
  }
  const included = inv.pricesIncludeTax ? 'Includes ' : '';
  if (taxes.size === 0) { if (!inv.pricesIncludeTax || parseAmount(inv.taxTotal) !== 0n) row(`${included}Tax`, money(inv.taxTotal)); }
  else for (const [name, v] of taxes) row(`${included}${name}`, money(toCanonical(v)));
  row('Total', money(inv.total), true);
  if (inv.applied !== '0' || inv.writtenOff !== '0') {
    row('Paid and credited', money(inv.applied));
    if (inv.writtenOff !== '0') row('Written off', money(inv.writtenOff));
    row(`Balance due (${company.currency})`, money(inv.balance), true);
  } else row(`Amount due (${company.currency})`, money(inv.total), true);

  if (inv.memo) { y += 10; doc.font(F.regular).fontSize(10).fillColor('#444').text(inv.memo, left, y, { width: 240 }); }
  if (inv.status === 'voided' || inv.status === 'draft') {
    doc.save().rotate(-30, { origin: [300, 400] }).font(F.bold).fontSize(90).fillColor('#cc0000').fillOpacity(0.15)
      .text(inv.status === 'voided' ? 'VOID' : 'DRAFT', 120, 360).restore();
  }
  doc.end();
  return done;
}

export type StatementPdfData = {
  company: { name: string; currency: string };
  statement: {
    asOf: string;
    customer: { name: string; address: string; email: string; taxId: string };
    items: { label: string; issueDate: string; dueDate: string; total: string; balance: string; daysLate: number }[];
    buckets: { current: string; days1to30: string; days31to60: string; days61to90: string; over90: string };
    owed: string; creditMemoCredit: string; unappliedPayments: string; amountDue: string;
  };
  format: { amountDecimals: number; unitDecimals: number; numberFormat: NumberStyle; dateFormat: string };
  logo?: Buffer | null;
};

/** A customer statement: what the customer owes on a day, invoice by invoice, then what is not yet used, then what is due. */
export function renderStatementPdf(data: StatementPdfData, opts: { compress?: boolean } = {}): Promise<Buffer> {
  const { company, statement: st, format } = data;
  const money = (v: string) => formatAmount(v, format.amountDecimals, format.numberFormat);
  const date = (d: string) => formatDate(d, format.dateFormat);
  const doc = new PDFDocument({
    size: 'LETTER', margin: 50, compress: opts.compress ?? true,
    info: { Title: `Statement ${st.customer.name}`, Author: company.name, Subject: `Statement for ${st.customer.name} as of ${st.asOf}` },
  });
  const F = useBodyFonts(doc);
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => { doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject); });
  const left = 50, right = doc.page.width - 50;
  let nameY = 50;
  if (data.logo) { try { doc.image(data.logo, left, 42, { fit: [170, 50] }); nameY = 98; } catch { /* a picture that cannot be drawn never stops the statement */ } }
  doc.font(F.bold).fontSize(20).text(company.name, left, nameY, { width: 300 });
  doc.font(F.bold).fontSize(24).text('STATEMENT', 330, 50, { width: right - 330, align: 'right' });
  doc.font(F.regular).fontSize(10).fillColor('#444').text(`As of ${date(st.asOf)}`, 330, 80, { width: right - 330, align: 'right' });
  doc.fillColor('#000').font(F.bold).fontSize(10).text('TO', left, 150);
  doc.font(F.regular).fontSize(11).text(st.customer.name, left, 166);
  doc.fontSize(10).fillColor('#444');
  if (st.customer.address) doc.text(st.customer.address, left, doc.y, { width: 260 });
  if (st.customer.email) doc.text(st.customer.email, left, doc.y);
  if (st.customer.taxId) doc.text(`Tax ID ${st.customer.taxId}`, left, doc.y);

  let y = Math.max(doc.y + 24, 230);
  const cols = { inv: left, issued: 150, due: 225, total: 300, late: 380, bal: 430 };
  const header = () => {
    doc.fillColor('#000').font(F.bold).fontSize(9);
    doc.text('INVOICE', cols.inv, y, { width: 95 });
    doc.text('ISSUED', cols.issued, y, { width: 70 });
    doc.text('DUE', cols.due, y, { width: 70 });
    doc.text('AMOUNT', cols.total, y, { width: 70, align: 'right' });
    doc.text('DAYS LATE', cols.late, y, { width: 45, align: 'right' });
    doc.text('BALANCE', cols.bal, y, { width: right - cols.bal, align: 'right' });
    doc.moveTo(left, y + 14).lineTo(right, y + 14).strokeColor('#999').stroke();
    y += 22;
  };
  header();
  doc.font(F.regular).fontSize(10).fillColor('#000');
  if (st.items.length === 0) { doc.text('No open invoices.', left, y); y += 18; }
  for (const r of st.items) {
    if (y > doc.page.height - 230) { doc.addPage(); y = 50; header(); doc.font(F.regular).fontSize(10); }
    doc.text(r.label, cols.inv, y, { width: 95 });
    doc.text(date(r.issueDate), cols.issued, y, { width: 70 });
    doc.text(date(r.dueDate), cols.due, y, { width: 70 });
    doc.text(money(r.total), cols.total, y, { width: 70, align: 'right' });
    doc.text(r.daysLate > 0 ? String(r.daysLate) : '', cols.late, y, { width: 45, align: 'right' });
    doc.text(money(r.balance), cols.bal, y, { width: right - cols.bal, align: 'right' });
    y += 18;
  }
  if (y > doc.page.height - 230) { doc.addPage(); y = 50; }
  y += 8;
  doc.moveTo(300, y).lineTo(right, y).strokeColor('#999').stroke();
  y += 8;
  const row = (name: string, value: string, bold = false) => {
    doc.font(bold ? F.bold : F.regular).fontSize(bold ? 12 : 10).fillColor('#000');
    doc.text(name, 260, y, { width: 170 });
    doc.text(value, 430, y, { width: right - 430, align: 'right' });
    y += bold ? 20 : 15;
  };
  row('Open invoices', money(st.owed));
  if (st.creditMemoCredit !== '0') row('Less credit memos not used', money(st.creditMemoCredit));
  if (st.unappliedPayments !== '0') row('Less payments not applied', money(st.unappliedPayments));
  const due = parseAmount(st.amountDue);
  row(due < 0n ? `Credit in your favour (${company.currency})` : `Amount due (${company.currency})`, money(due < 0n ? toCanonical(-due) : st.amountDue), true);
  // how late it is
  y += 12;
  if (y > doc.page.height - 120) { doc.addPage(); y = 50; }
  doc.font(F.bold).fontSize(9).fillColor('#000');
  const labels: [keyof StatementPdfData['statement']['buckets'], string][] = [['current', 'NOT YET DUE'], ['days1to30', '1-30 LATE'], ['days31to60', '31-60'], ['days61to90', '61-90'], ['over90', 'OVER 90']];
  const w = (right - left) / 5;
  labels.forEach(([, l], i) => doc.text(l, left + i * w, y, { width: w - 6, align: 'right' }));
  y += 14;
  doc.font(F.regular).fontSize(10);
  labels.forEach(([k], i) => doc.text(money(st.buckets[k]), left + i * w, y, { width: w - 6, align: 'right' }));
  doc.end();
  return done;
}
