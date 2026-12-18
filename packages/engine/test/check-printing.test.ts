// Printing the check of a bill payment (KP-7): the number counter (in order, never twice, kept when the payment is voided), what the PDF carries, the
// refusals in plain words, the database refusing the same on its own, the change log, who may do it, and the route.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { renderCheckPdf } from '../src/pdf.ts';
import { extractPdfItems } from '../src/pdf-text.ts';
import { createWorkspace } from '../src/workspace.ts';
import { createApp } from '../src/server.ts';
import { removeDir } from './remove-dir.ts';
import { createServer, fetch } from './secure.ts';
import { secureOwner } from './support.ts';

const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const pages = (buf: Buffer) => extractPdfItems(buf);
const pdfText = (buf: Buffer) => pages(buf).flat().map((i) => i.s).join('\n');

function books(change: Record<string, unknown> = {}) {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => '2026-06-15' });
  if (Object.keys(change).length) svc.updateSettings({ ...svc.getSettings(), ...change } as any);
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const vendor = svc.createVendor({ name: 'Bolt Supplies', address: '12 Rivet Road\nSpringfield' });
  const bill = (amount: string, ref: string) =>
    svc.postBill(svc.createBillDraft({ vendorId: vendor.id, billDate: '2026-05-01', vendorRef: ref, lines: [{ description: 'Goods', quantity: '1', unitPrice: amount, accountId: acct('6100') }] }).id) as any;
  const pay = (amount: string, billId: string, o: { method?: string; accountId?: string; memo?: string; allocate?: string } = {}) =>
    svc.recordBillPayment({ vendorId: vendor.id, date: '2026-06-10', method: o.method ?? 'check', accountId: o.accountId ?? acct('1000'), amount, memo: o.memo ?? '', allocations: [{ billId, amount: o.allocate ?? amount }] }) as any;
  return { db, svc, acct, vendor, bill, pay };
}
const render = (r: { data: any }) => renderCheckPdf(r.data);

test('the first print needs the first check number of the account; then numbers run in order, one for each payment', () => {
  const { svc, bill, pay } = books();
  const b = bill('500', 'V-1'); const p1 = pay('100', b.id); const p2 = pay('120', b.id); const p3 = pay('50', b.id);
  const info = svc.billPaymentCheck(p1.id);
  assert.deepEqual([info.canPrint, info.nextNumber, info.check, info.payee, info.amount, info.amountInWords], [true, null, null, 'Bolt Supplies', '100', 'One hundred and 00/100']);
  assert.equal(code(() => svc.printBillPaymentCheck(p1.id, {})), 'check_number_needed');
  assert.equal(code(() => svc.printBillPaymentCheck(p1.id, { nextNumber: 0 })), 'validation_failed');
  assert.equal(code(() => svc.printBillPaymentCheck(p1.id, { nextNumber: 100_000_000 })), 'validation_failed');
  assert.equal(code(() => svc.printBillPaymentCheck(p1.id, { nextNumber: 12.5 })), 'validation_failed');
  assert.equal(svc.printBillPaymentCheck(p1.id, { nextNumber: 1001 }).number, 1001);
  assert.equal(svc.printBillPaymentCheck(p2.id, {}).number, 1002);
  assert.equal(code(() => svc.printBillPaymentCheck(p3.id, { nextNumber: 1002 })), 'check_number_used', 'a number already used cannot be asked for again');
  assert.equal(code(() => svc.printBillPaymentCheck(p3.id, { nextNumber: 5 })), 'check_number_used');
  assert.equal(svc.printBillPaymentCheck(p3.id, { nextNumber: 2000 }).number, 2000, 'a new box of checks may start higher');
  assert.equal(svc.billPaymentCheck(p3.id).nextNumber, 2001);
  assert.deepEqual([svc.billPaymentCheck(p1.id).check?.number, svc.billPaymentCheck(p1.id).check?.status], [1001, 'issued']);
  assert.equal(svc.checkBooks().ok, true, JSON.stringify(svc.checkBooks().checks.filter((c) => !c.ok)));
});

test('each bank account counts its own checks', () => {
  const { svc, acct, bill, pay } = books();
  const other = svc.createAccount({ code: '1010', name: 'Payroll Account', type: 'asset', cashFlow: 'cash' }).id as string;
  const b = bill('500', 'V-1');
  assert.equal(svc.printBillPaymentCheck(pay('10', b.id).id, { nextNumber: 500 }).number, 500);
  assert.equal(svc.printBillPaymentCheck(pay('10', b.id, { accountId: other }).id, { nextNumber: 7 }).number, 7);
  assert.equal(svc.printBillPaymentCheck(pay('10', b.id).id, {}).number, 501);
  assert.equal(svc.printBillPaymentCheck(pay('10', b.id, { accountId: other }).id, {}).number, 8);
  void acct;
});

test('printing the same check again needs a confirmation, keeps its number, and every print is in the change log', () => {
  const { svc, db, bill, pay } = books();
  const p = pay('100', bill('500', 'V-1').id);
  const first = svc.printBillPaymentCheck(p.id, { nextNumber: 1001 });
  assert.equal(code(() => svc.printBillPaymentCheck(p.id, {})), 'check_already_printed');
  assert.equal(code(() => svc.printBillPaymentCheck(p.id, { nextNumber: 1005 })), 'check_already_printed', 'asking for another number does not get a second check');
  const again = svc.printBillPaymentCheck(p.id, { reprint: true });
  assert.equal(again.number, first.number);
  assert.equal(svc.billPaymentCheck(p.id).check?.timesPrinted, 2);
  const log = db.prepare("SELECT table_name, action, detail FROM change_log WHERE table_name IN ('printed_checks','check_counters') ORDER BY id").all() as any[];
  assert.deepEqual(log.map((r) => `${r.table_name}:${r.action}`), ['check_counters:start', 'printed_checks:print', 'printed_checks:print']);
  assert.equal(JSON.parse(log[1].detail).first, true);
  assert.equal(JSON.parse(log[2].detail).reprint, true);
  assert.equal(JSON.parse(log[2].detail).number, 1001);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM printed_checks').get().n, 1, 'one check, however often it is printed');
});

test('voiding the payment voids its check and keeps the number: it is never used again and cannot be printed', () => {
  const { svc, db, bill, pay } = books();
  const b = bill('500', 'V-1'); const p1 = pay('100', b.id); const p2 = pay('100', b.id); const unprinted = pay('30', b.id);
  svc.printBillPaymentCheck(p1.id, { nextNumber: 1001 });
  svc.voidPurchase('bill_payment', p1.id, { reason: 'Wrong vendor' });
  const v = svc.billPaymentCheck(p1.id);
  assert.deepEqual([v.check?.number, v.check?.status, v.canPrint], [1001, 'voided', false]);
  assert.match(v.problem!, /check number 1001 is void/);
  assert.equal(code(() => svc.printBillPaymentCheck(p1.id, { reprint: true })), 'check_voided');
  assert.equal(svc.printBillPaymentCheck(p2.id, {}).number, 1002, 'the voided number is not handed out again');
  assert.equal(db.prepare("SELECT status FROM printed_checks WHERE number = 1001").get().status, 'voided');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM printed_checks').get().n, 2, 'the voided check stays on record');
  svc.voidPurchase('bill_payment', unprinted.id, { reason: 'Wrong amount' });
  assert.equal(code(() => svc.printBillPaymentCheck(unprinted.id, {})), 'check_voided');
  assert.equal(svc.billPaymentCheck(unprinted.id).check, null, 'a payment voided before any print has no check');
  assert.equal(svc.checkBooks().ok, true, JSON.stringify(svc.checkBooks().checks.filter((c) => !c.ok)));
});

test('what cannot be printed is refused in plain words: not a check payment, a non-bank account, an amount a check cannot hold', () => {
  const { svc, db, acct, bill, pay } = books({ amountDecimals: 4 });
  const b = bill('2000000000', 'V-big');
  const small = bill('500', 'V-1');
  assert.match(svc.billPaymentCheck(pay('40', small.id, { method: 'transfer' }).id).problem!, /not as a check/);
  assert.equal(code(() => svc.printBillPaymentCheck(pay('40', small.id, { method: 'cash' }).id, { nextNumber: 1 })), 'check_not_printable');
  assert.match(svc.billPaymentCheck(pay('10.005', small.id).id).problem!, /whole cents/);
  assert.match(svc.billPaymentCheck(pay('1000000000', b.id).id).problem!, /at most 999,999,999\.99/);
  const top = pay('999999999.99', b.id);
  assert.equal(svc.billPaymentCheck(top.id).amountInWords, 'Nine hundred ninety-nine million nine hundred ninety-nine thousand nine hundred ninety-nine and 99/100');
  assert.equal(svc.printBillPaymentCheck(top.id, { nextNumber: 1 }).number, 1);
  // a payment made before accounts had to be bank accounts: its account is reclassified, and checks are refused on it
  svc.setCashFlow(acct('1200'), { cashFlow: 'cash' });
  const old = pay('10', small.id, { accountId: acct('1200') });
  svc.setCashFlow(acct('1200'), { cashFlow: 'operating' });
  assert.match(svc.billPaymentCheck(old.id).problem!, /not an active bank or cash account/);
  assert.equal(code(() => svc.printBillPaymentCheck(old.id, { nextNumber: 1 })), 'check_not_printable');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM check_counters').get().n, 1, 'a refused print leaves nothing behind');
  assert.equal(code(() => svc.billPaymentCheck('nope')), 'not_found');
});

test('the last possible check number is used once and then the account is full', () => {
  const { svc, bill, pay } = books();
  const b = bill('500', 'V-1');
  assert.equal(svc.printBillPaymentCheck(pay('10', b.id).id, { nextNumber: 99_999_999 }).number, 99_999_999);
  const p = pay('10', b.id);
  assert.match(svc.billPaymentCheck(p.id).problem!, /used up/);
  assert.equal(code(() => svc.printBillPaymentCheck(p.id, {})), 'check_numbers_used_up');
});

test('the database keeps the counter honest on its own, whatever the engine does', () => {
  const { svc, db, acct, bill, pay } = books();
  const b = bill('500', 'V-1'); const p1 = pay('100', b.id); const p2 = pay('50', b.id); const p3 = pay('10', b.id, { method: 'cash' });
  svc.printBillPaymentCheck(p1.id, { nextNumber: 1001 });
  const row = db.prepare('SELECT * FROM printed_checks').get() as any;
  const ins = (id: string, number: number, payment: string, account = acct('1000'), status = 'issued') =>
    db.prepare("INSERT INTO printed_checks(id, account_id, number, payment_id, status, issued_by, issued_at) VALUES (?,?,?,?,?,'user-owner','now')").run(id, account, number, payment, status);
  assert.throws(() => ins('d1', 1001, p2.id), /next number/, 'a number cannot repeat');
  assert.throws(() => ins('d2', 1003, p2.id), /next number/, 'a number cannot be skipped to');
  assert.throws(() => ins('d3', 1000, p2.id), /next number/, 'nor taken from the past');
  assert.throws(() => ins('d4', 1002, p1.id), /UNIQUE|next number/, 'a payment has one check');
  assert.throws(() => ins('d5', 1002, p3.id), /made by check/, 'a payment made another way has none');
  assert.throws(() => ins('d6', 1002, p2.id, acct('1000'), 'voided'), /issued, not voided/);
  assert.throws(() => ins('d7', 1002, 'no-such-payment'), /posted bill payment/);
  assert.throws(() => db.prepare('UPDATE check_counters SET next_number = 5').run(), /only go up/);
  assert.throws(() => db.prepare('DELETE FROM check_counters').run(), /cannot be deleted/);
  assert.throws(() => db.prepare('UPDATE printed_checks SET number = 9').run(), /only be voided/);
  assert.throws(() => db.prepare("UPDATE printed_checks SET status = 'voided', voided_at = 'now'").run(), /voiding its payment/, 'a check is voided only along with its payment');
  assert.throws(() => db.prepare('DELETE FROM printed_checks').run(), /cannot be deleted/);
  assert.throws(() => db.prepare("INSERT INTO check_counters(account_id, next_number, created_by, created_at, updated_at) VALUES (?, 1, 'user-owner', 'now', 'now')").run(acct('1200')), /bank or cash account/);
  void row;
  svc.voidPurchase('bill_payment', p1.id, { reason: 'Wrong vendor' });
  assert.throws(() => db.prepare("UPDATE printed_checks SET status = 'issued', voided_at = NULL").run(), /stays voided|only be voided/, 'a voided check never comes back');
  assert.equal(db.prepare('SELECT next_number FROM check_counters').get().next_number, 1002, 'voiding changed no counter');
});

test('who may do it: a viewer can read the check details but not print; a bookkeeper prints', () => {
  const { svc, bill, pay } = books();
  secureOwner(svc);
  const mk = (username: string, role: 'viewer' | 'bookkeeper') => svc.createUser({ username, role, password: 'a long enough passphrase 1' }).id;
  const viewer = mk('vivian', 'viewer'); const keeper = mk('boris', 'bookkeeper');
  const p = pay('100', bill('500', 'V-1').id);
  assert.equal(svc.as(viewer, () => svc.billPaymentCheck(p.id)).canPrint, true);
  assert.equal(code(() => svc.as(viewer, () => svc.printBillPaymentCheck(p.id, { nextNumber: 1 }))), 'forbidden');
  assert.equal(svc.as(keeper, () => svc.printBillPaymentCheck(p.id, { nextNumber: 1 })).number, 1);
});

test('the PDF is one US letter page with the check on top and the stub below, and prints no bank account numbers', async () => {
  const { svc, bill, pay } = books();
  const b1 = bill('300', 'INV-7781'); const b2 = bill('200', 'INV-7782');
  const p = svc.recordBillPayment({ vendorId: b1.vendorId, date: '2026-06-10', method: 'check', accountId: svc.listAccounts().find((a) => a.code === '1000')!.id, amount: '1234.56', memo: 'June supplies',
    allocations: [{ billId: b1.id, amount: '300' }, { billId: b2.id, amount: '200' }] }) as any;
  void pay;
  const r = svc.printBillPaymentCheck(p.id, { nextNumber: 4711 });
  const bytes = await render(r);
  assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
  const doc = pages(bytes);
  assert.equal(doc.length, 1, 'one page');
  const items = doc.flat();
  const text = items.map((i) => i.s).join('\n');
  for (const want of ['4711', 'Bolt Supplies', '$1,234.56', 'One thousand two hundred thirty-four and 56/100 dollars', 'June supplies', 'AUTHORIZED SIGNATURE', 'PAY TO THE', 'MEMO', 'Check stub', 'INV-7781', 'INV-7782', 'Prepayment', 'Total'])
    assert.ok(text.includes(want), `${want} is on the page`);
  assert.ok(text.includes('300.00') && text.includes('200.00') && text.includes('734.56'), 'the stub lists each bill and the prepayment');
  assert.ok(!/\b1000\b/.test(text.replace('4711', '')), 'the account code (1000) is not printed');
  // the check fills the top third of the page (a PDF's y counts up from the bottom edge), the stub is below it, and the strip for the bank's own printing is empty
  const y = (s: string) => items.find((i) => i.s.includes(s))!.y;
  assert.ok(y('AUTHORIZED SIGNATURE') > 792 * 2 / 3 && y('PAY TO THE') > 792 * 2 / 3 && y('MEMO') > 792 * 2 / 3, 'the check is in the top third');
  assert.ok(y('Check stub') < 792 * 2 / 3 && y('Total') < y('Check stub'), 'the stub is below the check');
  assert.ok(items.every((i) => !(i.y > 530 && i.y < 553)), 'nothing is printed in the strip left for the bank');
  assert.match(bytes.toString('latin1'), /MediaBox\s*\[\s*0 0 612 792\s*\]/, 'US letter');
  assert.ok(items.every((i) => !/^\d{9}$/.test(i.s.trim())), 'no nine-digit routing number');
});

test('a long list of bills carries on to a second page of stub, never past the page, and the words stay exact', async () => {
  const { svc, bill, vendor, acct } = books();
  const bills = Array.from({ length: 70 }, (_, i) => bill('10', `LONG-${i + 1}`));
  const p = svc.recordBillPayment({ vendorId: vendor.id, date: '2026-06-10', method: 'check', accountId: acct('1000'), amount: '700', allocations: bills.map((b) => ({ billId: b.id, amount: '10' })) }) as any;
  const bytes = await render(svc.printBillPaymentCheck(p.id, { nextNumber: 1 }));
  const doc = extractPdfItems(bytes);
  assert.ok(doc.length >= 2, 'more than one page');
  const text = doc.flat().map((i) => i.s).join('\n');
  assert.ok(text.includes('LONG-1') && text.includes('LONG-70') && text.includes('Seven hundred and 00/100'));
  assert.ok(text.includes('(continued)'));
});

test('a company in another currency and number format gets its own code and separators', async () => {
  const { svc, bill, pay } = books({ currency: 'EUR', numberFormat: 'eu', dateFormat: 'DD/MM/YYYY' });
  const p = pay('1234.5', bill('2000', 'V-1').id);
  const text = pdfText(await render(svc.printBillPaymentCheck(p.id, { nextNumber: 9 })));
  assert.ok(text.includes('10/06/2026'), 'company date format');
  assert.ok(text.includes('EUR 1.234,50'), 'company number format and currency');
  assert.ok(text.includes('One thousand two hundred thirty-four and 50/100 EUR'));
});

test('HTTP: the check details, the print as a PDF, and the second print only when confirmed', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-check-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Check Co' });
  const server = createServer(createApp(ws, { withoutSecret: true, devLog: true }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); });
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`https://127.0.0.1:${port}${path}`, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body === undefined ? undefined : JSON.stringify(body) });
    const type = res.headers.get('content-type') ?? '';
    return { status: res.status, type, disposition: res.headers.get('content-disposition') ?? '', json: type.includes('json') ? await res.json() as any : null, bytes: type.includes('json') ? null : Buffer.from(await res.arrayBuffer()) };
  };
  const accounts = (await call('GET', '/api/accounts')).json as any[];
  const id = (c: string) => accounts.find((a) => a.code === c).id;
  const v = (await call('POST', '/api/vendors', { name: 'Bolt Supplies' })).json;
  const bill = (await call('POST', '/api/bills', { vendorId: v.id, billDate: '2026-05-01', vendorRef: 'V-1', lines: [{ description: 'Goods', quantity: '1', unitPrice: '500', accountId: id('6100') }] })).json;
  await call('POST', `/api/bills/${bill.id}/post`);
  const pay = (await call('POST', '/api/bill-payments', { vendorId: v.id, date: '2026-06-10', method: 'check', accountId: id('1000'), amount: '500', allocations: [{ billId: bill.id, amount: '500' }] })).json;
  const info = await call('GET', `/api/bill-payments/${pay.id}/check`);
  assert.deepEqual([info.status, info.json.canPrint, info.json.nextNumber, info.json.amountInWords], [200, true, null, 'Five hundred and 00/100']);
  const need = await call('POST', `/api/bill-payments/${pay.id}/check`, {});
  assert.deepEqual([need.status, need.json.error.code], [422, 'check_number_needed']);
  const out = await call('POST', `/api/bill-payments/${pay.id}/check`, { nextNumber: 1001 });
  assert.deepEqual([out.status, out.type, out.bytes!.subarray(0, 5).toString()], [200, 'application/pdf', '%PDF-']);
  assert.match(out.disposition, /Check-1001\.pdf/);
  assert.ok(pdfText(out.bytes!).includes('1001'));
  const second = await call('POST', `/api/bill-payments/${pay.id}/check`, {});
  assert.deepEqual([second.status, second.json.error.code], [409, 'check_already_printed']);
  assert.equal((await call('POST', `/api/bill-payments/${pay.id}/check`, { reprint: true })).status, 200);
  assert.equal((await call('GET', `/api/bill-payments/${pay.id}/check`)).json.check.timesPrinted, 2);
  assert.equal((await call('GET', '/api/bill-payments/nope/check')).status, 404);
  assert.equal((await call('POST', '/api/bill-payments/nope/check', {})).status, 404);
});
