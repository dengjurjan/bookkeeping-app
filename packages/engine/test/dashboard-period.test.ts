// The dashboard's period choice shows everything as of the period's last day. These tests pin that to the reports and, for receivables
// and payables, to what the books actually said on that day: a history is lived forward day by day, a snapshot is taken as each day
// ends, and the as-of figures worked out afterwards must equal every snapshot exactly (for a customer and for a vendor).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { parseAmount } from '../../shared/src/index.ts';

const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? String(e); } };

function company(startToday: string, fiscalStartMonth = 1) {
  const db = openDb(':memory:');
  let now = startToday;
  const svc = createService(db, { today: () => now });
  if (fiscalStartMonth !== 1) svc.updateSettings({ ...svc.getSettings(), fiscalYearStartMonth: fiscalStartMonth });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const post = (date: string, lines: [string, string, string][]) =>
    svc.postEntry(svc.createDraft({ date, memo: 'dash', lines: lines.map(([accountId, debit, credit]) => ({ accountId, debit, credit })) }).id);
  return { db, svc, acct, post, setToday: (d: string) => { now = d; } };
}

test('the periods follow the fiscal year: this and last month, quarter and year', () => {
  const cases: [string, number, Record<string, [string, string]>][] = [
    ['2026-06-30', 1, { last_month: ['2026-05-01', '2026-05-31'], last_quarter: ['2026-01-01', '2026-03-31'],  this_year: ['2026-01-01', '2026-06-30'], last_year: ['2025-01-01', '2025-12-31'], this_quarter: ['2026-04-01', '2026-06-30'], this_month: ['2026-06-01', '2026-06-30'] }],
    ['2026-03-31', 1, { last_month: ['2026-02-01', '2026-02-28'], last_quarter: ['2025-10-01', '2025-12-31'],  this_year: ['2026-01-01', '2026-03-31'], last_year: ['2025-01-01', '2025-12-31'], this_quarter: ['2026-01-01', '2026-03-31'], this_month: ['2026-03-01', '2026-03-31'] }],
    ['2026-06-30', 4, { last_month: ['2026-05-01', '2026-05-31'], last_quarter: ['2026-01-01', '2026-03-31'],  this_year: ['2026-04-01', '2026-06-30'], last_year: ['2025-04-01', '2026-03-31'], this_quarter: ['2026-04-01', '2026-06-30'], this_month: ['2026-06-01', '2026-06-30'] }],
    // a fiscal year that began last calendar year: February 2026 is in the fiscal year that began in April 2025, and its fourth quarter began in January
    ['2026-02-10', 4, { last_month: ['2026-01-01', '2026-01-31'], last_quarter: ['2025-10-01', '2025-12-31'],  this_year: ['2025-04-01', '2026-02-10'], last_year: ['2024-04-01', '2025-03-31'], this_quarter: ['2026-01-01', '2026-02-10'], this_month: ['2026-02-01', '2026-02-10'] }],
    ['2026-11-20', 10, { last_month: ['2026-10-01', '2026-10-31'], last_quarter: ['2026-07-01', '2026-09-30'],  this_year: ['2026-10-01', '2026-11-20'], last_year: ['2025-10-01', '2026-09-30'], this_quarter: ['2026-10-01', '2026-11-20'], this_month: ['2026-11-01', '2026-11-20'] }],
  ];
  for (const [today, start, want] of cases) {
    const { svc } = company(today, start);
    for (const [key, [from, to]] of Object.entries(want)) {
      const d = svc.dashboard({ period: key });
      assert.deepEqual([d.period.key, d.period.from, d.period.to, d.asOf], [key, from, to, to], `${today} fiscal start ${start} ${key}`);
    }
  }
});

test('the default period is this year, exactly what the dashboard always showed; anything else is refused', () => {
  const { svc } = company('2026-06-30');
  assert.deepEqual(svc.dashboard(), svc.dashboard({ period: 'this_year' }));
  assert.equal(svc.dashboard().asOf, '2026-06-30');
  assert.equal(code(() => svc.dashboard({ period: 'next_year' })), 'validation_failed');
  assert.equal(code(() => svc.dashboard({ period: '' })), 'validation_failed');
  assert.equal(code(() => svc.dashboard({ period: ['this_year'] })), 'validation_failed');
});

test('every figure for every period equals the reports for that period, and the balances are those of its last day', () => {
  const { svc, acct, post } = company('2026-06-30');
  const equity = svc.listAccounts().find((a) => a.type === 'equity')!;
  const expense = svc.listAccounts().find((a) => a.type === 'expense')!;
  post('2025-01-02', [[acct('1000'), '9000', '0'], [equity.id, '0', '9000']]);
  post('2025-06-10', [[acct('1000'), '700', '0'], [acct('4000'), '0', '700']]);
  post('2025-11-12', [[expense.id, '125.50', '0'], [acct('1000'), '0', '125.50']]);
  post('2026-02-02', [[acct('1000'), '1500', '0'], [acct('4000'), '0', '1500']]);
  post('2026-05-15', [[acct('1000'), '300', '0'], [acct('4000'), '0', '300']]);
  post('2026-06-05', [[expense.id, '60.25', '0'], [acct('1000'), '0', '60.25']]);
  const cashAt = (to: string) => svc.trialBalance({ asOf: to }).accounts.find((a) => a.code === '1000')!.balance;

  for (const key of ['this_year', 'last_year', 'this_quarter', 'this_month', 'last_quarter', 'last_month'] as const) {
    const d = svc.dashboard({ period: key });
    const is = svc.incomeStatement({ from: d.period.from, to: d.period.to }) as any;
    assert.deepEqual([d.yearToDate.revenue, d.yearToDate.expenses, d.yearToDate.netIncome], [is.totalRevenue, is.totalExpenses, is.netIncome], key);
    assert.equal(d.cash, cashAt(d.period.to), `${key}: cash on the last day`);
    assert.equal(d.months.length, 12);
    assert.equal(d.months[11].month, d.period.to.slice(0, 7), `${key}: the chart ends with the month of the period end`);
  }
  const last = svc.dashboard({ period: 'last_year' });
  assert.deepEqual([last.yearToDate.revenue, last.yearToDate.expenses, last.cash], ['700', '125.5', String(9000 + 700 - 125.5)]);
  assert.deepEqual([last.months[0].month, last.months[11].month], ['2025-01', '2025-12']);
  assert.equal(svc.dashboard({ period: 'this_quarter' }).yearToDate.revenue, '300');
  assert.equal(svc.dashboard({ period: 'this_month' }).yearToDate.expenses, '60.25');
  assert.equal(svc.dashboard({ period: 'this_year' }).yearToDate.revenue, '1800');
});

test('receivables as of a past day equal the books of that day, through payments, credits, write-offs, refunds and voids', () => {
  const { svc, acct, setToday } = company('2026-01-10');
  const cust = svc.createCustomer({ name: 'Acme Ltd', termsDays: 30 });
  const other = svc.createCustomer({ name: 'Bolt Co', termsDays: 15 });
  const line = (amount: string) => ({ description: 'Work', quantity: '1', unitPrice: amount, revenueAccountId: acct('4000'), taxRateId: null });
  const invoice = (customerId: string, amount: string, date: string) => svc.postInvoice(svc.createInvoiceDraft({ customerId, issueDate: date, lines: [line(amount)] }).id);
  const snaps = new Map<string, any>();
  const step = (date: string, fn: () => void) => { setToday(date); fn(); snaps.set(date, svc.arAging()); };

  let a: any, b: any, e: any, c: any, dep: any, wo: any, p2: any, depApp: any;
  step('2026-01-10', () => { a = invoice(cust.id, '1000', '2026-01-10'); });
  step('2026-01-20', () => { b = invoice(cust.id, '500', '2026-01-20'); invoice(other.id, '80', '2026-01-20'); });
  step('2026-02-15', () => { svc.recordPayment({ customerId: cust.id, date: '2026-02-15', method: 'check', accountId: acct('1000'), amount: '400', allocations: [{ invoiceId: a.id, amount: '400' }] }); });
  step('2026-03-01', () => { dep = svc.recordPayment({ customerId: cust.id, date: '2026-03-01', method: 'check', accountId: acct('1000'), amount: '300', allocations: [] }); });
  step('2026-03-10', () => { c = svc.postCreditMemo(svc.createCreditMemoDraft({ customerId: cust.id, date: '2026-03-10', lines: [line('100')] }).id); });
  step('2026-03-20', () => { svc.applyCredit('credit_memo', c.id, { invoiceId: a.id, amount: '100', date: '2026-03-20' }); });
  step('2026-04-01', () => { e = invoice(cust.id, '200', '2026-04-01'); });
  step('2026-04-05', () => { svc.voidDocument('invoice', e.id, { reason: 'entered twice' }); });
  step('2026-04-10', () => { const r = svc.applyCredit('deposit', dep.id, { invoiceId: b.id, amount: '300', date: '2026-04-10' }) as any; depApp = r.applications.find((x: any) => x.kind === 'deposit'); });
  step('2026-04-20', () => { svc.unapply(depApp.id, { reason: 'applied to the wrong invoice' }); });
  step('2026-05-01', () => { wo = (svc.writeOffInvoice(b.id, { amount: '50', date: '2026-05-01', reason: 'customer closed down' }) as any).writeOffs[0].id; });
  step('2026-05-10', () => { svc.createRefund({ customerId: cust.id, date: '2026-05-10', sourceKind: 'payment', sourceId: dep.id, amount: '300', accountId: acct('1000'), method: 'check' }); });
  step('2026-05-20', () => { svc.voidDocument('write_off', wo, { reason: 'customer paid after all' }); });
  step('2026-06-01', () => { p2 = svc.recordPayment({ customerId: cust.id, date: '2026-06-01', method: 'check', accountId: acct('1000'), amount: '500', allocations: [{ invoiceId: b.id, amount: '500' }] }); });
  step('2026-06-10', () => { svc.voidDocument('payment', p2.id, { reason: 'bounced' }); });
  setToday('2026-06-30');

  // the live figures of every day equal the same day worked out afterwards, and each ties to the ledger of that day
  for (const [date, snap] of snaps) {
    const later = svc.arAging(date);
    assert.deepEqual(later, snap, `receivables as of ${date}`);
    assert.equal(later.reconciliation.receivablesAgrees, true, `AR ties to the ledger on ${date}`);
    assert.equal(later.reconciliation.depositsAgree, true, `deposits tie to the ledger on ${date}`);
  }
  // and between those days, and before everything, each day still ties to the ledger
  for (const date of ['2025-12-31', '2026-01-09', '2026-02-09', '2026-02-10', '2026-03-31', '2026-04-04', '2026-04-05', '2026-05-31', '2026-06-29']) {
    const r = svc.arAging(date).reconciliation;
    assert.equal(r.receivablesAgrees && r.depositsAgree, true, `ties on ${date}`);
  }
  // by hand
  assert.equal(svc.arAging('2025-12-31').totals.owed, '0');
  assert.deepEqual(svc.arAging('2026-01-10').customers.map((x) => [x.customerName, x.owed]), [['Acme Ltd', '1000']]);
  const feb = svc.arAging('2026-02-20'); // A: 600 left, due 9 Feb so 11 days late; B due 19 Feb, so 1 day late; Bolt due 4 Feb
  assert.deepEqual([feb.totals.owed, feb.totals.days1to30, feb.totals.current, feb.overdueCount], ['1180', '1180', '0', 3]);
  assert.equal(svc.arAging('2026-04-03').totals.owed, '1280', 'the invoice that is voided on 5 April is still there on 3 April');
  assert.equal(svc.arAging('2026-04-03').customers.find((x) => x.customerName === 'Acme Ltd')!.creditMemoCredit, '0');
  assert.equal(svc.arAging('2026-04-05').totals.owed, '1080', 'and gone from the day of its void');
  assert.equal(svc.arAging('2026-03-15').customers.find((x) => x.customerName === 'Acme Ltd')!.creditMemoCredit, '100');
  assert.equal(svc.arAging('2026-03-15').customers.find((x) => x.customerName === 'Acme Ltd')!.unappliedPayments, '300');
  assert.equal(svc.arAging('2026-04-15').totals.unappliedPayments, '0', 'the deposit is applied on 15 April');
  assert.equal(svc.arAging('2026-04-25').totals.unappliedPayments, '300', 'and free again after the unapply');
  // a past date after today means today
  assert.deepEqual(svc.arAging('2027-01-01'), svc.arAging());
  assert.deepEqual(svc.arAging(), svc.arAging('2026-06-30'));
});

test('payables as of a past day equal the books of that day, through payments, credits, prepayments, refunds and voids', () => {
  const { svc, acct, setToday } = company('2026-01-10');
  const vendor = svc.createVendor({ name: 'Parts Co', termsDays: 30 });
  const other = svc.createVendor({ name: 'Cloud Inc', termsDays: 15 });
  const line = (amount: string) => ({ description: 'Goods', quantity: '1', unitPrice: amount, accountId: acct('6100') });
  let ref = 0;
  const bill = (vendorId: string, amount: string, date: string) => svc.postBill(svc.createBillDraft({ vendorId, billDate: date, vendorRef: `V-${++ref}`, lines: [line(amount)] }).id);
  const snaps = new Map<string, any>();
  const step = (date: string, fn: () => void) => { setToday(date); fn(); snaps.set(date, svc.apAging()); };

  let a: any, b: any, e: any, c: any, dep: any, p2: any, depApp: any;
  step('2026-01-10', () => { a = bill(vendor.id, '1000', '2026-01-10'); });
  step('2026-01-20', () => { b = bill(vendor.id, '500', '2026-01-20'); bill(other.id, '80', '2026-01-20'); });
  step('2026-02-15', () => { svc.recordBillPayment({ vendorId: vendor.id, date: '2026-02-15', method: 'check', accountId: acct('1000'), amount: '400', allocations: [{ billId: a.id, amount: '400' }] }); });
  step('2026-03-01', () => { dep = svc.recordBillPayment({ vendorId: vendor.id, date: '2026-03-01', method: 'check', accountId: acct('1000'), amount: '300', allocations: [] }); });
  step('2026-03-10', () => { c = svc.postVendorCredit(svc.createVendorCreditDraft({ vendorId: vendor.id, date: '2026-03-10', vendorRef: `CN-${++ref}`, lines: [line('100')] }).id); });
  step('2026-03-20', () => { svc.applyPurchaseCredit('vendor_credit', c.id, { billId: a.id, amount: '100', date: '2026-03-20' }); });
  step('2026-04-01', () => { e = bill(vendor.id, '200', '2026-04-01'); });
  step('2026-04-05', () => { svc.voidPurchase('bill', e.id, { reason: 'entered twice' }); });
  step('2026-04-10', () => { const r = svc.applyPurchaseCredit('prepayment', dep.id, { billId: b.id, amount: '300', date: '2026-04-10' }) as any; depApp = r.applications.find((x: any) => x.kind === 'prepayment'); });
  step('2026-04-20', () => { svc.unapplyPurchase(depApp.id, { reason: 'applied to the wrong bill' }); });
  step('2026-05-10', () => { svc.createVendorRefund({ vendorId: vendor.id, date: '2026-05-10', sourceKind: 'prepayment', sourceId: dep.id, amount: '300', accountId: acct('1000'), method: 'check' }); });
  step('2026-06-01', () => { p2 = svc.recordBillPayment({ vendorId: vendor.id, date: '2026-06-01', method: 'check', accountId: acct('1000'), amount: '500', allocations: [{ billId: b.id, amount: '500' }] }); });
  step('2026-06-10', () => { svc.voidPurchase('bill_payment', p2.id, { reason: 'bounced' }); });
  setToday('2026-06-30');

  for (const [date, snap] of snaps) {
    const later = svc.apAging(date);
    assert.deepEqual(later, snap, `payables as of ${date}`);
    assert.equal(later.reconciliation.payablesAgrees, true, `AP ties to the ledger on ${date}`);
    assert.equal(later.reconciliation.prepaymentsAgree, true, `prepayments tie to the ledger on ${date}`);
  }
  for (const date of ['2025-12-31', '2026-01-09', '2026-02-09', '2026-03-31', '2026-04-04', '2026-04-05', '2026-05-31', '2026-06-29']) {
    const r = svc.apAging(date).reconciliation;
    assert.equal(r.payablesAgrees && r.prepaymentsAgree, true, `ties on ${date}`);
  }
  assert.equal(svc.apAging('2025-12-31').totals.owed, '0');
  assert.equal(svc.apAging('2026-04-03').totals.owed, '1280');
  assert.equal(svc.apAging('2026-04-05').totals.owed, '1080');
  assert.equal(svc.apAging('2026-04-15').totals.prepayments, '0');
  assert.equal(svc.apAging('2026-04-25').totals.prepayments, '300');
  assert.deepEqual(svc.apAging('2027-01-01'), svc.apAging());
});

test('the dashboard for a past period shows receivables and payables as of its last day, and the same numbers as the aging reports', () => {
  const { svc, acct, setToday } = company('2025-10-01');
  const cust = svc.createCustomer({ name: 'Acme Ltd', termsDays: 30 });
  const vendor = svc.createVendor({ name: 'Parts Co', termsDays: 30 });
  const inv = svc.postInvoice(svc.createInvoiceDraft({ customerId: cust.id, issueDate: '2025-10-01', lines: [{ description: 'Work', quantity: '1', unitPrice: '900', revenueAccountId: acct('4000'), taxRateId: null }] }).id);
  const bill = svc.postBill(svc.createBillDraft({ vendorId: vendor.id, billDate: '2025-11-01', vendorRef: 'V-1', lines: [{ description: 'Goods', quantity: '1', unitPrice: '350', accountId: acct('6100') }] }).id);
  setToday('2026-02-01');
  svc.recordPayment({ customerId: cust.id, date: '2026-02-01', method: 'check', accountId: acct('1000'), amount: '900', allocations: [{ invoiceId: inv.id, amount: '900' }] });
  svc.recordBillPayment({ vendorId: vendor.id, date: '2026-02-01', method: 'check', accountId: acct('1000'), amount: '350', allocations: [{ billId: bill.id, amount: '350' }] });
  setToday('2026-06-30');

  const last = svc.dashboard({ period: 'last_year' }); // to 31 December 2025
  assert.deepEqual([last.receivables.owed, last.payables.owed], ['900', '350'], 'both were still open at the end of last year');
  assert.deepEqual([last.receivables.overdue, last.payables.overdue], ['900', '350'], 'invoice due 31 Oct, bill due 1 Dec');
  assert.deepEqual([last.receivables.overdueCount, last.payables.overdueCount], [1, 1]);
  assert.equal(last.receivables.owed, svc.arAging('2025-12-31').totals.owed);
  assert.equal(last.payables.owed, svc.apAging('2025-12-31').totals.owed);
  assert.deepEqual(last.receivables.aging, {
    current: '0', days1to30: '0', days31to60: '0', days61to90: '900', over90: '0' }, 'aged (61 days late on 31 December; a bill due 1 December is 30 days late) to 31 December, not to today');
  const now = svc.dashboard();
  assert.deepEqual([now.receivables.owed, now.payables.owed, now.receivables.overdueCount], ['0', '0', 0], 'paid since');
  assert.equal(parseAmount(svc.dashboard({ period: 'this_month' }).receivables.owed), 0n);
});
