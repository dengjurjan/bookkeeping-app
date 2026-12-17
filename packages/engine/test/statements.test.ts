// Customer statements: open invoices of one customer on a day, tying to the aging report, as a screen answer and as a PDF.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { renderStatementPdf } from '../src/pdf.ts';
import { extractPdfItems } from '../src/pdf-text.ts';
import { createWorkspace } from '../src/workspace.ts';
import { createApp } from '../src/server.ts';
import { removeDir } from './remove-dir.ts';
import { createServer, fetch } from './secure.ts';

const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const pdfText = (buf: Buffer) => extractPdfItems(buf).flat().map((i) => i.s).join('\n');

function books() {
  const db = openDb(':memory:');
  let now = '2026-06-30';
  const svc = createService(db, { today: () => now });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const acme = svc.createCustomer({ name: 'Acme Ltd', address: '1 Main St', email: 'ap@acme.test' });
  const bolt = svc.createCustomer({ name: 'Bolt Co' });
  const invoice = (customerId: string, date: string, amount: string) =>
    svc.postInvoice(svc.createInvoiceDraft({ customerId, issueDate: date, lines: [{ description: 'Service', quantity: '1', unitPrice: amount, revenueAccountId: acct('4000'), taxRateId: null }] }).id);
  const a1 = invoice(acme.id, '2026-03-01', '1000'); // due 2026-03-31 (30 days)
  const a2 = invoice(acme.id, '2026-06-01', '400');
  invoice(bolt.id, '2026-06-02', '75');
  return { svc, acct, acme, bolt, a1, a2, setToday: (d: string) => { now = d; } };
}

test('a statement lists the open invoices, with the credits taken off, and ties to the aging report', () => {
  const { svc, acme, bolt, a1, acct } = books();
  svc.recordPayment({ customerId: acme.id, date: '2026-06-10', method: 'check', accountId: acct('1000'), amount: '300', allocations: [{ invoiceId: a1.id, amount: '300' }] });
  svc.recordPayment({ customerId: acme.id, date: '2026-06-12', method: 'check', accountId: acct('1000'), amount: '50', allocations: [] }); // not applied
  const s = svc.customerStatement(acme.id);
  assert.equal(s.asOf, '2026-06-30');
  assert.deepEqual(s.items.map((r) => [r.label, r.issueDate, r.total, r.balance]), [['INV-0001', '2026-03-01', '1000', '700'], ['INV-0002', '2026-06-01', '400', '400']]);
  assert.deepEqual([s.owed, s.creditMemoCredit, s.unappliedPayments, s.amountDue, s.agrees], ['1100', '0', '50', '1050', true]);
  assert.equal(s.items[0].daysLate, 91);
  assert.equal(s.items[1].daysLate, 0);
  assert.equal(s.buckets.over90, '700');
  assert.equal(s.buckets.current, '400');
  // the customer's line in the aging report is the statement's totals
  const line = svc.arAging().customers.find((c) => c.customerId === acme.id)!;
  assert.deepEqual([line.owed, line.over90, line.current], [s.owed, s.buckets.over90, s.buckets.current]);
  // another customer is not mixed in
  assert.deepEqual(svc.customerStatement(bolt.id).items.map((r) => r.balance), ['75']);
});

test('a statement as of an earlier day shows that day: later invoices and later payments are not there yet', () => {
  const { svc, acme, a1, acct } = books();
  svc.recordPayment({ customerId: acme.id, date: '2026-06-10', method: 'check', accountId: acct('1000'), amount: '300', allocations: [{ invoiceId: a1.id, amount: '300' }] });
  const may = svc.customerStatement(acme.id, '2026-05-31');
  assert.deepEqual(may.items.map((r) => [r.label, r.balance]), [['INV-0001', '1000']]);
  assert.equal(may.amountDue, '1000');
  assert.equal(may.asOf, '2026-05-31');
  assert.equal(svc.customerStatement(acme.id, '2026-06-10').items[0].balance, '700');
  assert.equal(svc.customerStatement(acme.id, '2026-02-01').items.length, 0);
});

test('a customer with only credit gets a statement that says so; a customer with nothing gets an empty one', () => {
  const { svc, bolt, acct } = books();
  const quiet = svc.createCustomer({ name: 'Quiet Ltd' });
  const empty = svc.customerStatement(quiet.id);
  assert.deepEqual([empty.items.length, empty.owed, empty.amountDue, empty.agrees], [0, '0', '0', true]);
  svc.recordPayment({ customerId: quiet.id, date: '2026-06-20', method: 'check', accountId: acct('1000'), amount: '90', allocations: [] });
  assert.equal(svc.customerStatement(quiet.id).amountDue, '-90');
  void bolt;
});

test('unknown customers and dates that are not real are refused', () => {
  const { svc, acme } = books();
  assert.equal(code(() => svc.customerStatement('nope')), 'not_found');
  assert.equal(code(() => svc.customerStatement(acme.id, 'yesterday')), 'validation_failed');
});

test('the PDF carries the customer, the day, every open invoice and the amount due', async () => {
  const { svc, acme } = books();
  const data = svc.customerStatementPdfData(acme.id, '2026-06-15');
  const text = pdfText(await renderStatementPdf({ ...data, format: { ...data.format, dateFormat: 'DD/MM/YYYY' } }));
  for (const want of ['STATEMENT', 'Acme Ltd', 'As of 15/06/2026', 'INV-0001', 'INV-0002', '01/03/2026', '1,400.00', 'Amount due']) assert.ok(text.includes(want), `${want} is on the statement`);
});

test('HTTP: the statement as data and as a PDF', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-stmt-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Stmt Co' });
  const server = createServer(createApp(ws, { withoutSecret: true, devLog: true }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); });
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`https://127.0.0.1:${port}${path}`, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body === undefined ? undefined : JSON.stringify(body) });
    const type = res.headers.get('content-type') ?? '';
    return { status: res.status, type, json: type.includes('json') ? await res.json() as any : null, bytes: type.includes('json') ? null : Buffer.from(await res.arrayBuffer()) };
  };
  const accounts = (await call('GET', '/api/accounts')).json as any[];
  const cust = (await call('POST', '/api/customers', { name: 'Acme Ltd' })).json;
  const inv = (await call('POST', '/api/invoices', { customerId: cust.id, issueDate: '2026-05-01', lines: [{ description: 'Service', quantity: '1', unitPrice: '500', revenueAccountId: accounts.find((a) => a.code === '4000').id, taxRateId: null }] })).json;
  await call('POST', `/api/invoices/${inv.id}/post`);
  const s = await call('GET', `/api/customers/${cust.id}/statement`);
  assert.deepEqual([s.status, s.json.items.length, s.json.amountDue], [200, 1, '500']);
  assert.equal((await call('GET', `/api/customers/${cust.id}/statement?asOf=2026-04-30`)).json.items.length, 0);
  assert.equal((await call('GET', `/api/customers/${cust.id}/statement?asOf=junk`)).status, 422);
  const pdf = await call('GET', `/api/customers/${cust.id}/statement/pdf`);
  assert.deepEqual([pdf.status, pdf.type, pdf.bytes!.subarray(0, 5).toString()], [200, 'application/pdf', '%PDF-']);
  assert.ok(pdfText(pdf.bytes!).includes('Acme Ltd'));
  assert.equal((await call('GET', '/api/customers/nope/statement')).status, 404);
});
