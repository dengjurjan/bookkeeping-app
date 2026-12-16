// Opening balances (KP-2, KP-9): customers' and vendors' open balances come in as real invoices and bills that credit or debit an
// "Opening balance equity" account instead of revenue or expense, so they never show up as sales or costs. Everything is made with the
// ordinary engine operations (a clearing account plus one balancing entry per row), so every existing safeguard applies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';

const msg = (r: any) => JSON.stringify(r.errors);
function company() {
  const svc = createService(openDb(':memory:'), { today: () => '2026-03-31' });
  assert.equal((svc.runImport('customers', 'name\r\nCust\r\n') as any).committed, true);
  assert.equal((svc.runImport('vendors', 'name\r\nVend\r\n') as any).committed, true);
  return svc;
}
const bal = (svc: any, code: string, asOf = '2026-03-31') => {
  const b = svc.balanceSheet({ asOf });
  const all = [...b.assets, ...b.liabilities, ...b.equity];
  return all.find((l: any) => l.code === code)?.amount ?? '0';
};

test('open invoices without a revenue account come in against Opening balance equity, not as sales', () => {
  const svc = company();
  const r = svc.runImport('open_invoices', 'customer,issue_date,due_date,reference,amount\r\nCust,2025-11-30,2025-12-30,A-1,1250.50\r\nCust,2025-12-05,,A-2,99\r\n') as any;
  assert.equal(r.committed, true, msg(r));
  assert.equal(r.created, 2);
  assert.equal(bal(svc, '1100'), '1349.5', 'what customers owe');
  assert.equal(bal(svc, '3900'), '1349.5', 'the other side is equity');
  const is = svc.incomeStatement({ from: '2025-01-01', to: '2025-12-31' }) as any;
  assert.deepEqual([is.totalRevenue, is.netIncome], ['0', '0'], 'no sales were made by this');
  assert.equal(svc.balanceSheet({ asOf: '2026-03-31' }).balanced, true);
  assert.equal((svc.arAging() as any).totals.owed, '1349.5');
  const h = svc.checkBooks();
  assert.equal(h.ok, true, JSON.stringify(h.checks.filter((c) => !c.ok)));
  // a second import reuses the same accounts
  svc.runImport('open_invoices', 'customer,issue_date,amount\r\nCust,2025-12-20,1\r\n');
  assert.equal(svc.listAccounts().filter((a) => a.code === '3900').length, 1);
  assert.equal(bal(svc, '3900'), '1350.5');
});

test('open bills without an account come in against Opening balance equity, not as costs', () => {
  const svc = company();
  const r = svc.runImport('open_bills', 'vendor,bill_date,vendor_ref,amount\r\nVend,2025-11-20,PM-77,310.00\r\n') as any;
  assert.equal(r.committed, true, msg(r));
  assert.equal(bal(svc, '2000'), '310', 'what is owed to vendors');
  assert.equal(bal(svc, '3900'), '-310', 'equity is lower by the debts brought in');
  const is = svc.incomeStatement({ from: '2025-01-01', to: '2025-12-31' }) as any;
  assert.deepEqual([is.totalExpenses, is.netIncome], ['0', '0']);
  assert.equal(svc.balanceSheet({ asOf: '2026-03-31' }).balanced, true);
  const h = svc.checkBooks();
  assert.equal(h.ok, true, JSON.stringify(h.checks.filter((c) => !c.ok)));
});

test('naming the revenue or expense account still works as before', () => {
  const svc = company();
  svc.runImport('accounts', 'code,name,type\r\n7100,Prior Sales,revenue\r\n');
  const r = svc.runImport('open_invoices', 'customer,issue_date,amount,revenue_account\r\nCust,2025-11-30,10,7100\r\n') as any;
  assert.equal(r.committed, true, msg(r));
  assert.equal(bal(svc, '3900'), '0');
  assert.equal((svc.incomeStatement({ from: '2025-01-01', to: '2025-12-31' }) as any).totalRevenue, '10');
});

test('a code the opening accounts need that is already used for something else stops the row, in plain words, and changes nothing', () => {
  const svc = company();
  svc.runImport('accounts', 'code,name,type\r\n3900,Something else,revenue\r\n');
  const r = svc.runImport('open_invoices', 'customer,issue_date,amount\r\nCust,2025-11-30,10\r\n') as any;
  assert.equal(r.committed, false);
  assert.match(msg(r), /3900/);
  assert.equal(bal(svc, '1100'), '0');
});

test('every opening row is dated: a closed period refuses it like any other entry, and nothing is left half done', () => {
  const svc = company();
  const r = svc.runImport('open_invoices', 'customer,issue_date,amount\r\nCust,2025-11-30,10\r\nNobody,2025-11-30,5\r\n') as any;
  assert.equal(r.committed, false);
  assert.equal(bal(svc, '1100'), '0');
  assert.equal(svc.listAccounts().some((a) => a.code === '3900'), false, 'not even the accounts were made');
});
