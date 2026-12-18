// The dashboard adds no accounting of its own, so its tests pin one thing above all: every figure equals what the reports say.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService, type Service } from '../src/service.ts';
import { lastMonths } from '../src/dashboard.ts';
import { parseAmount } from '../../shared/src/index.ts';
import { secureOwner } from './support.ts';

const PW = 'a long enough passphrase';
const healthy = (svc: Service) => { const r = svc.checkBooks(); assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => !c.ok))); };

function company(today = '2026-06-30') {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => today });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const expense = svc.listAccounts().find((a) => a.type === 'expense')!;
  const post = (date: string, lines: [string, string, string][]) => {
    const d = svc.createDraft({ date, memo: 'dash', lines: lines.map(([accountId, debit, credit]) => ({ accountId, debit, credit })) });
    return svc.postEntry(d.id);
  };
  return { db, svc, acct, expense, post };
}

test('months: the last twelve calendar months, oldest first, across a year boundary', () => {
  const m = lastMonths('2026-02-15', 12);
  assert.equal(m.length, 12);
  assert.deepEqual([m[0].month, m[10].month, m[11].month], ['2025-03', '2026-01', '2026-02']);
  assert.deepEqual([m[0].from, m[0].to, m[11].from, m[11].to], ['2025-03-01', '2025-03-31', '2026-02-01', '2026-02-28']);
  assert.equal(lastMonths('2028-02-29', 1)[0].to, '2028-02-29', 'a leap year');
  assert.equal(lastMonths('2026-01-01', 2)[0].month, '2025-12');
});

test('an empty company shows zeros and an empty twelve months', () => {
  const { svc } = company();
  const d = svc.dashboard();
  assert.equal(d.asOf, '2026-06-30');
  assert.equal(d.cash, '0');
  assert.deepEqual([d.receivables.owed, d.receivables.overdue, d.payables.owed, d.payables.overdue], ['0', '0', '0', '0']);
  assert.deepEqual([d.yearToDate.revenue, d.yearToDate.expenses, d.yearToDate.netIncome], ['0', '0', '0']);
  assert.equal(d.months.length, 12);
  assert.ok(d.months.every((m) => m.revenue === '0' && m.expenses === '0'));
  assert.deepEqual(d.attention, { draftDocuments: 0, recurringDue: 0, bankUndecided: 0, bankReversed: 0 });
});

test('every figure on the dashboard equals what the reports say', () => {
  const { svc, acct, expense, post } = company();
  const equity = svc.listAccounts().find((a) => a.type === 'equity')!;
  post('2026-01-02', [[acct('1000'), '5000', '0'], [equity.id, '0', '5000']]);
  post('2026-03-10', [[acct('1000'), '1200', '0'], [acct('4000'), '0', '1200']]);
  post('2026-05-20', [[acct('1000'), '800.50', '0'], [acct('4000'), '0', '800.50']]);
  post('2026-06-05', [[expense.id, '300.25', '0'], [acct('1000'), '0', '300.25']]);
  post('2025-09-15', [[acct('1000'), '77', '0'], [acct('4000'), '0', '77']]); // last fiscal year: in the months, not in year to date

  const cust = svc.createCustomer({ name: 'Slow Payer' });
  const line = { description: 'Work', quantity: '1', unitPrice: '250', revenueAccountId: acct('4000'), taxRateId: null };
  const inv = svc.createInvoiceDraft({ customerId: cust.id, issueDate: '2026-04-01', lines: [line] });
  svc.postInvoice(inv.id);
  svc.createInvoiceDraft({ customerId: cust.id, issueDate: '2026-06-01', lines: [line] }); // stays a draft

  const d = svc.dashboard();
  const bs = svc.balanceSheet({});
  const cashLedger = bs.assets.filter((a) => a.code === '1000').reduce((s, a) => s + parseAmount(a.amount), 0n);
  assert.equal(parseAmount(d.cash), cashLedger, 'cash equals the ledger balance of the cash account');
  assert.equal(parseAmount(d.cash), 5000_000000n + 1200_000000n + 800_500000n + 77_000000n - 300_250000n, 'and the arithmetic by hand');

  const is = svc.incomeStatement({}) as any;
  assert.deepEqual([d.yearToDate.revenue, d.yearToDate.expenses, d.yearToDate.netIncome], [is.totalRevenue, is.totalExpenses, is.netIncome]);
  assert.equal(d.fiscalYear.from, '2026-01-01');

  // the twelve months add up to the income statement over the same dates, month by month and in total
  const whole = svc.incomeStatement({ from: d.months[0].month + '-01', to: '2026-06-30' }) as any;
  assert.equal(d.months.reduce((s, m) => s + parseAmount(m.revenue), 0n), parseAmount(whole.totalRevenue));
  assert.equal(d.months.reduce((s, m) => s + parseAmount(m.expenses), 0n), parseAmount(whole.totalExpenses));
  for (const m of d.months) assert.equal(parseAmount(m.netIncome), parseAmount(m.revenue) - parseAmount(m.expenses), m.month);
  assert.equal(d.months.find((m) => m.month === '2026-03')!.revenue, '1200');
  assert.equal(d.months.find((m) => m.month === '2025-09')!.revenue, '77');
  assert.equal(d.months[11].month, '2026-06');
  assert.equal(d.months.find((m) => m.month === '2026-06')!.expenses, '300.25');

  const ar = svc.arAging();
  assert.equal(d.receivables.owed, ar.totals.owed);
  assert.equal(d.receivables.owed, '250');
  assert.equal(d.receivables.overdue, '250', 'due 30 April, so overdue by 30 June');
  assert.equal(d.receivables.overdueCount, 1);
  assert.deepEqual(d.receivables.aging, { current: ar.totals.current, days1to30: ar.totals.days1to30, days31to60: ar.totals.days31to60, days61to90: ar.totals.days61to90, over90: ar.totals.over90 });
  assert.equal(d.attention.draftDocuments, 1);
  healthy(svc);
});

test('payables and recurring templates are counted too', () => {
  const { svc, acct, expense } = company();
  const vendor = svc.createVendor({ name: 'Landlord' });
  const bill = svc.createBillDraft({ vendorId: vendor.id, billDate: '2026-04-01', lines: [{ description: 'Rent', quantity: '1', unitPrice: '900', accountId: expense.id }] });
  svc.postBill(bill.id);
  svc.createRecurring({ kind: 'journal_entry', name: 'Monthly accrual', frequency: 'monthly', startDate: '2026-05-01', mode: 'draft',
    payload: { memo: 'r', lines: [{ accountId: acct('1000'), debit: '10', credit: '0', memo: '' }, { accountId: acct('4000'), debit: '0', credit: '10', memo: '' }] } });
  const d = svc.dashboard();
  const ap = svc.apAging();
  assert.equal(d.payables.owed, ap.totals.owed);
  assert.equal(d.payables.owed, '900');
  assert.equal(d.payables.overdueCount, 1);
  assert.ok(d.attention.recurringDue >= 1, 'May and June are due');
});

test('anyone who may read may see the dashboard; nobody else', () => {
  const { svc } = company();
  secureOwner(svc);
  const vic = svc.createUser({ username: 'vic', role: 'viewer', password: PW });
  assert.equal(svc.as(vic.id, () => svc.dashboard()).asOf, '2026-06-30');
  svc.updateUser(vic.id, { active: false });
  assert.throws(() => svc.as(vic.id, () => svc.dashboard()), (e: any) => e.status === 403);
});
