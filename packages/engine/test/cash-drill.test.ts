// KP-8 leftovers (MI-100): the entries behind a cash-basis figure come to exactly that figure, and a report that has no cash basis
// refuses to be asked for one (it never answers on the accrual basis under a cash label).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { createService, type Service } from '../src/service.ts';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/server.ts';
import { createWorkspace } from '../src/workspace.ts';
import { removeDir } from './remove-dir.ts';
import { createServer, fetch } from './secure.ts';

const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const healthy = (svc: Service) => { const r = svc.checkBooks(); assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => !c.ok))); };

/** A book with every kind of cash-basis event, across several months. */
function busyBooks() {
  const db = openDb(':memory:');
  let now = '2026-01-04';
  const svc = createService(db, { today: () => now, clock: () => new Date(now + 'T12:00:00Z') });
  const at = (d: string, fn: () => void) => { now = d; fn(); };
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const tax = svc.createTaxRate({ name: 'Tax 10', ratePercent: '10', accountId: acct('2100') });
  const cust = svc.createCustomer({ name: 'Cust' });
  const cust2 = svc.createCustomer({ name: 'Cust two' });
  const vendor = svc.createVendor({ name: 'Vend' });
  const line = (amount: string, o: { taxed?: boolean; account?: string } = {}) => ({ description: 'x', quantity: '1', unitPrice: amount, revenueAccountId: acct(o.account ?? '4000'), taxRateId: o.taxed ? tax.id : null });
  const invoice = (date: string, lines: ReturnType<typeof line>[], customer = cust.id) => svc.postInvoice(svc.createInvoiceDraft({ customerId: customer, issueDate: date, lines }).id) as any;
  const pay = (date: string, amount: string, allocations: { invoiceId: string; amount: string }[], customer = cust.id) =>
    svc.recordPayment({ customerId: customer, date, method: 'check', accountId: acct('1000'), amount, allocations }) as any;
  let n = 0;
  const bill = (date: string, amount: string, account = '6100') => svc.postBill(svc.createBillDraft({ vendorId: vendor.id, billDate: date, vendorRef: `B${++n}`, lines: [{ description: 'x', quantity: '1', unitPrice: amount, accountId: acct(account) }] }).id) as any;
  const payBill = (date: string, amount: string, allocations: { billId: string; amount: string }[]) =>
    svc.recordBillPayment({ vendorId: vendor.id, date, method: 'check', accountId: acct('1000'), amount, allocations }) as any;
  const manual = (date: string, debit: string, credit: string, amount: string) =>
    svc.postEntry(svc.createDraft({ date, memo: 'manual', lines: [{ accountId: acct(debit), debit: amount, credit: '0' }, { accountId: acct(credit), debit: '0', credit: amount }] }).id);
  const woIncome = svc.createAccount({ code: '4955', name: 'Debt forgiveness income', type: 'revenue' }).id as string;
  svc.setBillWriteOffSettings({ accountId: woIncome, prefix: 'BWO-' });

  let A: any, B: any, C: any, D: any, dep: any, depApp: any, X: any, Y: any, cm: any, vc: any, pre: any;
  at('2026-01-05', () => { A = invoice('2026-01-05', [line('1000', { taxed: true }), line('333.33', { account: '4100' })]); });
  at('2026-01-20', () => { pay('2026-01-20', '500', [{ invoiceId: A.id, amount: '500' }]); manual('2026-01-21', '6200', '1000', '12.5'); });
  at('2026-02-01', () => { B = invoice('2026-02-01', [line('200', { account: '4100' })], cust2.id); });
  at('2026-02-10', () => { D = invoice('2026-02-10', [line('300')]); });
  at('2026-02-12', () => { X = bill('2026-02-12', '400'); });
  at('2026-02-15', () => { pay('2026-02-15', '300', [{ invoiceId: A.id, amount: '300' }]); });
  at('2026-03-01', () => {
    svc.writeOffInvoice(D.id, { amount: '300', date: '2026-03-01', reason: 'uncollectible' });
    dep = pay('2026-03-01', '150', [], cust2.id);
  });
  at('2026-03-03', () => { payBill('2026-03-03', '100', [{ billId: X.id, amount: '100' }]); Y = bill('2026-03-03', '80', '6200'); });
  at('2026-03-05', () => { C = pay('2026-03-05', '100', [{ invoiceId: B.id, amount: '100' }], cust2.id); });
  at('2026-03-10', () => { const r = svc.applyCredit('deposit', dep.id, { invoiceId: B.id, amount: '100', date: '2026-03-10' }) as any; depApp = r.applications.find((x: any) => x.kind === 'deposit'); });
  at('2026-03-15', () => { svc.writeOffBill(X.id, { amount: '300', date: '2026-03-15', reason: 'Vendor forgave it' }); });
  at('2026-03-20', () => { svc.unapply(depApp.id, { reason: 'wrong invoice' }); });
  at('2026-04-01', () => { svc.voidDocument('payment', C.id, { date: '2026-04-01', reason: 'bounced' }); });
  at('2026-04-02', () => {
    svc.applyCredit('deposit', dep.id, { invoiceId: B.id, amount: '50', date: '2026-04-02' });
    cm = svc.postCreditMemo(svc.createCreditMemoDraft({ customerId: cust.id, date: '2026-04-02', lines: [line('40', { taxed: true })] }).id);
    payBill('2026-04-02', '30', [{ billId: Y.id, amount: '30' }]);
  });
  at('2026-04-10', () => {
    svc.createRefund({ customerId: cust.id, date: '2026-04-10', sourceKind: 'credit_memo', sourceId: cm.id, amount: '20', accountId: acct('1000'), method: 'check' });
    vc = svc.postVendorCredit(svc.createVendorCreditDraft({ vendorId: vendor.id, date: '2026-04-10', lines: [{ description: 'x', quantity: '1', unitPrice: '25', accountId: acct('6200') }] }).id);
    pre = payBill('2026-04-10', '60', []);
  });
  at('2026-04-20', () => {
    svc.createVendorRefund({ vendorId: vendor.id, date: '2026-04-20', sourceKind: 'vendor_credit', sourceId: vc.id, amount: '10', accountId: acct('1000'), method: 'check' });
    svc.applyPurchaseCredit('prepayment', pre.id, { billId: Y.id, amount: '20', date: '2026-04-20' });
    pay('2026-04-21', '200', [{ invoiceId: A.id, amount: '200' }]);
  });
  at('2026-05-20', () => { svc.voidPurchase('bill_payment', payBill('2026-05-01', '10', [{ billId: Y.id, amount: '10' }]).id, { date: '2026-05-20', reason: 'wrong bill' }); });
  now = '2026-12-31';
  return { svc, acct, tax, db };
}

type GL = { activity: string; closingBalance: string; lines: { source: string; debit: string; credit: string; entryId: string | null }[]; normalBalance: string };
const sumLines = (a: GL) => a.lines.reduce((t, l) => t + (a.normalBalance === 'credit' ? 1 : -1) * (Number(l.credit) - Number(l.debit)), 0);

const WINDOWS: [string, string][] = [['2026-01-01', '2026-01-31'], ['2026-02-01', '2026-02-28'], ['2026-03-01', '2026-03-31'], ['2026-04-01', '2026-04-30'],
  ['2026-05-01', '2026-05-31'], ['2026-03-15', '2026-04-10'], ['2026-01-01', '2026-12-31']];

test('every account on the cash-basis income statement: the entries behind it come to exactly its figure, in every window', () => {
  const { svc } = busyBooks();
  let nonEmpty = 0;
  for (const [from, to] of WINDOWS) {
    const is = svc.incomeStatement({ from, to, basis: 'cash' }) as any;
    const shown = new Map<string, string>([...is.revenue, ...is.expenses].map((l: any) => [l.accountId, l.amount]));
    for (const a of svc.listAccounts().filter((x) => x.type === 'revenue' || x.type === 'expense')) {
      const gl = svc.generalLedger({ accountId: a.id, from, to, basis: 'cash', preClosing: true }) as any;
      const acc = gl.accounts[0] as GL;
      assert.equal(gl.basis, 'cash');
      assert.equal(acc.activity, shown.get(a.id) ?? '0', `${a.code} ${from}..${to}`);
      assert.ok(Math.abs(sumLines(acc) - Number(acc.activity)) < 1e-9, `${a.code} ${from}..${to}: the lines add up to the figure`);
      for (const l of acc.lines) assert.ok(!['write_off', 'bill_write_off'].includes(l.source), 'a write-off is never behind a cash figure');
      if (acc.lines.length) nonEmpty++;
    }
  }
  assert.ok(nonEmpty > 10, 'the scenario really has entries to look at');
  healthy(svc);
});

test('the cash drill-down shows the payment behind each share, partial payments, unapplications and voids included', () => {
  const { svc, acct } = busyBooks();
  const lines = (code: string, from: string, to: string) => (svc.generalLedger({ accountId: acct(code), from, to, basis: 'cash', preClosing: true }) as any).accounts[0].lines as any[];
  // invoice A: 1000 taxed + 333.33; paid 500, 300 and 200 of 1433.33 + 100 tax: each payment is one line on each account it settles
  const l4000 = lines('4000', '2026-01-01', '2026-12-31');
  assert.equal(l4000.filter((l) => /INV-0001/.test(l.memo)).length, 3, 'three payments settled invoice 1');
  assert.ok(l4000.every((l) => l.entryId), 'every line opens its entry');
  // invoice B is 200 on 4100: a payment, a deposit applied, the deposit unapplied (takes it back), a bounced payment taken back
  const l4100 = lines('4100', '2026-03-01', '2026-04-30').filter((l) => /INV-0002/.test(l.memo));
  assert.ok(l4100.some((l) => Number(l.debit) > 0), 'taking a payment back shows as a debit on revenue');
  assert.equal(lines('4000', '2026-03-01', '2026-03-31').filter((l) => /INV-0003/.test(l.memo)).length, 0, 'the written-off invoice 3 has nothing on the cash basis');
  assert.equal(lines('4955', '2026-01-01', '2026-12-31').length, 0, 'a bill write-off is no income on the cash basis');
  // the voided bill payment is taken back on the day it was voided
  assert.ok(lines('6200', '2026-05-01', '2026-05-31').some((l) => Number(l.credit) > 0));
});

test('the cash-basis balance sheet: every account figure is the cash-basis ledger of that account', () => {
  const { svc, acct } = busyBooks();
  for (const asOf of ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30', '2026-05-31', '2026-12-31']) {
    const bs = svc.balanceSheet({ asOf, basis: 'cash' }) as any;
    const rows = [...bs.assets, ...bs.liabilities, ...bs.equity];
    assert.ok(rows.length > 0);
    for (const r of rows) {
      const acc = (svc.generalLedger({ accountId: r.accountId, to: asOf, basis: 'cash' }) as any).accounts[0] as GL;
      assert.equal(acc.closingBalance, r.amount, `${r.code} as of ${asOf}`);
    }
  }
  // the sales tax account differs from the accrual ledger exactly by the tax on unpaid invoices, shown as its own line
  const tax = (svc.generalLedger({ accountId: acct('2100'), to: '2026-01-31', basis: 'cash' }) as any).accounts[0] as GL;
  assert.ok(tax.lines.some((l) => l.source === 'cash_basis_adjustment' && l.entryId === null));
  // accounts the cash basis does not show cannot be drilled into on that basis
  for (const c of ['1100', '2000']) assert.equal(code(() => svc.generalLedger({ accountId: acct(c), to: '2026-01-31', basis: 'cash' })), 'validation_failed', c);
});

test('the general ledger on the cash basis needs one account, and the accrual one is unchanged', () => {
  const { svc, acct } = busyBooks();
  assert.equal(code(() => svc.generalLedger({ basis: 'cash' })), 'validation_failed');
  assert.equal(code(() => svc.generalLedger({ accountId: acct('4000'), basis: 'weird' })), 'validation_failed');
  const acc = svc.generalLedger({ accountId: acct('4000'), from: '2026-01-01', to: '2026-12-31', basis: 'accrual' }).accounts[0]!;
  assert.equal(acc.activity, (svc.incomeStatement({ from: '2026-01-01', to: '2026-12-31' }) as any).revenue.find((r: any) => r.code === '4000').amount);
  assert.equal((svc.generalLedger({ accountId: acct('4000'), from: '2026-01-01', to: '2026-12-31' }) as any).basis ?? 'accrual', 'accrual');
});

test('a report without a cash basis refuses to be asked for one, and says so in plain words', () => {
  const { svc } = busyBooks();
  for (const [name, fn] of [
    ['trial balance', () => svc.trialBalance({ basis: 'cash' })],
    ['cash flow', () => svc.cashFlow({ basis: 'cash' })],
    ['sales tax', () => svc.salesTaxSummary({ basis: 'cash' })],
    ['receivables aging', () => svc.arAging(undefined, 'cash')],
    ['payables aging', () => svc.apAging(undefined, 'cash')],
    ['dashboard', () => svc.dashboard({ basis: 'cash' })],
  ] as [string, () => unknown][]) {
    try { fn(); assert.fail(`${name} answered a cash-basis request`); } catch (e: any) {
      assert.equal(e.code, 'validation_failed', name);
      assert.match(e.message, /accrual basis only/i, name);
    }
  }
  // the accrual basis asked for by name still works, and the reports that have a cash basis still have it
  for (const fn of [() => svc.trialBalance({ basis: 'accrual' }), () => svc.cashFlow({ basis: 'accrual' }), () => svc.salesTaxSummary({ basis: 'accrual' }), () => svc.arAging(undefined, 'accrual'), () => svc.dashboard({ basis: 'accrual' })]) assert.doesNotThrow(fn);
  assert.equal((svc.equityStatement({ basis: 'cash' }) as any).basis, 'cash');
  assert.equal(code(() => svc.equityStatement({ basis: 'weird' })), 'validation_failed');
  assert.equal(code(() => svc.arAging(undefined, 'weird')), 'validation_failed');
});

test('the API and the exports refuse a basis a report cannot give, and answer the ones that can', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-cashdrill-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Cash Drill Co' });
  const server = createServer(createApp(ws, { withoutSecret: true, devLog: true }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); });
  const port = (server.address() as AddressInfo).port;
  const call = async (path: string) => {
    const res = await fetch(`https://127.0.0.1:${port}${path}`);
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* a file */ }
    return { status: res.status, json };
  };
  for (const p of ['trial-balance', 'cash-flow', 'sales-tax', 'ar-aging', 'ap-aging']) {
    const r = await call(`/api/reports/${p}?basis=cash`);
    assert.equal(r.status, 422, p);
    assert.match(r.json.error?.message ?? r.json.message ?? '', /accrual basis only/i, p);
    assert.equal((await call(`/api/reports/${p}?basis=accrual`)).status, 200, p);
    assert.equal((await call(`/api/reports/${p}?basis=weird`)).status, 422, p);
  }
  assert.equal((await call('/api/dashboard?basis=cash')).status, 422);
  assert.equal((await call('/api/dashboard?basis=accrual')).status, 200);
  assert.equal((await call('/api/reports/general-ledger?basis=cash')).status, 422);
  for (const name of ['trial_balance', 'cash_flow', 'sales_tax', 'ar_aging', 'ap_aging']) {
    assert.equal((await call(`/api/export/csv/${name}?basis=cash`)).status, 422, `${name} csv`);
    for (const format of ['pdf', 'xlsx']) assert.equal((await call(`/api/export/report/${name}?format=${format}&basis=cash`)).status, 422, `${name} ${format}`);
  }
  for (const name of ['income_statement', 'balance_sheet']) {
    assert.equal((await call(`/api/export/csv/${name}?basis=cash`)).status, 200, `${name} csv`);
    assert.equal((await call(`/api/export/report/${name}?format=xlsx&basis=cash`)).status, 200, `${name} xlsx`);
  }
  for (const p of ['income-statement', 'balance-sheet', 'equity-statement']) assert.equal((await call(`/api/reports/${p}?basis=cash`)).json.basis, 'cash', p);
});
