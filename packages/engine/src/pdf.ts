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

export type CheckPdfData = {
  company: { name: string; currency: string };
  check: {
    number: number; date: string; payee: string; payeeAddress: string;
    /** the amount as the engine's canonical text; the words are written from the same text by check-words.ts */
    amount: string; amountInWords: string; memo: string;
    paymentLabel: string; accountName: string;
    /** what the check pays, for the stub: one row for each bill, and what is left over as a prepayment */
    bills: { label: string; vendorRef: string; billDate: string; amount: string }[];
    prepayment: string | null;
  };
  format: { amountDecimals: number; unitDecimals: number; numberFormat: NumberStyle; dateFormat: string };
};

/**
 * One check on US letter paper (KP-7): the check in the top third, a stub below it with the bills it pays. The bank's routing and account numbers are
 * never printed here: the strip along the bottom of the check is left empty for the bank's own printing (or pre-printed stock).
 */
export function renderCheckPdf(data: CheckPdfData, opts: { compress?: boolean } = {}): Promise<Buffer> {
  const { company, check: c, format } = data;
  const money = (v: string) => formatAmount(v, 2, format.numberFormat);
  const date = (d: string) => formatDate(d, format.dateFormat);
  const sym = company.currency === 'USD' ? '$' : `${company.currency} `;
  const doc = new PDFDocument({
    size: 'LETTER', margin: 36, compress: opts.compress ?? true,
    info: { Title: `Check ${c.number}`, Author: company.name, Subject: `Check ${c.number} to ${c.payee}` },
  });
  const F = useBodyFonts(doc);
  const chunks: Buffer[] = [];
  doc.on('data', (b: Buffer) => chunks.push(b));
  const done = new Promise<Buffer>((resolve, reject) => { doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject); });
  const left = 50, right = doc.page.width - 50;
  const one = (text: string, x: number, y: number, width: number, o: { align?: 'left' | 'right' | 'center' } = {}) => doc.text(text, x, y, { width, lineBreak: false, ellipsis: true, ...o });

  // ---- the check: 3.5 inches from the top of the page
  doc.fillColor('#000').font(F.bold).fontSize(12);
  one(company.name, left, 48, 300);
  doc.font(F.bold).fontSize(12); one(String(c.number), 400, 48, right - 400, { align: 'right' });
  doc.font(F.regular).fontSize(8).fillColor('#444');
  one('DATE', 400, 82, 40); doc.fillColor('#000').fontSize(10); one(date(c.date), 440, 80, right - 440, { align: 'right' });
  doc.moveTo(440, 94).lineTo(right, 94).lineWidth(0.5).strokeColor('#000').stroke();

  doc.font(F.regular).fontSize(7).fillColor('#444');
  one('PAY TO THE', left, 108, 60); one('ORDER OF', left, 117, 60);
  doc.fillColor('#000').fontSize(11); one(c.payee, 112, 112, 290);
  doc.moveTo(112, 126).lineTo(400, 126).stroke();
  doc.fontSize(9).fillColor('#444'); if (c.payeeAddress) doc.text(c.payeeAddress.split('\n').slice(0, 2).join(', '), 112, 130, { width: 290, lineBreak: false, ellipsis: true });
  // the numeric amount in a box
  doc.rect(420, 104, right - 420, 24).lineWidth(0.8).strokeColor('#000').stroke();
  doc.fillColor('#000').font(F.bold).fontSize(12); one(`${sym}${money(c.amount)}`, 424, 110, right - 428, { align: 'right' });
  // the amount in words, closed off with dashes so nothing can be added after it
  doc.font(F.regular).fontSize(10).fillColor('#000');
  const words = `${c.amountInWords} ${company.currency === 'USD' ? 'dollars' : company.currency}`;
  one(`${words} ${'-'.repeat(60)}`, left, 156, right - left - 6);
  doc.moveTo(left, 170).lineTo(right, 170).stroke();
  // memo and signature
  doc.fontSize(7).fillColor('#444'); one('MEMO', left, 214, 40);
  doc.fontSize(9).fillColor('#000'); one(c.memo.replace(/\s+/g, ' ').trim(), left + 36, 211, 230);
  doc.moveTo(left + 36, 224).lineTo(left + 270, 224).stroke();
  doc.moveTo(330, 224).lineTo(right, 224).stroke();
  doc.fontSize(7).fillColor('#444'); one('AUTHORIZED SIGNATURE', 330, 228, right - 330, { align: 'center' });
  // the strip along the bottom of the check is left empty on purpose (the bank's routing and account numbers)
  doc.moveTo(36, 252).lineTo(doc.page.width - 36, 252).dash(3, { space: 3 }).lineWidth(0.5).strokeColor('#999').stroke().undash();

  // ---- the stub
  let y = 268;
  const stubHead = (cont: boolean) => {
    doc.fillColor('#000').font(F.bold).fontSize(11);
    one(`${cont ? 'Check stub (continued)' : 'Check stub'}  ·  No. ${c.number}`, left, y, 330);
    doc.font(F.regular).fontSize(9).fillColor('#444');
    one(`${c.paymentLabel}  ·  ${date(c.date)}`, 380, y + 2, right - 380, { align: 'right' });
    y += 18;
    doc.fillColor('#000').fontSize(10); one(c.payee, left, y, 330);
    doc.fontSize(9).fillColor('#444'); one(`Paid from ${c.accountName}`, 380, y + 1, right - 380, { align: 'right' });
    y += 22;
    doc.font(F.bold).fontSize(8).fillColor('#000');
    one('BILL', left, y, 90); one('VENDOR REFERENCE', 150, y, 150); one('BILL DATE', 310, y, 80); one('AMOUNT', 400, y, right - 400, { align: 'right' });
    doc.moveTo(left, y + 12).lineTo(right, y + 12).lineWidth(0.5).strokeColor('#999').stroke();
    y += 18;
    doc.font(F.regular).fontSize(9).fillColor('#000');
  };
  stubHead(false);
  const rows = [...c.bills.map((b) => [b.label, b.vendorRef, date(b.billDate), money(b.amount)]), ...(c.prepayment ? [['Prepayment (not applied to a bill)', '', '', money(c.prepayment)]] : [])];
  for (const r of rows) {
    if (y > doc.page.height - 100) { doc.addPage(); y = 50; stubHead(true); }
    one(r[0], left, y, r[1] || r[2] ? 95 : 250); one(r[1], 150, y, 150); one(r[2], 310, y, 80); one(r[3], 400, y, right - 400, { align: 'right' });
    y += 15;
  }
  if (y > doc.page.height - 100) { doc.addPage(); y = 50; }
  doc.moveTo(300, y + 2).lineTo(right, y + 2).lineWidth(0.5).strokeColor('#999').stroke();
  doc.font(F.bold).fontSize(10).fillColor('#000'); one('Total', 300, y + 8, 90); one(`${sym}${money(c.amount)}`, 400, y + 8, right - 400, { align: 'right' });
  if (c.memo) { doc.font(F.regular).fontSize(9).fillColor('#444'); doc.text(`Memo: ${c.memo}`, left, y + 30, { width: right - left }); }
  doc.end();
  return done;
}
