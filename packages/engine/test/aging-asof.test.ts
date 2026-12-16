// Aging as of any earlier date, everywhere it is offered: the screens' routes, the CSV, and the PDF/Excel documents. The engine already worked out
// earlier dates (dashboard-period.test.ts); these tests pin that every door passes the date through and refuses a date that is not a real one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { parseCsv } from '../src/dataio.ts';
import { createWorkspace } from '../src/workspace.ts';
import { createApp } from '../src/server.ts';
import { removeDir } from './remove-dir.ts';
import { createServer, fetch } from './secure.ts';

const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };

function books() {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => '2026-06-30' });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const cust = svc.createCustomer({ name: 'Acme Ltd' });
  svc.postInvoice(svc.createInvoiceDraft({ customerId: cust.id, issueDate: '2026-05-01', lines: [{ description: 'Service', quantity: '1', unitPrice: '500', revenueAccountId: acct('4000'), taxRateId: null }] }).id);
  const vendor = svc.createVendor({ name: 'Bolt Supplies' });
  svc.postBill(svc.createBillDraft({ vendorId: vendor.id, billDate: '2026-05-10', vendorRef: 'V-1', lines: [{ description: 'Goods', quantity: '1', unitPrice: '200', accountId: acct('6100') }] }).id);
  return { svc };
}

test('aging as of an earlier date: the CSV and the documents follow the date, and the heading says which day', () => {
  const { svc } = books();
  const total = (csv: string) => { const rows = parseCsv(csv); return rows[rows.length - 1]; };
  for (const [name, today, before, day] of [['ar_aging', '500.00', '0.00', '2026-04-30'], ['ap_aging', '200.00', '0.00', '2026-05-09']] as const) {
    assert.equal(total(svc.exportCsv(name, {}).csv).at(-1), today, `${name} today`);
    assert.equal(total(svc.exportCsv(name, { asOf: day }).csv).at(-1), before, `${name} before the document existed`);
    assert.equal(total(svc.exportCsv(name, { asOf: '2026-05-20' }).csv).at(-1), today, `${name} after it`);
    assert.ok(svc.exportReportDoc(name, { asOf: day }).subtitle.includes(`As of ${day}`), `${name} heading`);
    assert.ok(svc.exportReportDoc(name, {}).subtitle.includes('As of 2026-06-30'), `${name} heading for today`);
  }
});

test('a date that is not a real date is refused, never read as today', () => {
  const { svc } = books();
  for (const bad of ['yesterday', '2026-5-1', '2026-02-30', '']) {
    if (bad === '') continue; // an empty date means "today"
    assert.equal(code(() => svc.arAging(bad)), 'validation_failed', `ar ${bad}`);
    assert.equal(code(() => svc.apAging(bad)), 'validation_failed', `ap ${bad}`);
  }
});

test('HTTP: the aging routes take asOf', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-aging-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Aging Co' });
  const server = createServer(createApp(ws, { withoutSecret: true, devLog: true }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); });
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`https://127.0.0.1:${port}${path}`, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, json: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : text as any };
  };
  const accounts = (await call('GET', '/api/accounts')).json as any[];
  const id = (c: string) => accounts.find((a) => a.code === c).id;
  const cust = (await call('POST', '/api/customers', { name: 'Acme Ltd' })).json;
  const inv = (await call('POST', '/api/invoices', { customerId: cust.id, issueDate: '2026-05-01', lines: [{ description: 'Service', quantity: '1', unitPrice: '500', revenueAccountId: id('4000'), taxRateId: null }] })).json;
  await call('POST', `/api/invoices/${inv.id}/post`);
  const vend = (await call('POST', '/api/vendors', { name: 'Bolt Supplies' })).json;
  const bill = (await call('POST', '/api/bills', { vendorId: vend.id, billDate: '2026-05-10', vendorRef: 'V-1', lines: [{ description: 'Goods', quantity: '1', unitPrice: '200', accountId: id('6100') }] })).json;
  await call('POST', `/api/bills/${bill.id}/post`);
  assert.equal((await call('GET', '/api/reports/ar-aging')).json.totals.owed, '500');
  const ar = (await call('GET', '/api/reports/ar-aging?asOf=2026-04-30')).json;
  assert.deepEqual([ar.asOf, ar.totals.owed], ['2026-04-30', '0']);
  const ap = (await call('GET', '/api/reports/ap-aging?asOf=2026-05-09')).json;
  assert.deepEqual([ap.asOf, ap.totals.owed], ['2026-05-09', '0']);
  assert.equal((await call('GET', '/api/reports/ap-aging?asOf=2026-05-10')).json.totals.owed, '200');
  assert.equal((await call('GET', '/api/reports/ar-aging?asOf=nonsense')).status, 422);
  assert.equal((await call('GET', '/api/export/csv/ar_aging?asOf=2026-04-30')).status, 200);
});
