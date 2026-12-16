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
    subtotal: string; taxTotal: string; total: string; applied: string; writtenOff: string; balance: string;
    lines: { description: string; quantity: string; unitPrice: string; taxName: string | null; taxPercent: string | null; net: string; tax: string }[];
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

  // lines table
  let y = Math.max(doc.y + 24, 230);
  const cols = { desc: left, qty: 300, price: 360, tax: 430, amt: 490 };
  const header = () => {
    doc.fillColor('#000').font(F.bold).fontSize(9);
    doc.text('DESCRIPTION', cols.desc, y, { width: 240 });
    doc.text('QTY', cols.qty, y, { width: 50, align: 'right' });
    doc.text('UNIT PRICE', cols.price, y, { width: 60, align: 'right' });
    doc.text('TAX', cols.tax, y, { width: 50, align: 'right' });
    doc.text('AMOUNT', cols.amt, y, { width: right - cols.amt, align: 'right' });
    doc.moveTo(left, y + 14).lineTo(right, y + 14).strokeColor('#999').stroke();
    y += 22;
  };
  header();
  doc.font(F.regular).fontSize(10).fillColor('#000');
  for (const l of inv.lines) {
    const h = doc.heightOfString(l.description, { width: 240 });
    if (y + h > doc.page.height - 190) { doc.addPage(); y = 50; header(); doc.font(F.regular).fontSize(10); }
    doc.text(l.description, cols.desc, y, { width: 240 });
    doc.text(unit(l.quantity), cols.qty, y, { width: 50, align: 'right' });
    doc.text(unit(l.unitPrice), cols.price, y, { width: 60, align: 'right' });
    doc.text(l.taxPercent ? `${l.taxPercent}%` : '', cols.tax, y, { width: 50, align: 'right' });
    doc.text(money(l.net), cols.amt, y, { width: right - cols.amt, align: 'right' });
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
  row('Subtotal', money(inv.subtotal));
  // tax per rate, added up exactly (never with floating point)
  const taxes = new Map<string, bigint>();
  for (const l of inv.lines) {
    if (!l.taxName) continue;
    const k = `${l.taxName} (${l.taxPercent}%)`;
    taxes.set(k, (taxes.get(k) ?? 0n) + parseAmount(l.tax));
  }
  if (taxes.size === 0) row('Tax', money(inv.taxTotal));
  else for (const [name, v] of taxes) row(name, money(toCanonical(v)));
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
