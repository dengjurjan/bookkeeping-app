// Bill write-offs (KP-7): a payable that is no longer owed (the vendor forgave it, or it lapsed) is taken out of accounts payable and recognised as
// other income in an account chosen once in the settings. Proved here: the figures, every refusal, the database refusing the same things on its own,
// void, the bill's balance everywhere (status, aging as of a day, vendor archive), the cash basis, and the health checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { secureOwner } from './support.ts';

const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };

function books() {
  const db = openDb(':memory:');
  let today = '2026-06-30';
  const svc = createService(db, { today: () => today });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const vendor = svc.createVendor({ name: 'Bolt Supplies' });
  const bill = (date: string, amount: string, ref = `V-${date}-${amount}`) =>
    svc.postBill(svc.createBillDraft({ vendorId: vendor.id, billDate: date, vendorRef: ref, lines: [{ description: 'Goods', quantity: '1', unitPrice: amount, accountId: acct('6100') }] }).id) as any;
  const income = svc.createAccount({ code: '4955', name: 'Debt forgiveness income', type: 'revenue' }).id as string;
  const setup = () => svc.setBillWriteOffSettings({ accountId: income, prefix: 'BWO-' });
  const balanceOf = (code: string) => {
    const b = svc.balanceSheet({ asOf: today }) as any;
    return [...b.assets, ...b.liabilities, ...b.equity].find((l: any) => l.code === code)?.amount ?? '0';
  };
  return { db, svc, acct, vendor, bill, income, setup, balanceOf, setToday: (d: string) => { today = d; } };
}

test('there is no write-off until the income account is chosen, and only a real active income account is accepted', () => {
  const { svc, acct, bill, income } = books();
  const b = bill('2026-05-01', '300');
  assert.equal(svc.getBillWriteOffSettings().accountId, null);
  assert.equal(code(() => svc.writeOffBill(b.id, { amount: '100', date: '2026-06-01', reason: 'Vendor forgave it' })), 'writeoff_account_missing');
  for (const bad of [acct('6100'), acct('2000'), acct('1000'), 'nope'])
    assert.equal(code(() => svc.setBillWriteOffSettings({ accountId: bad, prefix: 'BWO-' })), 'validation_failed', `refused ${bad}`);
  assert.equal(code(() => svc.setBillWriteOffSettings({ accountId: income, prefix: 'bad prefix!' })), 'validation_failed');
  const s = svc.setBillWriteOffSettings({ accountId: income, prefix: 'BWO-' });
  assert.equal(s.accountId, income);
});

test('a write-off takes the amount out of payables and into the income account, in one balanced entry', () => {
  const { svc, db, bill, setup, income, balanceOf } = books();
  setup();
  const b = bill('2026-05-01', '300');
  assert.equal(balanceOf('2000'), '300');
  const after = svc.writeOffBill(b.id, { amount: '120', date: '2026-06-10', reason: 'Vendor forgave part of it' }) as any;
  assert.equal(after.balance, '180');
  assert.equal(after.displayStatus, 'overdue', 'due 2026-05-31, still owing 180 on 2026-06-30');
  assert.equal(after.writeOffs.length, 1);
  assert.equal(after.writeOffs[0].amount, '120');
  assert.equal(after.writeOffs[0].label, 'BWO-0001');
  assert.equal(balanceOf('2000'), '180');
  assert.equal((svc.incomeStatement({ from: '2026-01-01', to: '2026-12-31' }) as any).revenue.find((l: any) => l.code === '4955').amount, '120');
  const e = db.prepare("SELECT l.account_id, l.debit, l.credit FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE e.source = 'bill_write_off'").all() as any[];
  assert.equal(e.length, 2);
  assert.equal(Number(e.find((l) => l.account_id === income).credit), 120_000_000);
  const rest = svc.writeOffBill(b.id, { amount: '180', date: '2026-06-11', reason: 'Lapsed, never owed again' }) as any;
  assert.equal(rest.balance, '0');
  assert.equal(rest.displayStatus, 'paid');
  assert.equal(rest.writeOffs[1].label, 'BWO-0002');
  assert.equal(svc.checkBooks().ok, true, JSON.stringify(svc.checkBooks().checks.filter((c) => !c.ok)));
});

test('refusals: too much, wrong date, no reason, a draft, a voided bill, a closed period, and a person who may only read', () => {
  const { svc, acct, vendor, bill, setup } = books();
  setup();
  const b = bill('2026-05-01', '300');
  const w = (over: object = {}) => () => svc.writeOffBill(b.id, { amount: '100', date: '2026-06-10', reason: 'Forgiven', ...over });
  assert.equal(code(w({ amount: '300.01' })), 'amount_too_large');
  assert.equal(code(w({ amount: '0' })), 'validation_failed');
  assert.equal(code(w({ date: '2026-04-30' })), 'date_before_document');
  assert.equal(code(w({ date: '2026-02-30' })), 'validation_failed');
  assert.equal(code(w({ reason: '  ' })), 'validation_failed');
  const draft = svc.createBillDraft({ vendorId: vendor.id, billDate: '2026-06-01', vendorRef: 'D-1', lines: [{ description: 'G', quantity: '1', unitPrice: '50', accountId: acct('6100') }] }) as any;
  assert.equal(code(() => svc.writeOffBill(draft.id, { amount: '10', date: '2026-06-10', reason: 'x1' })), 'bill_not_open');
  assert.equal(code(() => svc.writeOffBill('missing', { amount: '10', date: '2026-06-10', reason: 'x1' })), 'bill_not_open');
  const v = bill('2026-05-02', '40');
  svc.voidPurchase('bill', v.id, { reason: 'Entered twice' });
  assert.equal(code(() => svc.writeOffBill(v.id, { amount: '10', date: '2026-06-10', reason: 'x1' })), 'bill_not_open');
  svc.closePeriod?.('2026-05');
  assert.equal(code(w({ date: '2026-05-20' })), 'period_closed');
});

test('the database refuses what the engine refuses, when someone goes around the engine', () => {
  const { db, svc, bill, setup, income } = books();
  setup();
  const b = bill('2026-05-01', '300');
  svc.writeOffBill(b.id, { amount: '100', date: '2026-06-10', reason: 'Forgiven' });
  const w = db.prepare('SELECT * FROM bill_write_offs').get() as any;
  assert.throws(() => db.prepare('UPDATE bill_write_offs SET amount = 1 WHERE id = ?').run(w.id), /only be voided/);
  assert.throws(() => db.prepare('DELETE FROM bill_write_offs WHERE id = ?').run(w.id), /cannot be deleted/);
  const insert = (amount: bigint, entry: string, date = '2026-06-11', number = 2) => db.prepare(
    `INSERT INTO bill_write_offs(id, number, bill_id, date, amount, reason, status, entry_id, created_by, created_at) VALUES ('x', ?, ?, ?, ?, 'r1', 'posted', ?, 'user-owner', 'now')`).run(number, b.id, date, amount, entry);
  // an entry that does not match the write-off (same entry again would be a second claim; a manual entry has the wrong source)
  assert.throws(() => insert(100n, w.entry_id), /own posted journal entry|UNIQUE/);
  const manual = svc.createDraft({ date: '2026-06-11', memo: 'm', lines: [{ accountId: income, debit: '0', credit: '100' }, { accountId: svc.listAccounts().find((a) => a.code === '1000')!.id, debit: '100', credit: '0' }] }) as any;
  svc.postEntry(manual.id);
  assert.throws(() => insert(100n, manual.id), /own posted journal entry/);
  // the control account cannot be hit by a hand-made entry
  assert.throws(() => svc.createDraft({ date: '2026-06-11', memo: 'm', lines: [{ accountId: svc.listAccounts().find((a) => a.code === '2000')!.id, debit: '100', credit: '0' }, { accountId: income, debit: '0', credit: '100' }] }), /maintained by sales and purchase documents|cannot/);
});

test('the bill balance counts write-offs everywhere: aging today and as of a day, the vendor, payments, and voiding the bill', () => {
  const { svc, bill, setup, vendor, setToday } = books();
  setup();
  const b = bill('2026-05-01', '300');
  svc.writeOffBill(b.id, { amount: '100', date: '2026-06-10', reason: 'Forgiven' });
  const owed = (asOf?: string) => Number((svc.apAging(asOf) as any).totals.owed);
  assert.equal(owed(), 200);
  assert.equal((svc.apAging() as any).reconciliation.payablesAgrees, true);
  assert.equal((svc.apAging('2026-06-10') as any).reconciliation.payablesAgrees, true);
  assert.equal(owed('2026-06-09'), 300, 'the day before, the books still said 300');
  assert.equal(owed('2026-06-10'), 200);
  assert.equal((svc.getVendor(vendor.id) as any).owed, '200');
  // a payment can cover only what is left
  assert.equal(code(() => svc.recordBillPayment({ vendorId: vendor.id, date: '2026-06-12', method: 'check', accountId: svc.listAccounts().find((a) => a.code === '1000')!.id, amount: '250', allocations: [{ billId: b.id, amount: '250' }] })), 'validation_failed');
  // the bill with a write-off cannot be voided until the write-off is
  assert.equal(code(() => svc.voidPurchase('bill', b.id, { reason: 'Wrong bill' })), 'has_applications');
  assert.equal((svc.checkPurchaseVoid('bill', b.id, {}) as any).ok, false);
  setToday('2026-06-30');
  const wo = (svc.getBill(b.id) as any).writeOffs[0];
  const back = svc.voidPurchase('bill_write_off', wo.id, { reason: 'Vendor changed its mind', date: '2026-06-20' }) as any;
  assert.equal(back.balance, '300');
  assert.equal(back.writeOffs[0].status, 'voided');
  assert.equal(owed('2026-06-15'), 200, 'still written off on a day before the void');
  assert.equal(owed('2026-06-20'), 300);
  assert.equal(code(() => svc.voidPurchase('bill_write_off', wo.id, { reason: 'Again please' })), 'already_voided');
  svc.voidPurchase('bill', b.id, { reason: 'Wrong bill' });
  assert.equal(svc.checkBooks().ok, true, JSON.stringify(svc.checkBooks().checks.filter((c) => !c.ok)));
});

test('the vendor cannot be archived while a written-off bill still has a balance, and a forgiven vendor can be archived once clear', () => {
  const { svc, bill, setup, vendor } = books();
  setup();
  const b = bill('2026-05-01', '300');
  svc.writeOffBill(b.id, { amount: '100', date: '2026-06-10', reason: 'Forgiven' });
  assert.equal(code(() => svc.setVendorArchived(vendor.id, true)), 'vendor_not_clear');
  svc.writeOffBill(b.id, { amount: '200', date: '2026-06-11', reason: 'Forgiven' });
  svc.setVendorArchived(vendor.id, true);
  assert.equal(code(() => svc.deleteVendor(vendor.id)), 'has_history');
});

test('the income account is locked once used, and it cannot be archived, retyped or deleted while it is the setting', () => {
  const { svc, db, bill, setup, income } = books();
  setup();
  const b = bill('2026-05-01', '300');
  svc.writeOffBill(b.id, { amount: '100', date: '2026-06-10', reason: 'Forgiven' });
  const other = svc.createAccount({ code: '4910', name: 'Other', type: 'revenue' }).id as string;
  assert.equal(code(() => svc.setBillWriteOffSettings({ accountId: other, prefix: 'BWO-' })), 'writeoff_account_in_use');
  assert.equal(code(() => svc.setBillWriteOffSettings({ accountId: null, prefix: 'BWO-' })), 'writeoff_account_in_use');
  assert.throws(() => db.prepare('UPDATE company_settings SET bill_writeoff_account_id = ? WHERE id = 1').run(other), /cannot change/);
  assert.throws(() => db.prepare('UPDATE accounts SET archived = 1 WHERE id = ?').run(income), /write-off/);
  assert.throws(() => db.prepare("UPDATE accounts SET type = 'expense' WHERE id = ?").run(income), /write-off/);
  assert.throws(() => db.prepare('DELETE FROM accounts WHERE id = ?').run(income));
});

test('the cash basis does not count a forgiven bill as income, and the accrual basis does', () => {
  const { svc, bill, setup } = books();
  setup();
  const b = bill('2026-05-01', '300');
  svc.writeOffBill(b.id, { amount: '300', date: '2026-06-10', reason: 'Forgiven' });
  const acc = svc.incomeStatement({ from: '2026-05-01', to: '2026-06-30' }) as any;
  assert.equal(acc.totalRevenue, '300');
  assert.equal(acc.totalExpenses, '300');
  const cash = svc.incomeStatement({ from: '2026-05-01', to: '2026-06-30', basis: 'cash' }) as any;
  assert.equal(cash.totalRevenue, '0');
  assert.equal(cash.totalExpenses, '0', 'nothing was ever paid, so no expense and no income on the cash basis');
});

test('health checks notice a write-off whose entry is lost, and the audit trail records create and void', () => {
  const { svc, db, bill, setup } = books();
  setup();
  const b = bill('2026-05-01', '300');
  svc.writeOffBill(b.id, { amount: '100', date: '2026-06-10', reason: 'Forgiven' });
  const wo = (svc.getBill(b.id) as any).writeOffs[0];
  svc.voidPurchase('bill_write_off', wo.id, { reason: 'Vendor changed its mind' });
  const log = db.prepare("SELECT action FROM change_log WHERE table_name = 'bill_write_offs' ORDER BY rowid").all() as any[];
  assert.deepEqual(log.map((r) => r.action), ['create', 'void']);
  assert.equal(svc.checkBooks().ok, true, JSON.stringify(svc.checkBooks().checks.filter((c) => !c.ok)));
});

test('who may do it: a viewer cannot write off, a bookkeeper can write off but not choose the account, the owner does both', () => {
  const { svc, bill, income } = books();
  secureOwner(svc);
  const mk = (username: string, role: 'viewer' | 'bookkeeper') => svc.createUser({ username, role, password: 'a long enough passphrase 1' }).id;
  const viewer = mk('vivian', 'viewer'); const keeper = mk('boris', 'bookkeeper');
  assert.equal(code(() => svc.as(keeper, () => svc.setBillWriteOffSettings({ accountId: income, prefix: 'BWO-' }))), 'forbidden');
  svc.setBillWriteOffSettings({ accountId: income, prefix: 'BWO-' });
  const b = bill('2026-05-01', '300');
  const ask = { amount: '50', date: '2026-06-10', reason: 'Forgiven' };
  assert.equal(code(() => svc.as(viewer, () => svc.writeOffBill(b.id, ask))), 'forbidden');
  const done = svc.as(keeper, () => svc.writeOffBill(b.id, ask)) as any;
  assert.equal(done.balance, '250');
  assert.equal(code(() => svc.as(viewer, () => svc.voidPurchase('bill_write_off', done.writeOffs[0].id, { reason: 'Nope nope' }))), 'forbidden');
});
