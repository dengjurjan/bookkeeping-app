// M6 reports: cash flow, equity statement, sales tax summary, cash basis. Expected figures are worked out by hand in the comments.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { MIGRATIONS, openDb } from '../src/db.ts';
import { createService, type Service } from '../src/service.ts';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/server.ts';
import { createWorkspace } from '../src/workspace.ts';
import { removeDir } from './remove-dir.ts';
import { createServer, fetch } from './secure.ts';

const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const healthy = (svc: Service) => {
  const r = svc.checkBooks();
  assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => !c.ok)));
};

function company(today = '2026-06-30') {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => today });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const manual = (date: string, debit: string, credit: string, amount: string) =>
    svc.postEntry(svc.createDraft({ date, memo: 'm', lines: [{ accountId: acct(debit), debit: amount, credit: '0' }, { accountId: acct(credit), debit: '0', credit: amount }] }).id);
  const tax = svc.createTaxRate({ name: 'Tax 10', ratePercent: '10', accountId: acct('2100') });
  const cust = svc.createCustomer({ name: 'Cust' });
  const cust2 = svc.createCustomer({ name: 'Cust two' });
  const vendor = svc.createVendor({ name: 'Vend' });
  const line = (amount: string, o: { taxed?: boolean; account?: string } = {}) => ({ description: 'x', quantity: '1', unitPrice: amount, revenueAccountId: acct(o.account ?? '4000'), taxRateId: o.taxed ? tax.id : null });
  const invoice = (date: string, amount: string, o: { taxed?: boolean; customer?: string } = {}) =>
    svc.postInvoice(svc.createInvoiceDraft({ customerId: o.customer ?? cust.id, issueDate: date, lines: [line(amount, o)] }).id);
  const pay = (date: string, amount: string, allocations: { invoiceId: string; amount: string }[], customer = cust.id) =>
    svc.recordPayment({ customerId: customer, date, method: 'check', accountId: acct('1000'), amount, allocations });
  let n = 0;
  const bill = (date: string, amount: string) =>
    svc.postBill(svc.createBillDraft({ vendorId: vendor.id, billDate: date, vendorRef: `B${++n}`, lines: [{ description: 'x', quantity: '1', unitPrice: amount, accountId: acct('6100') }] }).id);
  const payBill = (date: string, amount: string, allocations: { billId: string; amount: string }[]) =>
    svc.recordBillPayment({ vendorId: vendor.id, date, method: 'check', accountId: acct('1000'), amount, allocations });
  return { db, svc, acct, manual, tax, cust, cust2, vendor, line, invoice, pay, bill, payBill };
}

const amountOf = (lines: { code: string; amount: string }[], c: string) => lines.find((l) => l.code === c)?.amount ?? '0';

// ================================================================= cash flow and equity

test('cash flow (indirect) groups every movement and ties to the cash account', () => {
  const w = company();
  const { svc } = w;
  w.manual('2026-05-01', '1000', '3000', '1000');   // owner puts money in
  w.manual('2026-05-02', '1500', '1000', '400');    // buys equipment
  w.manual('2026-05-03', '1000', '2500', '500');    // takes a loan
  const inv = w.invoice('2026-05-05', '100', { taxed: true }); // 110 with tax
  w.bill('2026-05-06', '40');
  w.pay('2026-05-10', '50', [{ invoiceId: inv.id, amount: '50' }]);
  w.manual('2026-05-15', '3200', '1000', '100');    // owner takes money out
  const cf = svc.cashFlow({ from: '2026-05-01', to: '2026-05-31' });
  // net income 100 - 40 = 60; receivables up 60 (-60); sales tax owed 10 (+10); payables 40 (+40) -> operating 50
  assert.equal(cf.operating.total, '50');
  assert.equal(cf.operating.lines[0].name, 'Net income');
  assert.equal(cf.operating.lines[0].amount, '60');
  assert.equal(amountOf(cf.operating.lines, '1100'), '-60');
  assert.equal(amountOf(cf.operating.lines, '2100'), '10');
  assert.equal(amountOf(cf.operating.lines, '2000'), '40');
  assert.equal(cf.investing.total, '-400');
  assert.equal(cf.financing.total, '1400'); // 1000 in, 500 loan, 100 out
  assert.equal(amountOf(cf.financing.lines, '3200'), '-100');
  assert.equal(cf.netChange, '1050');
  assert.equal(cf.openingCash, '0');
  assert.equal(cf.closingCash, '1050');
  assert.equal(cf.agrees, true);
  // a later month starts from the cash that is already there
  w.pay('2026-06-10', '60', [{ invoiceId: inv.id, amount: '60' }]);
  const june = svc.cashFlow({ from: '2026-06-01', to: '2026-06-30' });
  assert.equal(june.openingCash, '1050');
  assert.equal(june.netChange, '60');
  assert.equal(june.operating.lines[0].amount, '0');
  assert.equal(june.agrees, true);
  healthy(svc);
});

test('equity statement: opening + net income + contributions - drawings = closing, and it ties to the balance sheet', () => {
  const w = company();
  const { svc } = w;
  w.manual('2026-05-01', '1000', '3000', '1000');
  const inv = w.invoice('2026-05-05', '100', { taxed: true });
  w.bill('2026-05-06', '40');
  w.pay('2026-05-10', '50', [{ invoiceId: inv.id, amount: '50' }]);
  w.manual('2026-05-15', '3200', '1000', '100');
  const eq = svc.equityStatement({ from: '2026-05-01', to: '2026-05-31' });
  assert.equal(eq.openingEquity, '0');
  assert.equal(eq.netIncome, '60');
  assert.equal(eq.otherChanges, '900');
  assert.equal(eq.closingEquity, '960');
  assert.equal(eq.agrees, true);
  assert.equal(eq.accounts.find((a) => a.code === '3000')!.increase, '1000');
  assert.equal(eq.accounts.find((a) => a.code === '3200')!.decrease, '100');
  const next = svc.equityStatement({ from: '2026-06-01', to: '2026-06-30' });
  assert.equal(next.openingEquity, '960');
  assert.equal(next.closingEquity, '960');
  assert.equal(next.agrees, true);
  healthy(svc);
});

test('both statements still tie across a closed fiscal year', () => {
  const w = company('2027-03-15');
  const { svc } = w;
  w.manual('2026-02-01', '1000', '3000', '1000');
  w.invoice('2026-03-01', '300');
  w.bill('2026-03-02', '120');
  for (let m = 1; m <= 12; m++) svc.closePeriod(`2026-${String(m).padStart(2, '0')}`);
  svc.closeFiscalYear(2026);
  const cf = svc.cashFlow({ from: '2026-01-01', to: '2027-03-15' });
  const eq = svc.equityStatement({ from: '2026-01-01', to: '2027-03-15' });
  assert.equal(cf.agrees, true);
  assert.equal(eq.agrees, true);
  assert.equal(eq.netIncome, '180');
  assert.equal(eq.closingEquity, '1180');
  const later = svc.equityStatement({ from: '2027-01-01', to: '2027-03-15' });
  assert.equal(later.openingEquity, '1180');
  assert.equal(later.agrees, true);
  healthy(svc);
});

// ================================================================= sales tax

test('sales tax summary: per rate, credit memos subtract, voids net out, and it proves itself against the tax account', () => {
  const w = company();
  const { svc } = w;
  w.invoice('2026-05-02', '100', { taxed: true });                 // tax 10
  w.invoice('2026-05-03', '200', { taxed: true });                 // tax 20
  w.invoice('2026-05-04', '50');                                   // not taxed
  const gone = w.invoice('2026-05-05', '40', { taxed: true });     // tax 4, voided the same month
  svc.voidDocument('invoice', gone.id, { date: '2026-05-06', reason: 'entered twice' });
  svc.postCreditMemo(svc.createCreditMemoDraft({ customerId: w.cust.id, date: '2026-05-20', lines: [w.line('30', { taxed: true })] }).id); // 3
  w.invoice('2026-04-01', '1000', { taxed: true });                // outside May
  const may = svc.salesTaxSummary({ from: '2026-05-01', to: '2026-05-31' });
  const r = may.rates[0];
  assert.equal(may.rates.length, 1);
  assert.equal(r.taxableSales, '300');
  assert.equal(r.taxCharged, '30');
  assert.equal(r.creditNet, '30');
  assert.equal(r.creditTax, '3');
  assert.equal(r.netTaxable, '270');
  assert.equal(r.netTax, '27');
  assert.equal(may.notTaxed.sales, '50');
  assert.equal(may.agrees, true);
  assert.equal(may.reconciliation[0].ledger, '27');
  // a remittance to the tax authority is shown but is not a document, so it never breaks the proof
  w.manual('2026-05-25', '2100', '1000', '27');
  const after = svc.salesTaxSummary({ from: '2026-05-01', to: '2026-05-31' });
  assert.equal(after.agrees, true);
  assert.equal(after.reconciliation[0].otherEntries, '-27');
  // a document voided in a later month is counted at its own date and reversed at the void date
  const late = w.invoice('2026-05-28', '100', { taxed: true });
  svc.voidDocument('invoice', late.id, { date: '2026-06-02', reason: 'customer cancelled' });
  assert.equal(svc.salesTaxSummary({ from: '2026-05-01', to: '2026-05-31' }).rates[0].netTax, '37');
  const june = svc.salesTaxSummary({ from: '2026-06-01', to: '2026-06-30' });
  assert.equal(june.rates[0].netTax, '-10');
  assert.equal(june.agrees, true);
  healthy(svc);
});

// ================================================================= cash basis

test('cash basis recognises revenue and expense in proportion to what each payment settles', () => {
  const w = company();
  const { svc } = w;
  const inv = w.invoice('2026-05-01', '100', { taxed: true }); // 110
  w.pay('2026-05-20', '55', [{ invoiceId: inv.id, amount: '55' }]);
  w.pay('2026-06-10', '55', [{ invoiceId: inv.id, amount: '55' }]);
  const b = w.bill('2026-05-02', '40');
  w.payBill('2026-05-15', '10', [{ billId: b.id, amount: '10' }]);
  w.payBill('2026-06-12', '30', [{ billId: b.id, amount: '30' }]);
  w.manual('2026-05-20', '6200', '1000', '5');
  const q = (from: string, to: string) => svc.incomeStatement({ from, to, basis: 'cash' }) as any;
  const accrual = svc.incomeStatement({ from: '2026-05-01', to: '2026-05-31' }) as any;
  assert.equal(accrual.totalRevenue, '100');
  assert.equal(accrual.totalExpenses, '45');
  const may = q('2026-05-01', '2026-05-31');
  // 55 of 110 paid: half of the 100 is revenue, the tax part is never revenue; 10 of the 40 bill is paid; the manual 5 counts as posted
  assert.equal(may.totalRevenue, '50');
  assert.equal(amountOf(may.expenses, '6100'), '10');
  assert.equal(amountOf(may.expenses, '6200'), '5');
  assert.equal(may.netIncome, '35');
  assert.equal(may.accrualNetIncome, '55');
  assert.equal(may.timingDifference, '-20');
  const june = q('2026-06-01', '2026-06-30');
  assert.equal(june.totalRevenue, '50');
  assert.equal(june.totalExpenses, '30');
  // over the whole span everything is settled, so both bases agree exactly and the bridge is empty
  const both = q('2026-05-01', '2026-06-30');
  assert.equal(both.netIncome, '55');
  assert.equal(both.timingDifference, '0');
  assert.deepEqual(both.bridge, []);
  healthy(svc);
});

test('cash basis: deposits wait until applied, credit memo refunds take revenue back, write-offs change nothing', () => {
  const w = company();
  const { svc } = w;
  const dep = w.pay('2026-06-15', '200', [], w.cust2.id);                   // money held, not income
  const inv2 = w.invoice('2026-06-20', '50', { customer: w.cust2.id });
  const wo = w.invoice('2026-06-01', '30');
  svc.writeOffInvoice(wo.id, { amount: '30', date: '2026-06-02', reason: 'uncollectible' });
  const cm = svc.postCreditMemo(svc.createCreditMemoDraft({ customerId: w.cust.id, date: '2026-06-05', lines: [w.line('30', { taxed: true })] }).id); // 33
  const cash = (to: string) => svc.incomeStatement({ from: '2026-06-01', to, basis: 'cash' }) as any;
  assert.equal(cash('2026-06-19').totalRevenue, '0');                         // a deposit is not revenue
  svc.applyCredit('deposit', dep.id, { invoiceId: inv2.id, amount: '20', date: '2026-06-21' });
  assert.equal(cash('2026-06-21').totalRevenue, '20');                        // 20 of 50 settled, once applied
  assert.equal(cash('2026-06-21').totalExpenses, '0');                        // the written-off bad debt is not an expense yet
  svc.createRefund({ customerId: w.cust.id, date: '2026-06-25', sourceKind: 'credit_memo', sourceId: cm.id, amount: '33', accountId: w.acct('1000'), method: 'check' });
  assert.equal(cash('2026-06-30').totalRevenue, '-10');                       // 20 - 30 (the credit memo's own lines, not its tax)
  healthy(svc);
});

test('cash basis: a voided payment takes its revenue back on the day it was voided', () => {
  const w = company();
  const { svc } = w;
  const inv = w.invoice('2026-05-01', '100');
  const p = w.pay('2026-05-10', '100', [{ invoiceId: inv.id, amount: '100' }]);
  svc.voidDocument('payment', p.id, { date: '2026-06-05', reason: 'bounced' });
  const cash = (from: string, to: string) => svc.incomeStatement({ from, to, basis: 'cash' }) as any;
  assert.equal(cash('2026-05-01', '2026-05-31').totalRevenue, '100');
  assert.equal(cash('2026-06-01', '2026-06-30').totalRevenue, '-100');
  assert.equal(cash('2026-05-01', '2026-06-30').totalRevenue, '0');
  healthy(svc);
});

test('cash basis: once everything is settled it matches accrual exactly, line by line, at any decimal places', () => {
  for (const places of [0, 2, 3]) {
    const w = company('2027-01-31');
    const { svc } = w;
    svc.updateSettings({ ...svc.getSettings(), amountDecimals: places, unitDecimals: places, taxRounding: places === 2 ? 'document' : 'line' });
    let seed = 7 + places;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    const money = (cents: number) => (places === 0 ? String(Math.max(1, Math.round(cents / 100))) : (cents / 10 ** 2).toFixed(places));
    for (let i = 0; i < 25; i++) {
      const date = `2026-${String(1 + rnd(6)).padStart(2, '0')}-${String(1 + rnd(27)).padStart(2, '0')}`;
      const inv = svc.postInvoice(svc.createInvoiceDraft({ customerId: w.cust.id, issueDate: date, lines: [
        w.line(money(100 + rnd(90000)), { taxed: rnd(2) === 0 }), w.line(money(100 + rnd(5000)), { taxed: true, account: '4100' })] }).id) as any;
      let left = BigInt(Math.round(Number(inv.total) * 10 ** places));
      const parts = 1 + rnd(3);
      for (let k = 0; k < parts; k++) {
        const take = k === parts - 1 ? left : BigInt(Math.max(1, Math.floor(Number(left) / 2)));
        left -= take;
        const amt = places === 0 ? String(take) : (Number(take) / 10 ** places).toFixed(places);
        svc.recordPayment({ customerId: w.cust.id, date: `2026-${String(7 + k).padStart(2, '0')}-10`, method: 'check', accountId: w.acct('1000'), amount: amt, allocations: [{ invoiceId: inv.id, amount: amt }] });
      }
    }
    const cash = svc.incomeStatement({ from: '2026-01-01', to: '2026-12-31', basis: 'cash' }) as any;
    const acc = svc.incomeStatement({ from: '2026-01-01', to: '2026-12-31' }) as any;
    assert.deepEqual(cash.bridge, [], `places ${places}`);
    assert.equal(cash.revenue.length, acc.revenue.length);
    for (const l of acc.revenue) assert.equal(amountOf(cash.revenue, l.code), l.amount, `places ${places}, account ${l.code}`);
    assert.equal(cash.netIncome, acc.netIncome);
    healthy(svc);
  }
});

// ================================================================= cash flow classes: every layer

test('a new account gets a sensible class, and the class can be changed within the rules', () => {
  const w = company();
  const { svc } = w;
  const mk = (c: string, name: string, type: any) => svc.createAccount({ code: c, name, type }) as any;
  assert.equal(mk('1050', 'Savings Account', 'asset').cashFlow, 'cash');
  assert.equal(mk('1600', 'Delivery Vehicle', 'asset').cashFlow, 'investing');
  assert.equal(mk('1610', 'Accumulated Depreciation', 'asset').cashFlow, 'operating');
  assert.equal(mk('2600', 'Bank Loan', 'liability').cashFlow, 'financing');
  assert.equal(mk('2610', 'Gift Cards', 'liability').cashFlow, 'operating');
  assert.equal(mk('3300', 'Partner Capital', 'equity').cashFlow, 'financing');
  assert.equal(mk('7000', 'Misc', 'expense').cashFlow, null);
  const a = svc.listAccounts().find((x) => x.code === '1200')!;
  assert.equal((svc.setCashFlow(a.id, { cashFlow: 'investing' }) as any).cashFlow, 'investing');
  assert.equal(code(() => svc.setCashFlow(a.id, { cashFlow: 'financing' })), 'validation_failed');
  assert.equal(code(() => svc.setCashFlow(svc.listAccounts().find((x) => x.code === '4000')!.id, { cashFlow: 'operating' })), 'validation_failed');
  assert.equal(code(() => svc.setCashFlow(svc.listAccounts().find((x) => x.code === '3000')!.id, { cashFlow: 'operating' })), 'validation_failed');
  for (const c of ['1100', '2000', '2400', '1350'])
    assert.equal(code(() => svc.setCashFlow(svc.listAccounts().find((x) => x.code === c)!.id, { cashFlow: c === '2000' || c === '2400' ? 'financing' : 'cash' })), 'validation_failed', c);
  healthy(svc);
});

test('the database refuses a wrong class and a non-operating control account, even around the engine', () => {
  const w = company();
  const { svc, db, acct } = w;
  const set = (c: string, v: string | null) => db.prepare('UPDATE accounts SET cash_flow = ? WHERE code = ?').run(v, c);
  assert.throws(() => set('1000', 'financing'), /does not fit/);
  assert.throws(() => set('1000', null), /does not fit/);
  assert.throws(() => set('2000', 'cash'), /does not fit|always operating/);
  assert.throws(() => set('3000', 'operating'), /does not fit/);
  assert.throws(() => set('4000', 'operating'), /does not fit/);
  for (const c of ['1100', '2000', '2400', '1350']) assert.throws(() => set(c, c === '1100' || c === '1350' ? 'investing' : 'financing'), /always operating/);
  assert.throws(() => db.prepare("INSERT INTO accounts(id, code, name, type, normal_balance, created_at, cash_flow) VALUES ('x','9999','Odd','revenue','credit','now','cash')").run(), /does not fit/);
  // a plain insert gets its default class from the database itself
  db.prepare("INSERT INTO accounts(id, code, name, type, normal_balance, created_at) VALUES ('y','9998','Plain','asset','debit','now')").run();
  assert.equal((db.prepare("SELECT cash_flow FROM accounts WHERE id = 'y'").get() as any).cash_flow, 'operating');
  // the settings cannot be pointed at an account that is not operating
  svc.setCashFlow(acct('1200'), { cashFlow: 'investing' });
  assert.throws(() => db.prepare('UPDATE company_settings SET prepayments_account_id = ? WHERE id = 1').run(acct('1200')), /operating/);
  assert.equal(code(() => svc.updateSettings({ ...svc.getSettings(), prepaymentsAccountId: acct('1200') })), 'validation_failed');
  // a replace cannot slip a bad class in either
  assert.throws(() => db.prepare("INSERT OR REPLACE INTO accounts(id, code, name, type, normal_balance, archived, created_at, cash_flow) SELECT id, code, name, type, normal_balance, archived, created_at, 'financing' FROM accounts WHERE code = '1000'").run());
  healthy(svc);
});

test('the health check notices a missing safeguard and a class that no longer fits', () => {
  const w = company();
  const { svc, db } = w;
  healthy(svc);
  db.exec('DROP TRIGGER accounts_cash_flow_valid_update');
  db.prepare("UPDATE accounts SET cash_flow = 'financing' WHERE code = '1000'").run();
  const r = svc.checkBooks();
  assert.equal(r.ok, false);
  assert.equal(r.checks.find((c) => c.id === 'cash_flow_classes')!.ok, false);
  assert.equal(r.checks.find((c) => c.id === 'safeguards')!.ok, false);
});

test('an existing company upgrades to migration 9 with its accounts classified', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-up9-'));
  t.after(() => removeDir(dir));
  const path = join(dir, 'v8.books');
  const old = new Database(path);
  for (let i = 0; i < 8; i++) old.exec(MIGRATIONS[i]);
  old.exec('PRAGMA user_version = 8');
  old.close();
  const first = openDb(path);
  const svc = createService(first);
  const cls = (c: string) => (svc.listAccounts().find((a) => a.code === c) as any).cashFlow;
  assert.equal(cls('1000'), 'cash');
  assert.equal(cls('1500'), 'investing');
  assert.equal(cls('2500'), 'financing');
  assert.equal(cls('3000'), 'financing');
  assert.equal(cls('4000'), null);
  assert.equal(cls('1100'), 'operating');
  healthy(svc);
  first.close();
});

// ================================================================= the web API

test('HTTP: the new reports and the class change are served, and a viewer cannot change a class', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-httpm6-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Http Reports Co' });
  const server = createServer(createApp(ws, { withoutSecret: true, devLog: true }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); });
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`https://127.0.0.1:${port}${path}`, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json() as any };
  };
  const accounts = (await call('GET', '/api/accounts')).json as any[];
  const bank = accounts.find((a) => a.code === '1000');
  assert.equal(bank.cashFlow, 'cash');
  assert.equal(bank.isControl, false);
  assert.equal(accounts.find((a) => a.code === '1100').isControl, true);
  for (const path of ['cash-flow', 'equity-statement', 'sales-tax']) {
    const r = await call('GET', `/api/reports/${path}?from=2026-01-01&to=2026-12-31`);
    assert.equal(r.status, 200, path);
    assert.equal(r.json.agrees, true, path);
  }
  const cash = await call('GET', '/api/reports/income-statement?from=2026-01-01&to=2026-12-31&basis=cash');
  assert.equal(cash.json.basis, 'cash');
  assert.equal((await call('GET', '/api/reports/income-statement?basis=weird')).status, 422);
  assert.equal((await call('PUT', `/api/accounts/${bank.id}/cash-flow`, { cashFlow: 'financing' })).status, 422);
  assert.equal((await call('PUT', `/api/accounts/${bank.id}/cash-flow`, { cashFlow: 'investing' })).json.cashFlow, 'investing');
});

test('cash-basis balance sheet: unpaid receivables, payables and tax on unpaid invoices drop out, equity takes the difference and still balances', () => {
  const w = company();
  const { svc } = w;
  const inv = w.invoice('2026-05-01', '100', { taxed: true }); // 110, of which tax 10
  w.pay('2026-05-20', '55', [{ invoiceId: inv.id, amount: '55' }]);
  const b = w.bill('2026-05-02', '40');
  w.payBill('2026-05-15', '10', [{ billId: b.id, amount: '10' }]);
  w.manual('2026-05-20', '6200', '1000', '5');
  const sheet = (basis?: string) => svc.balanceSheet({ asOf: '2026-05-31', ...(basis ? { basis } : {}) }) as any;
  const accrual = sheet();
  assert.equal(accrual.basis, 'accrual');
  assert.equal(amountOf(accrual.assets, '1100'), '55', 'accrual: 55 still owed by the customer');
  assert.equal(amountOf(accrual.liabilities, '2000'), '30');
  assert.equal(amountOf(accrual.liabilities, '2100'), '10');
  const cash = sheet('cash');
  assert.equal(cash.basis, 'cash');
  assert.equal(amountOf(cash.assets, '1100'), '0', 'receivables are not on the cash basis');
  assert.equal(amountOf(cash.liabilities, '2000'), '0', 'payables are not either');
  assert.equal(amountOf(cash.liabilities, '2100'), '5', 'only the tax collected so far (5 of 10) is owed');
  assert.equal(cash.balanced, true);
  assert.equal(cash.timingDifference, '-20');
  // the same -20 as the income statement's timing difference over the same span
  const is = svc.incomeStatement({ from: '2026-01-01', to: '2026-05-31', basis: 'cash' }) as any;
  assert.equal(cash.timingDifference, is.timingDifference);
  // everything settled: both bases agree
  w.pay('2026-06-10', '55', [{ invoiceId: inv.id, amount: '55' }]);
  w.payBill('2026-06-12', '30', [{ billId: b.id, amount: '30' }]);
  const later = svc.balanceSheet({ asOf: '2026-06-30', basis: 'cash' }) as any;
  assert.equal(later.timingDifference, '0');
  assert.equal(later.totalAssets, (svc.balanceSheet({ asOf: '2026-06-30' }) as any).totalAssets);
  healthy(svc);
});

test('cash-basis equity statement: cash earnings, opening and closing equity on the cash basis, and it agrees with the cash balance sheet', () => {
  const w = company();
  const { svc } = w;
  const inv = w.invoice('2026-05-01', '100', { taxed: true });
  w.pay('2026-05-20', '55', [{ invoiceId: inv.id, amount: '55' }]);
  const b = w.bill('2026-05-02', '40');
  w.payBill('2026-05-15', '10', [{ billId: b.id, amount: '10' }]);
  w.manual('2026-06-05', '1000', '3000', '200'); // an owner contribution in June
  const eq = (from: string, to: string) => svc.equityStatement({ from, to, basis: 'cash' }) as any;
  const may = eq('2026-05-01', '2026-05-31');
  assert.equal(may.basis, 'cash');
  assert.equal(may.netIncome, '40'); // 50 revenue (55 of 110 paid, tax excluded) less 10 paid on the bill
  assert.equal(may.openingEquity, '0');
  assert.equal(may.closingEquity, (svc.balanceSheet({ asOf: '2026-05-31', basis: 'cash' }) as any).totalEquity);
  assert.equal(may.agrees, true);
  const june = eq('2026-06-01', '2026-06-30');
  assert.equal(june.openingEquity, may.closingEquity, 'one period closes where the next opens');
  assert.equal(june.otherChanges, '200');
  assert.equal(june.agrees, true);
  assert.equal(june.closingEquity, (svc.balanceSheet({ asOf: '2026-06-30', basis: 'cash' }) as any).totalEquity);
  assert.equal((svc.equityStatement({ from: '2026-05-01', to: '2026-05-31' }) as any).basis, 'accrual');
});
