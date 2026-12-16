// The allowance for doubtful accounts (KP-4): a contra-asset estimated from the receivables aging, adjusted by an ordinary posted entry,
// used by write-offs while it exists, kept out of the cash basis, and guarded by the database as well as the engine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { secureOwner } from './support.ts';

const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const RATES = { current: '1', days1to30: '3', days31to60: '10', days61to90: '25', over90: '50' };

function company() {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => '2026-03-31' });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const cust = svc.createCustomer({ name: 'Cust' });
  const invoice = (issue: string, due: string, amount: string) => svc.postInvoice(svc.createInvoiceDraft({ customerId: cust.id, issueDate: issue, dueDate: due,
    lines: [{ description: 'S', quantity: '1', unitPrice: amount, revenueAccountId: acct('4000'), taxRateId: null }] }).id) as any;
  // current 1000, 31-60 days late 2000, over 90 days late 400
  const cur = invoice('2026-03-20', '2026-04-20', '1000');
  const mid = invoice('2026-02-01', '2026-02-15', '2000');
  const old = invoice('2025-11-01', '2025-11-15', '400');
  const allowanceId = svc.createAccount({ code: '1190', name: 'Allowance for doubtful accounts', type: 'asset' }).id as string;
  return { db, svc, acct, cur, mid, old, allowanceId };
}
const line = (svc: any, code: string, asOf = '2026-03-31') => {
  const b = svc.balanceSheet({ asOf });
  return [...b.assets, ...b.liabilities, ...b.equity].find((l: any) => l.code === code)?.amount ?? '0';
};

test('the allowance is set with an account and a percentage per aging bucket, and refused for the wrong kind of account', () => {
  const { svc, acct, allowanceId } = company();
  assert.equal(code(() => svc.allowanceReview()), 'allowance_off');
  assert.equal(code(() => svc.setAllowanceSettings({ accountId: acct('4000'), ratesPercent: RATES })), 'validation_failed', 'revenue account');
  assert.equal(code(() => svc.setAllowanceSettings({ accountId: acct('1100'), ratesPercent: RATES })), 'validation_failed', 'the receivables account itself');
  assert.equal(code(() => svc.setAllowanceSettings({ accountId: allowanceId, ratesPercent: { ...RATES, over90: '101' } })), 'validation_failed');
  assert.equal(code(() => svc.setAllowanceSettings({ accountId: allowanceId, ratesPercent: { ...RATES, current: 'abc' } })), 'validation_failed');
  const s = svc.setAllowanceSettings({ accountId: allowanceId, ratesPercent: RATES });
  assert.equal(s.accountId, allowanceId);
  assert.deepEqual(s.ratesPercent, RATES);
  assert.equal(svc.getSettings().allowanceAccountId, allowanceId);
});

test('the estimate follows the aging, and the adjustment posts as a normal entry that makes the allowance equal it', () => {
  const { svc, db, allowanceId } = company();
  svc.setAllowanceSettings({ accountId: allowanceId, ratesPercent: RATES });
  const r = svc.allowanceReview();
  // 1000 x 1% + 2000 x 10% + 400 x 50% = 10 + 200 + 200
  assert.equal(r.required, '410');
  assert.equal(r.current, '0');
  assert.equal(r.adjustment, '410');
  assert.equal(r.direction, 'increase');
  assert.deepEqual(r.buckets.map((b: any) => [b.bucket, b.balance, b.estimate]), [['current', '1000', '10'], ['days1to30', '0', '0'], ['days31to60', '2000', '200'], ['days61to90', '0', '0'], ['over90', '400', '200']]);
  // nothing is posted by looking
  assert.equal(line(svc, '1190'), '0');
  // a stale figure is refused, and nothing changes
  assert.equal(code(() => svc.postAllowanceAdjustment({ asOf: '2026-03-31', expectedAmount: '400' })), 'allowance_changed');
  assert.equal(line(svc, '1190'), '0');
  const after = svc.postAllowanceAdjustment({ asOf: '2026-03-31', expectedAmount: '410' });
  assert.equal(after.adjustment, '0');
  assert.equal(after.current, '410');
  assert.equal(line(svc, '1190'), '-410', 'a contra asset shows as a negative asset');
  const is = svc.incomeStatement({ from: '2026-01-01', to: '2026-03-31' }) as any;
  assert.equal(is.expenses.find((l: any) => l.code === '6910').amount, '410');
  assert.equal(svc.balanceSheet({ asOf: '2026-03-31' }).balanced, true);
  assert.equal(code(() => svc.postAllowanceAdjustment({ asOf: '2026-03-31', expectedAmount: '0' })), 'allowance_nothing_to_do');
  assert.equal(svc.allowanceReview().past.length, 1);
  const h = svc.checkBooks();
  assert.equal(h.ok, true, JSON.stringify(h.checks.filter((c: any) => !c.ok)));
  // the database refuses to rewrite or remove an adjustment
  assert.throws(() => db.prepare('UPDATE allowance_adjustments SET amount = 1').run(), /cannot be changed/);
  assert.throws(() => db.prepare('DELETE FROM allowance_adjustments').run(), /cannot be deleted/);
});

test('when the estimate falls the allowance is reduced by the reverse entry, and a write-off is taken against the allowance, not expense', () => {
  const { svc, mid, old, allowanceId } = company();
  svc.setAllowanceSettings({ accountId: allowanceId, ratesPercent: RATES });
  svc.postAllowanceAdjustment({ asOf: '2026-03-31', expectedAmount: '410' });
  svc.writeOffInvoice(old.id, { amount: '400', date: '2026-03-31', reason: 'customer closed' });
  assert.equal(line(svc, '1190'), '-10', 'the write-off used 400 of the allowance');
  assert.equal(line(svc, '1100'), '3000');
  const is = svc.incomeStatement({ from: '2026-01-01', to: '2026-03-31' }) as any;
  assert.equal(is.expenses.find((l: any) => l.code === '6910').amount, '410', 'no second expense for the write-off');
  // now 1000 x 1% + 2000 x 10% = 210 is needed; 10 is there
  const r = svc.allowanceReview();
  assert.equal(r.required, '210');
  assert.equal(r.adjustment, '200');
  svc.postAllowanceAdjustment({ asOf: '2026-03-31', expectedAmount: '200' });
  svc.voidDocument('invoice', mid.id, { reason: 'issued in error', date: '2026-03-31' });
  const r2 = svc.allowanceReview();
  assert.equal(r2.required, '10');
  assert.equal(r2.direction, 'decrease');
  assert.equal(r2.adjustment, '-200');
  svc.postAllowanceAdjustment({ asOf: '2026-03-31', expectedAmount: '-200' });
  assert.equal(line(svc, '1190'), '-10');
  assert.equal(svc.balanceSheet({ asOf: '2026-03-31' }).balanced, true);
  assert.equal(svc.checkBooks().ok, true);
});

test('without an allowance account a write-off still goes straight to bad debt expense', () => {
  const { svc, old } = company();
  svc.writeOffInvoice(old.id, { amount: '400', date: '2026-03-31', reason: 'customer closed' });
  const is = svc.incomeStatement({ from: '2026-01-01', to: '2026-03-31' }) as any;
  assert.equal(is.expenses.find((l: any) => l.code === '6910').amount, '400');
});

test('the cash basis leaves the allowance and its expense out and still balances', () => {
  const { svc, allowanceId } = company();
  svc.setAllowanceSettings({ accountId: allowanceId, ratesPercent: RATES });
  const before = svc.incomeStatement({ from: '2026-01-01', to: '2026-03-31', basis: 'cash' } as any) as any;
  svc.postAllowanceAdjustment({ asOf: '2026-03-31', expectedAmount: '410' });
  const after = svc.incomeStatement({ from: '2026-01-01', to: '2026-03-31', basis: 'cash' } as any) as any;
  assert.equal(after.netIncome, before.netIncome, 'an estimate is not a cash event');
  assert.equal((after.expenses ?? []).find((l: any) => l.code === '6910'), undefined);
  const bs = svc.balanceSheet({ asOf: '2026-03-31', basis: 'cash' } as any) as any;
  assert.equal(bs.balanced, true, bs.difference);
  assert.equal(bs.assets.some((l: any) => l.code === '1190' || l.code === '1100'), false);
  const eq = (svc as any).equityStatement({ from: '2026-01-01', to: '2026-03-31', basis: 'cash' });
  assert.equal(eq.agrees, true, JSON.stringify(eq));
});

test('the database guards the allowance account itself', () => {
  const { svc, db, acct, allowanceId } = company();
  const set = (v: string | null) => db.prepare('UPDATE company_settings SET allowance_account_id = ? WHERE id = 1').run(v);
  assert.throws(() => set(acct('4000')), /active asset account/);
  assert.throws(() => set(acct('1100')), /different from receivables|active asset/);
  svc.setAllowanceSettings({ accountId: allowanceId, ratesPercent: RATES });
  assert.throws(() => db.prepare('UPDATE accounts SET archived = 1 WHERE id = ?').run(allowanceId), /allowance/);
  assert.throws(() => db.prepare("UPDATE accounts SET type = 'expense' WHERE id = ?").run(allowanceId), /allowance/);
  assert.throws(() => db.prepare('DELETE FROM accounts WHERE id = ?').run(allowanceId), /allowance|referenced|in use/);
  assert.throws(() => db.prepare("UPDATE accounts SET cash_flow = 'investing' WHERE id = ?").run(allowanceId), /operating|allowance/);
  svc.postAllowanceAdjustment({ asOf: '2026-03-31', expectedAmount: '410' });
  assert.throws(() => set(null), /cannot change or be switched off/);
  assert.equal(code(() => svc.setAllowanceSettings({ accountId: null, ratesPercent: RATES })), 'allowance_in_use');
  const other = svc.createAccount({ code: '1195', name: 'Other', type: 'asset' }).id;
  assert.equal(code(() => svc.setAllowanceSettings({ accountId: other, ratesPercent: RATES })), 'allowance_in_use');
});

test('only people who may change settings set the percentages, only people who may write sales post the adjustment; everyone signed in can look', () => {
  const { svc, allowanceId } = company();
  svc.setAllowanceSettings({ accountId: allowanceId, ratesPercent: RATES });
  secureOwner(svc);
  const vw = svc.createUser({ username: 'vic', name: 'Vic', role: 'viewer', password: 'a long enough passphrase' });
  assert.equal(svc.as(vw.id, () => code(() => svc.setAllowanceSettings({ accountId: allowanceId, ratesPercent: RATES }))), 'forbidden');
  assert.equal(svc.as(vw.id, () => code(() => svc.postAllowanceAdjustment({ asOf: '2026-03-31', expectedAmount: '410' }))), 'forbidden');
  assert.equal(svc.as(vw.id, () => code(() => svc.allowanceReview())), 'no error');
  assert.equal(line(svc, '1190'), '0');
});

test('the cash basis still balances after a write-off against the allowance, and the period statement agrees', () => {
  const { svc, old, allowanceId } = company();
  svc.setAllowanceSettings({ accountId: allowanceId, ratesPercent: RATES });
  svc.postAllowanceAdjustment({ asOf: '2026-03-31', expectedAmount: '410' });
  svc.writeOffInvoice(old.id, { amount: '400', date: '2026-03-31', reason: 'customer closed' });
  const bs = svc.balanceSheet({ asOf: '2026-03-31', basis: 'cash' } as any) as any;
  assert.equal(bs.balanced, true, bs.difference);
  const eq = (svc as any).equityStatement({ from: '2026-01-01', to: '2026-03-31', basis: 'cash' });
  assert.equal(eq.agrees, true, JSON.stringify(eq));
});

test('the statement of cash flows still agrees with the bank after an allowance adjustment', () => {
  const { svc, allowanceId } = company();
  svc.setAllowanceSettings({ accountId: allowanceId, ratesPercent: RATES });
  svc.postAllowanceAdjustment({ asOf: '2026-03-31', expectedAmount: '410' });
  const cf = svc.cashFlow({ from: '2026-01-01', to: '2026-03-31' }) as any;
  assert.equal(cf.agrees ?? cf.reconciliation?.agrees, true, JSON.stringify(cf).slice(0, 400));
});

test('the engine can make the allowance account itself, once, and only when no account is named', () => {
  const svc = createService(openDb(':memory:'), { today: () => '2026-03-31' });
  assert.equal(code(() => svc.setAllowanceSettings({ accountId: 'x', createAccount: true, ratesPercent: RATES })), 'validation_failed');
  const s = svc.setAllowanceSettings({ accountId: null, createAccount: true, ratesPercent: RATES });
  const a = svc.listAccounts().find((x) => x.id === s.accountId)!;
  assert.deepEqual([a.name, a.type], ['Allowance for Doubtful Accounts', 'asset']);
  assert.equal(code(() => svc.setAllowanceSettings({ accountId: null, createAccount: true, ratesPercent: RATES })), 'allowance_account_exists');
  assert.equal(svc.allowanceReview().required, '0');
});
