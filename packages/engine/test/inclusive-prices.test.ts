// Tax-inclusive prices: a document can be entered with the tax already inside each price. The customer pays exactly what was typed;
// the tax and the net are worked out backwards, rounded once, and the books carry the net and the tax as for any other invoice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { computeDocument, parseAmount } from '../../shared/src/index.ts';
import { renderInvoicePdf } from '../src/pdf.ts';
import { extractPdfItems } from '../src/pdf-text.ts';

const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const pdfText = (buf: Buffer) => extractPdfItems(buf).flat().map((i) => i.s).join('\n');
const m = (v: string) => parseAmount(v);

function books() {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => '2026-06-30' });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const cust = svc.createCustomer({ name: 'Acme Ltd' });
  const vat = svc.createTaxRate({ name: 'VAT 20', ratePercent: '20', accountId: acct('2100') });
  const line = (price: string, o: { tax?: boolean; disc?: string; qty?: string } = {}) =>
    ({ description: 'Item', quantity: o.qty ?? '1', unitPrice: price, revenueAccountId: acct('4000'), taxRateId: o.tax === false ? null : vat.id, ...(o.disc === undefined ? {} : { discountPercent: o.disc }) });
  const draft = (lines: any[], inclusive = true) => svc.createInvoiceDraft({ customerId: cust.id, issueDate: '2026-06-01', pricesIncludeTax: inclusive, lines });
  return { db, svc, acct, cust, vat, line, draft };
}

test('the arithmetic: the total is exactly the typed price; tax is carved out, net is what is left', () => {
  const one = (price: string, rate: bigint, method: 'line' | 'document' = 'line', disc?: bigint, qty = '1') =>
    computeDocument([{ quantity: m(qty), unitPrice: m(price), taxRateId: rate ? 't' : null, ratePpm: rate, discountPpm: disc }], 2, method, true);
  let r = one('120', 200_000n);
  assert.deepEqual([r.lines[0].net, r.lines[0].tax, r.total], [m('100'), m('20'), m('120')]);
  r = one('10', 200_000n); // 10 / 1.2 = 8.333, tax 1.67
  assert.deepEqual([r.lines[0].net, r.lines[0].tax, r.total], [m('8.33'), m('1.67'), m('10')]);
  r = one('19.99', 82_500n, 'line', undefined, '3'); // 59.97 gross, tax 59.97 - 59.97/1.0825
  assert.equal(r.total, m('59.97'));
  assert.equal(r.lines[0].net + r.lines[0].tax, m('59.97'));
  r = one('100', 200_000n, 'line', 100_000n); // 90 after 10% off, still includes tax: net 75, tax 15
  assert.deepEqual([r.lines[0].net, r.lines[0].tax, r.total], [m('75'), m('15'), m('90')]);
  r = one('50', 0n);
  assert.deepEqual([r.lines[0].net, r.lines[0].tax, r.total], [m('50'), 0n, m('50')]);
  r = one('0', 200_000n);
  assert.deepEqual([r.lines[0].net, r.lines[0].tax, r.total], [0n, 0n, 0n]);
});

test('document rounding: the tax is carved out of each rate group once and shared so the parts add up', () => {
  const inp = (p: string) => ({ quantity: m('1'), unitPrice: m(p), taxRateId: 't', ratePpm: 200_000n });
  const rows = [inp('0.10'), inp('0.10'), inp('0.10')];
  const doc = computeDocument(rows, 2, 'document', true);
  const line = computeDocument(rows, 2, 'line', true);
  assert.equal(doc.total, m('0.30'));
  assert.equal(line.total, m('0.30'));
  assert.equal(doc.lines.reduce((a, l) => a + l.tax, 0n), doc.taxTotal);
  assert.equal(doc.taxTotal, m('0.05'), '0.30 less 0.30/1.2 = 0.05');
  assert.equal(doc.subtotal + doc.taxTotal, doc.total);
  assert.equal(line.taxTotal, m('0.06'), 'per line each 0.10 holds 0.02 (0.0167 rounded): three lines 0.06');
});

test('the same typed prices give the same tax-exclusive results when switched off', () => {
  const rows = [{ quantity: m('2'), unitPrice: m('10'), taxRateId: 't', ratePpm: 200_000n }];
  assert.deepEqual(computeDocument(rows, 2, 'line', false), computeDocument(rows, 2, 'line'));
  assert.equal(computeDocument(rows, 2, 'line', false).total, m('24'));
  assert.equal(computeDocument(rows, 2, 'line', true).total, m('20'));
});

test('an inclusive invoice: totals, books, and what is read back', () => {
  const { svc, line, draft } = books();
  const d = draft([line('120'), line('50', { tax: false }), line('60', { disc: '50' })]);
  assert.equal(d.pricesIncludeTax, true);
  assert.deepEqual([d.subtotal, d.taxTotal, d.total], ['175', '25', '200']); // 100+20, 50, (30 gross after 50% off: 25+5)
  assert.deepEqual(d.lines.map((l) => [l.net, l.tax]), [['100', '20'], ['50', '0'], ['25', '5']]);
  svc.postInvoice(d.id);
  const bal = (c: string) => svc.trialBalance({}).accounts.find((a) => a.code === c)!;
  assert.equal(bal('1100').debit, '200');
  assert.equal(bal('4000').credit, '175');
  assert.equal(bal('2100').credit, '25');
  assert.equal(svc.getInvoice(d.id).pricesIncludeTax, true);
});

test('an invoice defaults to prices without tax, and the same prices give a different total', () => {
  const { svc, line, cust } = books();
  const ex = svc.createInvoiceDraft({ customerId: cust.id, issueDate: '2026-06-01', lines: [line('120')] });
  assert.equal(ex.pricesIncludeTax, false);
  assert.deepEqual([ex.subtotal, ex.taxTotal, ex.total], ['120', '24', '144']);
});

test('preview and a credit memo follow the same rule', () => {
  const { svc, line, cust } = books();
  const p = svc.previewInvoice({ customerId: cust.id, issueDate: '2026-06-01', pricesIncludeTax: true, lines: [line('120')] });
  assert.deepEqual([p.valid, p.subtotal, p.taxTotal, p.total], [true, '100', '20', '120']);
  const cm = svc.createCreditMemoDraft({ customerId: cust.id, date: '2026-06-10', pricesIncludeTax: true, lines: [line('60')] });
  assert.deepEqual([cm.pricesIncludeTax, cm.subtotal, cm.taxTotal, cm.total], [true, '50', '10', '60']);
  assert.equal(svc.postCreditMemo(cm.id).total, '60');
});

test('a draft can switch the setting by saving again; a bad value is refused', () => {
  const { svc, line, draft, cust } = books();
  const d = draft([line('120')]);
  const back = svc.updateInvoiceDraft(d.id, { customerId: cust.id, issueDate: '2026-06-01', pricesIncludeTax: false, lines: [line('120')] });
  assert.deepEqual([back.pricesIncludeTax, back.total], [false, '144']);
  for (const bad of ['yes', 1, null]) assert.equal(code(() => svc.createInvoiceDraft({ customerId: cust.id, issueDate: '2026-06-01', pricesIncludeTax: bad as any, lines: [line('1')] })), 'validation_failed', String(bad));
});

test('a posted document keeps its setting for good (the database refuses a change), and its figures still re-work exactly', () => {
  const { db, svc, line, draft } = books();
  const d = draft([line('120')]);
  svc.postInvoice(d.id);
  const t = (sql: string) => { try { db.prepare(sql).run(d.id); return 'no error'; } catch (e: any) { return String(e.message); } };
  assert.match(t('UPDATE invoices SET prices_include_tax = 0 WHERE id = ?'), /cannot|posted|locked|change/i);
  assert.equal((db.prepare('SELECT prices_include_tax AS p FROM invoices WHERE id = ?').get(d.id) as any).p, 1);
  assert.match(t('UPDATE invoices SET prices_include_tax = 2 WHERE id = ?'), /CHECK|cannot|posted/i);
  assert.equal(svc.checkBooks().checks.find((c) => c.id === 'doc_math')!.ok, true);
});

test('posting refuses a draft whose saved figures follow the wrong setting', () => {
  const { db, svc, line, draft } = books();
  const d = draft([line('120')]);
  // flip the flag under the engine's feet: lines and totals were worked out with tax inside, so re-working with tax on top disagrees
  db.prepare('UPDATE invoices SET prices_include_tax = 0 WHERE id = ?').run(d.id);
  assert.equal(code(() => svc.postInvoice(d.id)), 'inconsistent_draft');
  db.prepare('UPDATE invoices SET prices_include_tax = 1 WHERE id = ?').run(d.id);
  assert.equal(svc.postInvoice(d.id).total, '120');
});

test('the invoice PDF says that prices include tax, and shows what was typed', async () => {
  const { svc, line, draft } = books();
  const inc = pdfText(await renderInvoicePdf(svc.invoicePdfData(draft([line('120')]).id) as any));
  assert.match(inc, /Prices include tax/i);
  assert.match(inc, /120\.00/);
  const exc = pdfText(await renderInvoicePdf(svc.invoicePdfData(draft([line('120')], false).id) as any));
  assert.doesNotMatch(exc, /Prices include tax/i);
});

test('the export carries the setting', () => {
  const { svc, line, draft } = books();
  svc.postInvoice(draft([line('120')]).id);
  const csv = svc.exportCsv('invoices', {}).csv;
  assert.match(csv.split('\n')[0], /prices_include_tax/);
  assert.match(csv, /,yes,|,1,|,true,/i);
});
