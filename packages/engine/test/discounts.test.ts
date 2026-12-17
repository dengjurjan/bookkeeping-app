// Line discounts on invoices and credit memos: the arithmetic, the books, the refusals (engine and database), the PDF and the export.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { computeDocument, parseAmount } from '../../shared/src/index.ts';
import { renderInvoicePdf } from '../src/pdf.ts';
import { extractPdfItems } from '../src/pdf-text.ts';

const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const pdfText = (buf: Buffer) => extractPdfItems(buf).flat().map((i) => i.s).join('\n');

function books() {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => '2026-06-30' });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const cust = svc.createCustomer({ name: 'Acme Ltd' });
  const vat = svc.createTaxRate({ name: 'VAT 20', ratePercent: '20', accountId: acct('2100') });
  const line = (price: string, discountPercent?: string, tax = false, quantity = '1') =>
    ({ description: 'Item', quantity, unitPrice: price, revenueAccountId: acct('4000'), taxRateId: tax ? vat.id : null, ...(discountPercent === undefined ? {} : { discountPercent }) });
  const draft = (lines: any[]) => svc.createInvoiceDraft({ customerId: cust.id, issueDate: '2026-06-01', lines });
  return { db, svc, acct, cust, vat, line, draft };
}

test('the arithmetic: the discount comes off the line once, then tax is charged on what is left', () => {
  const m = (v: string) => parseAmount(v);
  const one = (q: string, p: string, d: bigint | undefined, places = 2, rate = 0n) =>
    computeDocument([{ quantity: m(q), unitPrice: m(p), taxRateId: rate ? 't' : null, ratePpm: rate, discountPpm: d }], places, 'line').lines[0];
  assert.equal(one('3', '19.99', undefined).net, m('59.97'));
  assert.equal(one('3', '19.99', 0n).net, m('59.97'));
  assert.equal(one('3', '19.99', 100_000n).net, m('53.97'), '59.97 less 10% is 53.973, rounded once');
  assert.equal(one('1', '10', 333_333n).net, m('6.67'));
  assert.equal(one('1', '10', 1_000_000n).net, 0n, '100% makes the line free');
  const taxed = one('2', '50', 250_000n, 2, 200_000n); // 100 less 25% = 75, tax 15
  assert.deepEqual([taxed.net, taxed.tax], [m('75'), m('15')]);
});

test('an invoice with discounted lines: totals, books, and what is read back', () => {
  const { svc, line, draft, acct } = books();
  const d = draft([line('100', '10', true), line('50', undefined, true), line('20', '100')]);
  assert.deepEqual([d.subtotal, d.taxTotal, d.total], ['140', '28', '168']);
  assert.deepEqual(d.lines.map((l) => [l.discountPercent, l.net]), [['10', '90'], ['0', '50'], ['100', '0']]);
  const posted = svc.postInvoice(d.id);
  assert.equal(posted.total, '168');
  // receivables 168; revenue credited with the net 140; tax 28
  const tb = svc.trialBalance({});
  const bal = (c: string) => tb.accounts.find((a) => a.code === c)!;
  assert.equal(bal('4000').credit, '140');
  assert.equal(bal('2100').credit, '28');
  void acct;
  // saved again unchanged, the draft keeps its discount
  const again = svc.createInvoiceDraft({ customerId: d.customerId, issueDate: '2026-06-02', lines: [line('100', '12.5')] });
  assert.equal(svc.getInvoice(again.id).lines[0].discountPercent, '12.5');
  assert.equal(svc.getInvoice(again.id).lines[0].net, '87.5');
});

test('the preview shows the discounted figures while typing', () => {
  const { svc, line, cust } = books();
  const p = svc.previewInvoice({ customerId: cust.id, issueDate: '2026-06-01', lines: [line('80', '25', true)] });
  assert.deepEqual([p.valid, p.subtotal, p.taxTotal, p.total], [true, '60', '12', '72']);
});

test('a credit memo can carry a discount too', () => {
  const { svc, line, cust } = books();
  const cm = svc.createCreditMemoDraft({ customerId: cust.id, date: '2026-06-10', lines: [line('200', '50')] });
  assert.deepEqual([cm.subtotal, cm.total, cm.lines[0].discountPercent], ['100', '100', '50']);
  assert.equal(svc.postCreditMemo(cm.id).total, '100');
});

test('a discount that is not a percentage from 0 to 100 is refused', () => {
  const { line, draft } = books();
  for (const bad of ['101', '-5', 'ten', '10.12345', '100.0001', '1e1']) assert.equal(code(() => draft([line('10', bad)])), 'validation_failed', bad);
  for (const ok of ['0', '100', '33.3333', '7.5']) assert.equal(code(() => draft([line('10', ok)])), 'no error', ok);
});

test('the database refuses a line worth more than its discounted price, and a free line that is not free', () => {
  const { db, svc, line, draft } = books();
  const d = draft([line('100', '10')]);
  const row = db.prepare('SELECT * FROM invoice_lines WHERE invoice_id = ?').get(d.id) as any;
  const bump = (set: string, ...args: unknown[]) => { try { db.prepare(`UPDATE invoice_lines SET ${set} WHERE id = ?`).run(...args, row.id); return 'no error'; } catch (e: any) { return String(e.message); } };
  assert.match(bump('net = ?', 100_000_000), /cannot be worth more/);
  assert.match(bump('discount_ppm = 1000000, net = ?', 5), /100% discount/);
  assert.match(bump('discount_ppm = ?', 2_000_000), /cannot be worth more|constraint|CHECK/i);
  assert.equal(bump('net = ?', 90_000_000), 'no error', 'the true figure is accepted');
  void svc;
});

test('Check my books finds a saved line whose figure no longer follows its discount', () => {
  const { db, svc, line, draft } = books();
  const d = draft([line('100', '10')]);
  db.prepare('UPDATE invoice_lines SET discount_ppm = 0 WHERE invoice_id = ?').run(d.id); // discount removed, net still the discounted figure
  assert.equal(code(() => svc.postInvoice(d.id)), 'inconsistent_draft');
});

test('the PDF shows the discount, and the amounts still add up', async () => {
  const { svc, line, draft } = books();
  const d = svc.postInvoice(draft([line('100', '10', false, '2'), line('50')]).id);
  const text = pdfText(await renderInvoicePdf(svc.invoicePdfData(d.id) as any));
  for (const want of ['DISC', '10%', '180.00', '230.00']) assert.ok(text.includes(want), `${want} is on the invoice`);
  const plain = svc.postInvoice(draft([line('50')]).id);
  assert.ok(!pdfText(await renderInvoicePdf(svc.invoicePdfData(plain.id) as any)).includes('DISC'), 'no discount column when nothing is discounted');
});

test('the export of invoice lines carries the discount', () => {
  const { svc, line, draft } = books();
  svc.postInvoice(draft([line('100', '10')]).id);
  const csv = svc.exportCsv('invoices', {}).csv;
  assert.match(csv.split('\n')[0], /discount_percent/);
  assert.match(csv, /,10,/);
});
