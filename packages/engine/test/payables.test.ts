import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3-multiple-ciphers';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { MIGRATIONS, openDb, type Db } from '../src/db.ts';
import { createService, type Service } from '../src/service.ts';
import { createWorkspace } from '../src/workspace.ts';
import { createApp } from '../src/server.ts';
import { secureOwner } from './support.ts';
import { removeDir } from './remove-dir.ts';
import { createServer, fetch } from './secure.ts';

const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const healthy = (svc: Service) => {
  const r = svc.checkBooks();
  assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => !c.ok)));
};

function setup(today = '2026-06-15') {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => today });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const vendor = svc.createVendor({ name: 'Parts Co', termsDays: 30 });
  const vendor2 = svc.createVendor({ name: 'Cloud Inc', termsDays: 15 });
  const line = (amount: string, o: { qty?: string; account?: string } = {}) => ({ description: 'Goods', quantity: o.qty ?? '1', unitPrice: amount, accountId: acct(o.account ?? '6100') });
  const draft = (vendorId: string, date: string, lines: ReturnType<typeof line>[], extra: object = {}) => svc.createBillDraft({ vendorId, billDate: date, lines, ...extra });
  let refSeq = 0;
  const bill = (amount: string, o: { date?: string; vendor?: string; ref?: string; account?: string } = {}) =>
    svc.postBill(draft(o.vendor ?? vendor.id, o.date ?? '2026-05-01', [line(amount, { account: o.account })], { vendorRef: o.ref ?? `V-${++refSeq}` }).id);
  const gl = (c: string) => svc.trialBalance().accounts.find((a) => a.code === c)!.balance;
  const pay = (amount: string, allocations: { billId: string; amount: string }[] = [], o: { date?: string; vendor?: string } = {}) =>
    svc.recordBillPayment({ vendorId: o.vendor ?? vendor.id, date: o.date ?? '2026-05-10', method: 'check', accountId: acct('1000'), amount, allocations });
  const credit = (amount: string, o: { date?: string; vendor?: string; ref?: string } = {}) =>
    svc.postVendorCredit(svc.createVendorCreditDraft({ vendorId: o.vendor ?? vendor.id, date: o.date ?? '2026-05-12', vendorRef: o.ref ?? `CN-${++refSeq}`, lines: [line(amount)] }).id);
  return { db, svc, acct, vendor, vendor2, line, draft, bill, gl, pay, credit };
}

// ================================================================= setup and settings

test('the payables accounts and settings exist from the start and are protected', () => {
  const { db, svc, acct } = setup();
  const s = svc.getSettings();
  const kind = (id: string) => svc.listAccounts().find((a) => a.id === id)!;
  assert.deepEqual([kind(s.payablesAccountId).type, kind(s.prepaymentsAccountId).type], ['liability', 'asset']);
  assert.equal(kind(s.payablesAccountId).name, 'Accounts Payable');
  assert.equal(new Set([s.receivablesAccountId, s.depositsAccountId, s.badDebtAccountId, s.retainedEarningsAccountId, s.payablesAccountId, s.prepaymentsAccountId]).size, 6);
  assert.deepEqual([s.billPrefix, s.billPaymentPrefix, s.vendorCreditPrefix, s.vendorRefundPrefix], ['BILL-', 'BPAY-', 'VC-', 'VREF-']);
  for (const [key, bad] of [['payablesAccountId', acct('1000')], ['prepaymentsAccountId', acct('2200')], ['payablesAccountId', s.depositsAccountId], ['prepaymentsAccountId', s.receivablesAccountId]] as const)
    assert.equal(code(() => svc.updateSettings({ ...s, [key]: bad })), 'validation_failed', key);
  assert.equal(code(() => svc.updateSettings({ ...s, billPrefix: 'bad prefix!' })), 'validation_failed');
  assert.throws(() => db.prepare('UPDATE company_settings SET payables_account_id = ? WHERE id = 1').run(acct('1000')), /must be an active liability|cash flow class operating/);
  assert.throws(() => db.prepare('UPDATE company_settings SET prepayments_account_id = payables_account_id WHERE id = 1').run(), /asset|different/);
  assert.throws(() => db.prepare("UPDATE company_settings SET bill_prefix = 'x y' WHERE id = 1").run(), /prefix/);
  for (const id of [s.payablesAccountId, s.prepaymentsAccountId]) {
    assert.throws(() => db.prepare('UPDATE accounts SET archived = 1 WHERE id = ?').run(id), /payables settings/);
    assert.throws(() => db.prepare("UPDATE accounts SET type = 'revenue', normal_balance = 'credit' WHERE id = ?").run(id), /must keep its type/);
    assert.throws(() => db.prepare('DELETE FROM accounts WHERE id = ?').run(id), /in use by the payables settings|FOREIGN/);
  }
  healthy(svc);
});

test('the accounts cannot be swapped once purchase documents exist', () => {
  const { svc, bill } = setup();
  const s = svc.getSettings();
  const other = svc.createAccount({ code: '2090', name: 'Other payables', type: 'liability' });
  assert.equal(code(() => svc.updateSettings({ ...s, payablesAccountId: other.id })), 'no error');
  svc.updateSettings({ ...s });
  bill('10');
  assert.equal(code(() => svc.updateSettings({ ...svc.getSettings(), payablesAccountId: other.id })), 'payables_accounts_locked');
  assert.equal(svc.getSettings().payablesAccountsLocked, true);
});

test('only documents may touch payables and vendor prepayments', () => {
  const { db, svc, acct } = setup();
  const s = svc.getSettings();
  const manual = (a: string, b: string) => svc.createDraft({ date: '2026-05-01', memo: 'm', lines: [{ accountId: a, debit: '5', credit: '0' }, { accountId: b, debit: '0', credit: '5' }] });
  assert.equal(code(() => manual(acct('6100'), s.payablesAccountId)), 'control_account');
  assert.equal(code(() => manual(s.prepaymentsAccountId, acct('4000'))), 'control_account');
  const e = svc.createDraft({ date: '2026-05-01', memo: 'm', lines: [{ accountId: acct('6100'), debit: '5', credit: '0' }, { accountId: acct('4000'), debit: '0', credit: '5' }] });
  assert.throws(() => db.prepare("INSERT INTO journal_lines(id, entry_id, line_no, account_id, debit, credit) VALUES ('x1', ?, 9, ?, 0, 5)").run(e.id, s.payablesAccountId), /maintained by sales and purchase documents/);
  assert.throws(() => db.prepare('UPDATE journal_lines SET account_id = ? WHERE entry_id = ? AND debit > 0').run(s.prepaymentsAccountId, e.id), /maintained by sales and purchase documents/);
  healthy(svc);
});

// ================================================================= vendors

test('vendors: create, tidy, no duplicates, edit, archive and delete follow the money', () => {
  const { svc, db, vendor, bill, pay, acct } = setup();
  const c = svc.createVendor({ name: '  Zed   Supplies ', address: 'One\r\n  Two', termsDays: 45 });
  assert.deepEqual([c.name, c.address, c.termsDays], ['Zed Supplies', 'One\nTwo', 45]);
  assert.equal(code(() => svc.createVendor({ name: 'ZED SUPPLIES' })), 'duplicate_name');
  for (const bad of [{}, { name: '' }, { name: 'x'.repeat(121) }, { name: 'ok', termsDays: 400 }]) assert.equal(code(() => svc.createVendor(bad)), 'validation_failed', JSON.stringify(bad));
  assert.equal(code(() => svc.updateVendor(c.id, { name: 'Parts Co' })), 'duplicate_name');
  assert.equal(code(() => svc.deleteVendor(c.id)), 'no error');
  const b = bill('100');
  assert.equal(code(() => svc.setVendorArchived(vendor.id, true)), 'vendor_not_clear');
  assert.equal(code(() => svc.deleteVendor(vendor.id)), 'has_history');
  assert.throws(() => db.prepare('UPDATE vendors SET archived = 1 WHERE id = ?').run(vendor.id), /archived when nothing is owed/);
  assert.throws(() => db.prepare('DELETE FROM vendors WHERE id = ?').run(vendor.id), /cannot be deleted/);
  pay('130', [{ billId: b.id, amount: '100' }]);
  assert.equal(code(() => svc.setVendorArchived(vendor.id, true)), 'vendor_not_clear'); // holds 30 of prepayment
  const p = svc.listBillPayments()[0];
  svc.createVendorRefund({ vendorId: vendor.id, date: '2026-05-20', sourceKind: 'prepayment', sourceId: p.id, amount: '30', accountId: acct('1000'), method: 'check' });
  assert.equal(code(() => svc.setVendorArchived(vendor.id, true)), 'no error');
  assert.equal(code(() => bill('5', { date: '2026-06-02' })), 'vendor_archived');
  healthy(svc);
});

// ================================================================= bills

test('a bill posts to the books: numbers, entry and totals', () => {
  const { svc, acct, draft, line, vendor, gl } = setup();
  const d = draft(vendor.id, '2026-05-01', [line('100', { qty: '2' }), line('50', { account: '6000' }), line('1000', { account: '1500' })], { vendorRef: 'INV-77', memo: 'May purchases' });
  assert.deepEqual([d.status, d.number, d.label, d.total, d.dueDate, d.vendorRef], ['draft', null, 'Draft', '1250', '2026-05-31', 'INV-77']);
  const p = svc.postBill(d.id);
  assert.deepEqual([p.status, p.number, p.label, p.balance, p.displayStatus], ['posted', 1, 'BILL-0001', '1250', 'overdue']);
  const lines = svc.loadEntry(p.entryId!).lines.map((l) => [l.accountCode, l.debit, l.credit]);
  assert.deepEqual([...lines].sort(), [['1500', '1000', '0'], ['2000', '0', '1250'], ['6000', '50', '0'], ['6100', '200', '0']]);
  assert.equal(svc.loadEntry(p.entryId!).source, 'bill');
  assert.deepEqual([gl('2000'), gl('6100'), gl('1500')], ['1250', '200', '1000']);
  assert.equal(code(() => svc.postBill(d.id)), 'not_a_draft');
  assert.equal(svc.postBill(draft(vendor.id, '2026-05-02', [line('10')]).id).label, 'BILL-0002');
  void acct;
  healthy(svc);
});

test('previews are the engine\'s exact figures, and every decimal setting adds up', () => {
  const { svc, line, vendor, db } = setup();
  const input = { vendorId: vendor.id, billDate: '2026-05-01', vendorRef: 'P-1', lines: [line('0.33'), line('0.33'), line('0.33')] };
  const pv = svc.previewBill(input);
  const saved = svc.createBillDraft(input);
  assert.deepEqual([pv.valid, pv.total, pv.dueDate], [true, saved.total, saved.dueDate]);
  assert.equal(svc.previewBill({ ...input, lines: [{ ...line('1'), quantity: '0' }] }).valid, false);
  for (const places of [0, 1, 2, 3, 4, 5, 6]) {
    const s = setup();
    s.svc.updateSettings({ ...s.svc.getSettings(), amountDecimals: places, unitDecimals: 6 });
    const b = s.svc.postBill(s.svc.createBillDraft({ vendorId: s.vendor.id, billDate: '2026-05-01', lines: [s.line('0.333333', { qty: '3' }), s.line('7.777777', { qty: '1.5' }), s.line('19.999999')] }).id);
    const e = s.svc.loadEntry(b.entryId!);
    assert.equal(e.totalDebit, e.totalCredit);
    assert.equal(BigInt((s.db.prepare('SELECT CAST(total AS TEXT) t FROM bills WHERE id = ?').get(b.id) as any).t) % 10n ** BigInt(6 - places), 0n);
    healthy(s.svc);
  }
  void db;
});

test('bill rules: dates, lines, and which accounts a line may use', () => {
  const { svc, acct, line, vendor } = setup();
  const base = { vendorId: vendor.id, billDate: '2026-05-01', lines: [line('10')] };
  const bad = (patch: object, path: string) => {
    try { svc.createBillDraft({ ...base, ...patch }); assert.fail('expected refusal for ' + JSON.stringify(patch)); }
    catch (e: any) { assert.equal(e.status === 422 || e.status === 409, true, JSON.stringify(patch)); assert.ok(e.issues?.some((i: any) => i.path === path), `${path} in ${JSON.stringify(e.issues)}`); }
  };
  bad({ lines: [] }, 'lines');
  bad({ billDate: '2026-02-30' }, 'billDate');
  bad({ dueDate: '2026-04-01' }, 'dueDate');
  bad({ vendorId: 'nope' }, 'vendorId');
  bad({ lines: [{ ...line('10'), quantity: '0' }] }, 'lines.0.quantity');
  bad({ lines: [{ ...line('10'), unitPrice: '-1' }] }, 'lines.0.unitPrice');
  bad({ lines: [{ ...line('10'), unitPrice: '1.234' }] }, 'lines.0.unitPrice');
  bad({ lines: [{ ...line('10'), accountId: acct('4000') }] }, 'lines.0.accountId');   // revenue
  bad({ lines: [{ ...line('10'), accountId: acct('2200') }] }, 'lines.0.accountId');   // a liability
  bad({ lines: [{ ...line('10'), accountId: svc.getSettings().receivablesAccountId }] }, 'lines.0.accountId');
  bad({ lines: [{ ...line('10'), accountId: svc.getSettings().prepaymentsAccountId }] }, 'lines.0.accountId');
  bad({ lines: [{ ...line('10'), description: '  ' }] }, 'lines.0.description');
  assert.equal(code(() => svc.createBillDraft({ ...base, lines: [line('10', { account: '1500' })] })), 'no error'); // equipment (an asset) is fine
  assert.equal(code(() => svc.postBill(svc.createBillDraft({ ...base, lines: [line('0')] }).id)), 'zero_total');
});

test('the same vendor bill number cannot be entered twice, so it is never paid twice', () => {
  const { svc, line, vendor, vendor2, bill, draft } = setup();
  const first = bill('100', { ref: 'INV-9001' });
  const dup = (ref: string, v = vendor.id) => code(() => draft(v, '2026-05-02', [line('100')], { vendorRef: ref }));
  assert.equal(dup('INV-9001'), 'duplicate_vendor_ref');
  assert.equal(dup('inv-9001'), 'duplicate_vendor_ref');                // case does not matter
  assert.equal(dup('INV-9001', vendor2.id), 'no error');                // another vendor may use the same number
  assert.equal(dup(''), 'no error');                                    // no number, no check
  assert.equal(dup(''), 'no error');
  const pv = svc.previewBill({ vendorId: vendor.id, billDate: '2026-05-02', vendorRef: 'INV-9001', lines: [line('100')] });
  assert.equal(pv.valid, false);                                         // and the screen is told before saving
  assert.ok(pv.issues.some((i) => i.path === 'vendorRef'));
  const d2 = draft(vendor.id, '2026-05-03', [line('10')], { vendorRef: 'INV-9002' });
  assert.equal(code(() => svc.updateBillDraft(d2.id, { vendorId: vendor.id, billDate: '2026-05-03', vendorRef: 'INV-9001', lines: [line('10')] })), 'duplicate_vendor_ref');
  assert.equal(code(() => svc.updateBillDraft(d2.id, { vendorId: vendor.id, billDate: '2026-05-03', vendorRef: 'INV-9002', lines: [line('11')] })), 'no error'); // its own number is fine
  // voiding frees the number (the corrected bill can use it)
  svc.voidPurchase('bill', first.id, { reason: 'entered with the wrong date' });
  assert.equal(dup('INV-9001'), 'no error');
});

test('drafts can be edited and deleted; posted bills are frozen at every layer', () => {
  const { svc, db, draft, line, vendor, vendor2 } = setup();
  const d = draft(vendor.id, '2026-05-01', [line('10')], { vendorRef: 'F-1' });
  const u = svc.updateBillDraft(d.id, { vendorId: vendor.id, billDate: '2026-05-03', vendorRef: 'F-1', lines: [line('20'), line('5')] });
  assert.deepEqual([u.billDate, u.total, u.lines.length], ['2026-05-03', '25', 2]);
  svc.deleteBillDraft(draft(vendor.id, '2026-05-04', [line('1')]).id);
  const p = svc.postBill(d.id);
  assert.equal(code(() => svc.updateBillDraft(p.id, { vendorId: vendor.id, billDate: '2026-05-03', lines: [line('1')] })), 'not_a_draft');
  assert.equal(code(() => svc.deleteBillDraft(p.id)), 'not_a_draft');
  const freeze = (sql: string, ...a: any[]) => assert.throws(() => db.prepare(sql).run(...a), /posted bill|cannot be (changed|deleted)|lines of a posted|voided/);
  freeze('UPDATE bills SET memo = ? WHERE id = ?', 'edited', p.id);
  freeze('UPDATE bills SET total = 1 WHERE id = ?', p.id);
  freeze('UPDATE bills SET number = 99 WHERE id = ?', p.id);
  freeze('UPDATE bills SET vendor_id = ? WHERE id = ?', vendor2.id, p.id);
  freeze('UPDATE bills SET vendor_ref = ? WHERE id = ?', 'changed', p.id);
  freeze('DELETE FROM bills WHERE id = ?', p.id);
  freeze('UPDATE bill_lines SET net = 1 WHERE bill_id = ?', p.id);
  freeze('DELETE FROM bill_lines WHERE bill_id = ?', p.id);
  assert.throws(() => db.prepare("INSERT OR REPLACE INTO bills(id, vendor_id, bill_date, due_date, status, amount_decimals, created_by, created_at) VALUES (?, ?, '2026-05-01', '2026-05-31', 'draft', 2, 'user-owner', 'now')").run(p.id, vendor.id), /cannot be deleted/);
  healthy(svc);
});

test('posting is refused in a closed period; voiding mirrors the entry and keeps the number', () => {
  const { svc, bill, draft, line, vendor, gl } = setup('2026-12-15');
  const d = draft(vendor.id, '2026-03-10', [line('10')], { vendorRef: 'C-1' });
  svc.closePeriod('2026-03');
  assert.equal(code(() => svc.postBill(d.id)), 'period_closed');
  const b = bill('100', { date: '2026-05-01' });
  assert.equal(gl('2000'), '100');
  assert.equal(code(() => svc.voidPurchase('bill', b.id, { reason: 'x' })), 'validation_failed');
  assert.equal(code(() => svc.voidPurchase('bill', b.id, { date: '2026-04-01', reason: 'too early' })), 'date_before_document');
  const v = svc.voidPurchase('bill', b.id, { reason: 'entered twice' }) as any;
  assert.deepEqual([v.status, v.number, v.balance, gl('2000'), gl('6100')], ['voided', 1, '0', '0', '0']);
  assert.equal(svc.loadEntry(v.voidEntryId).source, 'void');
  assert.equal(code(() => svc.voidPurchase('bill', b.id, { reason: 'again please' })), 'already_voided');
  assert.equal(bill('5', { date: '2026-05-02' }).label, 'BILL-0002'); // a voided number is never reused
  const closedBill = bill('7', { date: '2026-04-05' });
  svc.closePeriod('2026-04');
  assert.equal(svc.checkPurchaseVoid('bill', closedBill.id, { date: '2026-04-20' }).ok, false);
  assert.equal(svc.checkPurchaseVoid('bill', closedBill.id, { date: '2026-05-20' }).ok, true);
  healthy(svc);
});

// ================================================================= payments, prepayments, credits, refunds

test('a payment in full, a partial payment, a split payment and an overpayment', () => {
  const { svc, bill, pay, gl, vendor } = setup();
  const a = bill('100'); const b = bill('200'); const c = bill('60');
  assert.deepEqual([pay('100', [{ billId: a.id, amount: '100' }]).label, svc.getBill(a.id).displayStatus], ['BPAY-0001', 'paid']);
  assert.equal(pay('50', [{ billId: b.id, amount: '50' }]).remainder, '0');
  assert.equal(svc.getBill(b.id).balance, '150');
  const split = pay('90', [{ billId: b.id, amount: '60' }, { billId: c.id, amount: '30' }]);
  assert.deepEqual([split.remainder, svc.getBill(b.id).balance, svc.getBill(c.id).balance], ['0', '90', '30']);
  const over = pay('130', [{ billId: b.id, amount: '90' }, { billId: c.id, amount: '30' }]);
  assert.equal(over.remainder, '10');
  assert.deepEqual([gl('2000'), gl('1350'), gl('1000')], ['0', '10', '-370']);
  assert.equal(svc.getVendor(vendor.id).prepayments, '10');
  healthy(svc);
});

test('payment rules are checked in plain words', () => {
  const { svc, acct, bill, vendor, vendor2 } = setup();
  const a = bill('100');
  const other = bill('50', { vendor: vendor2.id });
  const base = { vendorId: vendor.id, date: '2026-05-10', method: 'check', accountId: acct('1000') };
  const bad = (patch: object, path: string) => {
    try { svc.recordBillPayment({ ...base, amount: '100', allocations: [], ...patch }); assert.fail('expected refusal ' + JSON.stringify(patch)); }
    catch (e: any) { assert.equal(e.status, 422, JSON.stringify(patch)); assert.ok(e.issues?.some((i: any) => i.path === path), `${path} in ${JSON.stringify(e.issues)}`); }
  };
  bad({ allocations: [{ billId: a.id, amount: '100.01' }] }, 'allocations.0.amount');
  bad({ amount: '50', allocations: [{ billId: a.id, amount: '60' }] }, 'amount');
  bad({ allocations: [{ billId: other.id, amount: '10' }] }, 'allocations.0.billId');
  bad({ allocations: [{ billId: a.id, amount: '10' }, { billId: a.id, amount: '10' }] }, 'allocations.1.billId');
  bad({ date: '2026-04-01', allocations: [{ billId: a.id, amount: '10' }] }, 'date');
  bad({ amount: '0' }, 'amount');
  bad({ accountId: acct('6100') }, 'accountId');
  bad({ accountId: svc.getSettings().prepaymentsAccountId }, 'accountId');
  bad({ accountId: svc.getSettings().receivablesAccountId }, 'accountId');
  bad({ method: 'barter' }, 'method');
  const s = svc.suggestBillAllocations(vendor.id, '150');
  assert.deepEqual([s.allocations[0].amount, s.unapplied], ['100', '50']);
});

test('a prepayment: apply it later, unapply it, refund it, and void its payment', () => {
  const { svc, bill, pay, gl, vendor, acct } = setup();
  const dep = pay('200');
  assert.deepEqual([dep.remainder, gl('1350'), gl('2000')], ['200', '200', '0']);
  const b = bill('150', { date: '2026-05-15' });
  const opts = svc.purchaseApplyOptions('prepayment', dep.id);
  assert.deepEqual([opts.remainder, opts.bills[0].balance, opts.bills[0].suggested], ['200', '150', '150']);
  assert.equal(code(() => svc.applyPurchaseCredit('prepayment', dep.id, { billId: b.id, amount: '150', date: '2026-05-01' })), 'date_before_document');
  assert.equal(code(() => svc.applyPurchaseCredit('prepayment', dep.id, { billId: b.id, amount: '200.01', date: '2026-05-20' })), 'amount_too_large');
  const after = svc.applyPurchaseCredit('prepayment', dep.id, { billId: b.id, amount: '150', date: '2026-05-20' }) as any;
  assert.deepEqual([after.remainder, svc.getBill(b.id).balance, gl('1350'), gl('2000')], ['50', '0', '50', '0']);
  const app = after.applications.find((a: any) => a.kind === 'prepayment');
  assert.equal(svc.checkPurchaseUnapply(app.id).ok, true);
  assert.equal(code(() => svc.voidPurchase('bill_payment', dep.id, { reason: 'mistake' })), 'has_applications');
  svc.unapplyPurchase(app.id, { reason: 'applied to the wrong bill' });
  assert.deepEqual([svc.getBillPayment(dep.id).remainder, svc.getBill(b.id).balance, gl('1350')], ['200', '150', '200']);
  svc.createVendorRefund({ vendorId: vendor.id, date: '2026-05-25', sourceKind: 'prepayment', sourceId: dep.id, amount: '200', accountId: acct('1000'), method: 'check' });
  assert.deepEqual([svc.getBillPayment(dep.id).remainder, gl('1350'), gl('1000')], ['0', '0', '0']);
  healthy(svc);
});

test('voiding a payment reopens the bills and reverses the cash', () => {
  const { svc, bill, pay, gl } = setup();
  const a = bill('100');
  const p = pay('130', [{ billId: a.id, amount: '100' }]);
  assert.deepEqual([gl('1000'), gl('1350')], ['-130', '30']);
  const v = svc.voidPurchase('bill_payment', p.id, { reason: 'wrong vendor' }) as any;
  assert.deepEqual([v.status, svc.getBill(a.id).balance, gl('1000'), gl('1350'), gl('2000')], ['voided', '100', '0', '0', '100']);
  assert.equal(svc.getBillPayment(p.id).applications[0].counted, false);
  assert.equal(pay('100', [{ billId: a.id, amount: '100' }]).label, 'BPAY-0002');
  healthy(svc);
});

test('a vendor credit reduces payables and can be applied, refunded or voided', () => {
  const { svc, bill, credit, gl, vendor, acct } = setup();
  const b = bill('100');
  const c = credit('40') as any;
  assert.deepEqual([c.label, gl('2000')], ['VC-0001', '60']);
  assert.deepEqual(svc.loadEntry(c.entryId).lines.map((l) => [l.accountCode, l.debit, l.credit]).sort(), [['2000', '40', '0'], ['6100', '0', '40']]);
  const applied = svc.applyPurchaseCredit('vendor_credit', c.id, { billId: b.id, amount: '30', date: '2026-05-13' }) as any;
  assert.deepEqual([applied.remainder, svc.getBill(b.id).balance, gl('2000')], ['10', '70', '60']);
  assert.equal(code(() => svc.voidPurchase('vendor_credit', c.id, { reason: 'wrong vendor' })), 'has_applications');
  svc.unapplyPurchase(applied.applications[0].id, { reason: 'unapply' });
  assert.deepEqual([svc.getVendorCredit(c.id).remainder, svc.getBill(b.id).balance], ['40', '100']);
  svc.createVendorRefund({ vendorId: vendor.id, date: '2026-05-30', sourceKind: 'vendor_credit', sourceId: c.id, amount: '40', accountId: acct('1000'), method: 'transfer' });
  assert.deepEqual([svc.getVendorCredit(c.id).remainder, gl('2000'), gl('1000')], ['0', '100', '40']);
  const c2 = credit('25');
  svc.voidPurchase('vendor_credit', c2.id, { reason: 'issued in error' });
  assert.equal(gl('2000'), '100');
  assert.equal(credit('5').label, 'VC-0003');
  healthy(svc);
});

test('applications and refunds cannot exceed what is available, and a vendor credit number cannot repeat', () => {
  const { svc, bill, credit, pay, vendor, vendor2, acct } = setup();
  const b = bill('100');
  const other = bill('100', { vendor: vendor2.id });
  const c = credit('40', { ref: 'CN-1' });
  const dep = pay('30');
  const ap = (src: 'vendor_credit' | 'prepayment', id: string, billId: string, amount: string, date = '2026-05-20') => code(() => svc.applyPurchaseCredit(src, id, { billId, amount, date }));
  assert.equal(ap('vendor_credit', c.id, b.id, '40.01'), 'amount_too_large');
  assert.equal(ap('vendor_credit', c.id, other.id, '10'), 'wrong_vendor');
  assert.equal(ap('vendor_credit', c.id, b.id, '10', '2026-05-01'), 'date_before_document');
  assert.equal(ap('prepayment', dep.id, b.id, '30.01'), 'amount_too_large');
  assert.equal(ap('vendor_credit', c.id, b.id, '40'), 'no error');
  assert.equal(ap('vendor_credit', c.id, b.id, '0.01'), 'amount_too_large');
  const refund = (kind: 'prepayment' | 'vendor_credit', id: string, amount: string, vendorId = vendor.id) =>
    code(() => svc.createVendorRefund({ vendorId, date: '2026-05-25', sourceKind: kind, sourceId: id, amount, accountId: acct('1000'), method: 'cash' }));
  assert.equal(refund('prepayment', dep.id, '30.01'), 'amount_too_large');
  assert.equal(refund('prepayment', dep.id, '10', vendor2.id), 'validation_failed');
  assert.equal(refund('vendor_credit', c.id, '1'), 'amount_too_large');
  assert.equal(refund('prepayment', dep.id, '30'), 'no error');
  assert.equal(code(() => credit('5', { ref: 'CN-1' })), 'duplicate_vendor_ref');
  healthy(svc);
});

// ================================================================= aging, reversals, roles

test('aging buckets by how late, and the report proves it ties to the ledger', () => {
  const { svc, bill, pay, credit, vendor, vendor2 } = setup('2026-06-30');
  bill('100', { date: '2026-06-20' });                 // due 07-20: not yet due
  bill('200', { date: '2026-05-20' });                 // due 06-19: 11 days late
  bill('300', { date: '2026-04-15' });                 // due 05-15: 46 days late
  bill('400', { date: '2026-03-20' });                 // due 04-19: 72 days late
  bill('500', { date: '2026-01-01' });                 // due 01-31: 150 days late
  const b = bill('50', { date: '2026-05-01', vendor: vendor2.id });
  pay('20', [{ billId: b.id, amount: '20' }], { vendor: vendor2.id, date: '2026-05-05' });
  credit('25', { vendor: vendor.id, date: '2026-06-01' });
  pay('15', [], { vendor: vendor.id, date: '2026-06-02' });
  const a = svc.apAging();
  const row = (n: string) => a.vendors.find((v) => v.vendorName === n)!;
  assert.deepEqual([row('Parts Co').current, row('Parts Co').days1to30, row('Parts Co').days31to60, row('Parts Co').days61to90, row('Parts Co').over90], ['100', '200', '300', '400', '500']);
  assert.deepEqual([row('Parts Co').owed, row('Parts Co').vendorCreditCredit, row('Parts Co').prepayments, row('Cloud Inc').days31to60], ['1500', '25', '15', '30']);
  assert.equal(a.totals.owed, '1530');
  assert.deepEqual([a.reconciliation.payablesAgrees, a.reconciliation.prepaymentsAgree, a.reconciliation.payablesLedger], [true, true, '1505']);
  healthy(svc);
});

test('document entries cannot be reversed by hand', () => {
  const { svc, bill, pay } = setup();
  const b = bill('100');
  const p = pay('100', [{ billId: b.id, amount: '100' }]);
  for (const id of [b.entryId!, p.entryId!]) {
    assert.equal(svc.checkReversal(id).ok, false);
    assert.equal(code(() => svc.reverseEntry(id)), 'document_entry');
    assert.equal(code(() => svc.reverseAndReenter(id)), 'document_entry');
  }
  const v = svc.voidPurchase('bill_payment', p.id, { reason: 'bounced' }) as any;
  assert.equal(code(() => svc.reverseEntry(v.voidEntryId)), 'document_entry');
});

test('roles: viewers read, bookkeepers and owners do the purchase work', () => {
  const { svc, bill, vendor, line, acct } = setup();
  secureOwner(svc);
  const bk = svc.createUser({ username: 'bea', name: 'Bea', role: 'bookkeeper', password: 'a long enough passphrase' });
  secureOwner(svc);
  const vw = svc.createUser({ username: 'vic', name: 'Vic', role: 'viewer', password: 'a long enough passphrase' });
  const b = bill('10');
  const ops: [string, () => unknown][] = [
    ['create vendor', () => svc.createVendor({ name: 'R' + Math.random() })],
    ['create bill', () => svc.createBillDraft({ vendorId: vendor.id, billDate: '2026-05-01', vendorRef: 'R' + Math.random(), lines: [line('1')] })],
    ['record payment', () => svc.recordBillPayment({ vendorId: vendor.id, date: '2026-05-10', method: 'cash', accountId: acct('1000'), amount: '1', allocations: [] })],
    ['void bill', () => svc.voidPurchase('bill', b.id, { reason: 'test only' })],
  ];
  for (const [name, fn] of ops) {
    assert.equal(svc.as(vw.id, () => code(fn)), 'forbidden', `viewer: ${name}`);
    assert.notEqual(svc.as(bk.id, () => code(fn)), 'forbidden', `bookkeeper: ${name}`);
  }
  assert.ok(svc.as(vw.id, () => svc.listBills()).length > 0);
  healthy(svc);
});

// ================================================================= settings, upgrade path

test('lowering the decimal places is refused while an open payable is finer than the new setting', () => {
  const { svc, db, bill, pay } = setup();
  svc.updateSettings({ ...svc.getSettings(), amountDecimals: 4, unitDecimals: 4 });
  const b = bill('10.0001');
  const attempt = () => svc.updateSettings({ ...svc.getSettings(), amountDecimals: 2 });
  assert.equal(code(attempt), 'amounts_in_progress');
  assert.throws(() => db.prepare('UPDATE company_settings SET amount_decimals = 2 WHERE id = 1').run(), /finer than that/);
  pay('10.0001', [{ billId: b.id, amount: '10.0001' }]);
  assert.equal(code(attempt), 'no error');
  healthy(svc);
});

test('a company that already uses sales upgrades cleanly and starts using purchases', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-up8-'));
  t.after(() => removeDir(dir));
  const path = join(dir, 'v7.books');
  const old = new Database(path);
  for (let i = 0; i < 7; i++) old.exec(MIGRATIONS[i]);
  old.exec('PRAGMA user_version = 7');
  old.close();
  const first = openDb(path); // migrates 7 -> 8 with a backup
  const svc = createService(first);
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const cust = svc.createCustomer({ name: 'Old customer' });
  svc.postInvoice(svc.createInvoiceDraft({ customerId: cust.id, issueDate: '2026-05-01', lines: [{ description: 'x', quantity: '1', unitPrice: '50', revenueAccountId: acct('4000'), taxRateId: null }] }).id);
  first.close();
  const again = openDb(path);
  const s2 = createService(again);
  assert.ok(s2.getSettings().payablesAccountId);
  const v = s2.createVendor({ name: 'First vendor' });
  const bl = s2.postBill(s2.createBillDraft({ vendorId: v.id, billDate: '2026-05-02', vendorRef: 'A1', lines: [{ description: 'x', quantity: '1', unitPrice: '10', accountId: s2.listAccounts().find((a) => a.code === '6100')!.id }] }).id);
  assert.equal(bl.label, 'BILL-0001');
  healthy(s2);
  again.close();
});

// ================================================================= the web API

async function start(t: { after: (f: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'books-httpp-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Http Purchases Co' });
  const server = createServer(createApp(ws, { withoutSecret: true, devLog: true }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); });
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, path: string, body?: unknown, token?: string) => {
    const res = await fetch(`https://127.0.0.1:${port}${path}`, {
      method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };
  return { call };
}

test('HTTP: a whole purchase cycle through the API, and viewers are kept out of changes', async (t) => {
  const { call } = await start(t);
  const accounts = (await call('GET', '/api/accounts')).json as any[];
  const id = (c: string) => accounts.find((a) => a.code === c).id;
  const v = (await call('POST', '/api/vendors', { name: 'HTTP Vendor', termsDays: 14 })).json;
  const body = { vendorId: v.id, billDate: '2026-05-01', vendorRef: 'H-1', lines: [{ description: 'Hosting', quantity: '12', unitPrice: '25', accountId: id('6200') }] };
  const preview = (await call('POST', '/api/bills/preview', body)).json;
  assert.deepEqual([preview.valid, preview.total, preview.dueDate], [true, '300', '2026-05-15']);
  const draft = (await call('POST', '/api/bills', body)).json;
  assert.equal((await call('POST', '/api/bills', body)).status, 409); // the same vendor number twice
  const posted = (await call('POST', `/api/bills/${draft.id}/post`)).json;
  assert.deepEqual([posted.label, posted.balance], ['BILL-0001', '300']);
  const sugg = (await call('POST', '/api/bill-payments/suggest', { vendorId: v.id, amount: '350' })).json;
  assert.deepEqual([sugg.allocations[0].amount, sugg.unapplied], ['300', '50']);
  const pay = { vendorId: v.id, date: '2026-05-10', method: 'transfer', accountId: id('1000'), amount: '350', allocations: sugg.allocations.map((a: any) => ({ billId: a.billId, amount: a.amount })) };
  assert.equal((await call('POST', '/api/bill-payments/preview', pay)).json.unapplied, '50');
  const rec = (await call('POST', '/api/bill-payments', pay)).json;
  assert.deepEqual([rec.label, rec.remainder], ['BPAY-0001', '50']);
  assert.equal((await call('POST', `/api/bills/${posted.id}/void-check`, {})).json.ok, false);
  assert.equal((await call('POST', `/api/bill-payments/${rec.id}/void-check`, {})).json.ok, true);
  const aging = (await call('GET', '/api/reports/ap-aging')).json;
  assert.deepEqual([aging.reconciliation.payablesAgrees, aging.reconciliation.prepaymentsAgree, aging.totals.prepayments], [true, true, '50']);
  assert.equal((await call('GET', '/api/books/check')).json.ok, true);
  assert.equal((await call('POST', `/api/bill-payments/${rec.id}/void`, { reason: 'wrong vendor' })).json.status, 'voided');
  assert.equal((await call('POST', `/api/bills/${posted.id}/void`, { reason: 'wrong vendor' })).json.status, 'voided');
  assert.equal((await call('GET', `/api/vendors/${v.id}`)).json.owed, '0');
  const bad = await call('POST', '/api/bills', { ...body, vendorRef: 'H-2', lines: [{ ...body.lines[0], quantity: '0' }] });
  assert.equal(bad.status, 422);
  assert.ok(bad.json.error.issues.some((i: any) => i.path === 'lines.0.quantity'));
  assert.equal((await call('GET', '/api/bills/nope')).status, 404);
  // viewers
  await call('POST', '/api/users/user-owner/password', { newPassword: 'another long passphrase' });
  await call('PUT', '/api/session/auto-sign-in', { userId: null });
  const ownerTok = (await call('POST', '/api/session/login', { username: 'owner', password: 'another long passphrase' })).json.token;
  await call('POST', '/api/users', { username: 'vic', name: 'Vic', role: 'viewer', password: 'a long enough passphrase' }, ownerTok);
  const vic = (await call('POST', '/api/session/login', { username: 'vic', password: 'a long enough passphrase' })).json.token;
  assert.equal((await call('GET', '/api/bills', undefined, vic)).status, 200);
  assert.equal((await call('GET', '/api/reports/ap-aging', undefined, vic)).status, 200);
  for (const [m, p, b] of [['POST', '/api/vendors', { name: 'X' }], ['POST', '/api/bills', {}], ['POST', '/api/bill-payments', {}], ['POST', '/api/vendor-refunds', {}], ['DELETE', `/api/vendors/${v.id}`, undefined]] as const)
    assert.equal((await call(m, p, b, vic)).status, 403, `${m} ${p}`);
});

// ================================================================= random activity, purchases and sales together

function prng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

for (const [seed, places] of [[31, 2], [32, 0], [33, 4], [34, 6], [35, 3]] as const) {
  test(`random purchase and sales activity keeps every balance honest (seed ${seed}, ${places} decimals)`, () => {
    const { svc, db, line, acct, vendor, vendor2 } = setup('2026-12-01');
    svc.updateSettings({ ...svc.getSettings(), amountDecimals: places, unitDecimals: 6 });
    const customer = svc.createCustomer({ name: 'Random customer' });
    const rnd = prng(seed * 6007);
    const pick = <T,>(xs: T[]) => xs[Math.floor(rnd() * xs.length)];
    const money = () => { const w = 1 + Math.floor(rnd() * 400); return places === 0 ? String(w) : `${w}.${Array.from({ length: places }, () => Math.floor(rnd() * 10)).join('')}`; };
    const vendors = [vendor.id, vendor2.id];
    const dates = () => `2026-${pick(['05', '06', '07', '08'])}-${String(1 + Math.floor(rnd() * 27)).padStart(2, '0')}`;
    const live = { bills: [] as string[], credits: [] as string[], payments: [] as string[] };
    const tryIt = (fn: () => unknown) => { try { return fn(); } catch (e: any) { if (!(e?.status >= 400 && e.status < 500)) throw e; return undefined; } };
    let n = 0;
    for (let step = 0; step < 100; step++) {
      const op = rnd();
      const vendorId = pick(vendors);
      if (op < 0.22) {
        const lines = Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => line(money(), { qty: pick(['1', '2', '0.5']), account: pick(['6000', '6100', '1500']) }));
        const d = svc.createBillDraft({ vendorId, billDate: dates(), vendorRef: `R-${++n}`, lines });
        const p = tryIt(() => svc.postBill(d.id)) as any;
        if (p) live.bills.push(p.id); else svc.deleteBillDraft(d.id);
      } else if (op < 0.38) {
        const amount = money();
        const alloc = svc.suggestBillAllocations(vendorId, amount).allocations.map((a) => ({ billId: a.billId, amount: a.amount }));
        const p = tryIt(() => svc.recordBillPayment({ vendorId, date: dates(), method: 'check', accountId: acct('1000'), amount, allocations: rnd() < 0.7 ? alloc : [] })) as any;
        if (p) live.payments.push(p.id);
      } else if (op < 0.48) {
        const c = tryIt(() => svc.postVendorCredit(svc.createVendorCreditDraft({ vendorId, date: dates(), vendorRef: `C-${++n}`, lines: [line(money())] }).id)) as any;
        if (c) live.credits.push(c.id);
      } else if (op < 0.58 && live.credits.length) {
        const id = pick(live.credits);
        const o = tryIt(() => svc.purchaseApplyOptions('vendor_credit', id)) as any;
        if (o?.bills.length) tryIt(() => svc.applyPurchaseCredit('vendor_credit', id, { billId: o.bills[0].billId, amount: o.bills[0].suggested, date: '2026-09-01' }));
      } else if (op < 0.68 && live.payments.length) {
        const id = pick(live.payments);
        const o = tryIt(() => svc.purchaseApplyOptions('prepayment', id)) as any;
        if (o?.bills.length && o.remainder !== '0') tryIt(() => svc.applyPurchaseCredit('prepayment', id, { billId: o.bills[0].billId, amount: o.bills[0].suggested, date: '2026-09-02' }));
      } else if (op < 0.74 && live.payments.length) {
        const p = svc.getBillPayment(pick(live.payments)) as any;
        if (p.remainder !== '0' && p.status === 'posted') tryIt(() => svc.createVendorRefund({ vendorId: p.vendorId, date: '2026-09-04', sourceKind: 'prepayment', sourceId: p.id, amount: p.remainder, accountId: acct('1000'), method: 'check' }));
      } else if (op < 0.84) {
        const kind = pick(['bill', 'bill_payment', 'vendor_credit'] as const);
        const id = pick(kind === 'bill' ? live.bills : kind === 'bill_payment' ? live.payments : live.credits.length ? live.credits : ['none']);
        const check = tryIt(() => svc.checkPurchaseVoid(kind, id, { date: '2026-09-05' })) as any;
        if (check) {
          const res = tryIt(() => svc.voidPurchase(kind, id, { date: '2026-09-05', reason: 'random void' }));
          assert.equal(!!res, check.ok, `checkPurchaseVoid and voidPurchase disagreed for ${kind}`);
        }
      } else if (op < 0.92 && live.bills.length) {
        const a = (svc.getBill(pick(live.bills)) as any).applications.find((x: any) => x.canUnapply);
        if (a) { const c = svc.checkPurchaseUnapply(a.id, { date: '2026-09-06' }); const r = tryIt(() => svc.unapplyPurchase(a.id, { date: '2026-09-06', reason: 'random unapply' })); assert.equal(!!r, c.ok); }
      } else {
        // sales activity in between: the two sides must never disturb each other
        const inv = tryIt(() => svc.postInvoice(svc.createInvoiceDraft({ customerId: customer.id, issueDate: dates(), lines: [{ description: 'x', quantity: '1', unitPrice: money(), revenueAccountId: acct('4000'), taxRateId: null }] }).id)) as any;
        if (inv && rnd() < 0.5) tryIt(() => svc.recordPayment({ customerId: customer.id, date: '2026-09-07', method: 'cash', accountId: acct('1000'), amount: inv.total, allocations: [{ invoiceId: inv.id, amount: inv.total }] }));
      }
      if (step % 20 === 0) healthy(svc);
    }
    healthy(svc);
    const agg = svc.apAging();
    assert.equal(agg.reconciliation.payablesAgrees, true);
    assert.equal(agg.reconciliation.prepaymentsAgree, true);
    assert.equal(svc.arAging().reconciliation.receivablesAgrees, true);
    assert.equal(svc.trialBalance().balanced, true);
    assert.equal(Number((db.prepare('SELECT COUNT(*) n FROM bill_balances WHERE balance < 0').get() as any).n), 0);
  });
}
void ({} as Db);
