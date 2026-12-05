// Attacks on the purchase tables, straight at the database, going around the engine completely.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService, type Service } from '../src/service.ts';

const healthy = (svc: Service) => {
  const r = svc.checkBooks();
  assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => !c.ok)));
};

/** A company with one of everything posted, and a snapshot of every purchase table to compare against afterwards. */
function world() {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => '2026-06-15' });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const vendor = svc.createVendor({ name: 'Victim Supplies' });
  const line = (amount: string) => ({ description: 'x', quantity: '1', unitPrice: amount, accountId: acct('6100') });
  const b1 = svc.postBill(svc.createBillDraft({ vendorId: vendor.id, billDate: '2026-05-01', vendorRef: 'W-1', lines: [line('100')] }).id);
  const b2 = svc.postBill(svc.createBillDraft({ vendorId: vendor.id, billDate: '2026-05-02', vendorRef: 'W-2', lines: [line('50')] }).id);
  const pay = svc.recordBillPayment({ vendorId: vendor.id, date: '2026-05-10', method: 'check', accountId: acct('1000'), amount: '150', allocations: [{ billId: b1.id, amount: '100' }] });
  const vc = svc.postVendorCredit(svc.createVendorCreditDraft({ vendorId: vendor.id, date: '2026-05-11', vendorRef: 'CN-1', lines: [line('20')] }).id);
  svc.applyPurchaseCredit('vendor_credit', vc.id, { billId: b2.id, amount: '10', date: '2026-05-12' });
  svc.applyPurchaseCredit('prepayment', pay.id, { billId: b2.id, amount: '20', date: '2026-05-13' });
  svc.createVendorRefund({ vendorId: vendor.id, date: '2026-05-14', sourceKind: 'prepayment', sourceId: pay.id, amount: '5', accountId: acct('1000'), method: 'cash' });
  const tables = ['vendors', 'bills', 'bill_lines', 'vendor_credits', 'vendor_credit_lines', 'bill_payments', 'bill_applications', 'vendor_refunds', 'journal_entries', 'journal_lines'];
  const snapshot = () => Object.fromEntries(tables.map((t) => [t, JSON.stringify(db.prepare(`SELECT * FROM ${t} ORDER BY id`).all())]));
  return { db, svc, acct, vendor, b1, b2, pay, vc, snapshot };
}

test('delete, replace and update are refused on every table that holds posted purchase history', () => {
  const w = world();
  const before = w.snapshot();
  const attempts: [string, string][] = [];
  for (const t of ['vendors', 'bills', 'bill_lines', 'vendor_credits', 'vendor_credit_lines', 'bill_payments', 'bill_applications', 'vendor_refunds', 'journal_entries', 'journal_lines'])
    attempts.push([`delete from ${t}`, `DELETE FROM ${t}`]);
  const replaceOne = (t: string, set: string) => {
    const cols = (w.db.prepare(`PRAGMA table_info(${t})`).all() as any[]).map((c) => c.name);
    const [col, val] = set.split('=').map((x) => x.trim());
    attempts.push([`replace a row in ${t} (${set})`, `INSERT OR REPLACE INTO ${t}(${cols.join(', ')}) SELECT ${cols.map((c) => (c === col ? val : c)).join(', ')} FROM ${t} LIMIT 1`]);
  };
  replaceOne('vendors', 'archived = 1'); replaceOne('vendors', "name = 'Hacked'");
  replaceOne('bills', 'total = 1'); replaceOne('bills', "status = 'voided'"); replaceOne('bill_lines', 'net = 1');
  replaceOne('vendor_credits', 'total = 1'); replaceOne('vendor_credit_lines', 'net = 1');
  replaceOne('bill_payments', 'amount = 1'); replaceOne('bill_applications', 'amount = 1'); replaceOne('vendor_refunds', 'amount = 1');
  for (const [t, c] of [['bills', 'total'], ['bills', 'status'], ['bills', 'number'], ['bills', 'vendor_ref'], ['bill_lines', 'net'], ['bill_lines', 'account_id'], ['vendor_credits', 'total'], ['vendor_credit_lines', 'net'],
    ['bill_payments', 'amount'], ['bill_payments', 'account_id'], ['bill_payments', 'date'], ['bill_applications', 'amount'], ['bill_applications', 'bill_id'], ['vendor_refunds', 'amount'], ['vendor_refunds', 'account_id']] as const)
    attempts.push([`update ${t}.${c}`, `UPDATE ${t} SET ${c} = ${c === 'status' ? "'voided'" : c === 'account_id' || c === 'bill_id' ? `(SELECT id FROM accounts WHERE code = '6000')` : c === 'date' ? "'2026-01-01'" : c === 'vendor_ref' ? "'changed'" : c + ' + 1'}`]);
  // accounts that the payables settings point at cannot be rewritten by replacing them
  const s = w.svc.getSettings();
  for (const [what, id, type, nb] of [['payables', s.payablesAccountId, 'revenue', 'credit'], ['vendor prepayments', s.prepaymentsAccountId, 'liability', 'credit']] as const)
    attempts.push([`replace the ${what} account with another kind`, `INSERT OR REPLACE INTO accounts(id, code, name, type, normal_balance, archived, created_at) SELECT id, code, name, '${type}', '${nb}', 1, created_at FROM accounts WHERE id = '${id}'`]);
  const holes: string[] = [];
  for (const [label, sql] of attempts) { try { w.db.prepare(sql).run(); holes.push(label); } catch { /* refused: good */ } }
  assert.deepEqual(holes, [], `these were NOT refused: ${holes.join('; ')}`);
  assert.deepEqual(w.snapshot(), before, 'no table changed');
  healthy(w.svc);
});

test('nothing can be slipped past the checks by editing a draft afterwards', () => {
  const w = world();
  const d = w.svc.createBillDraft({ vendorId: w.vendor.id, billDate: '2026-05-20', vendorRef: 'D-1', lines: [{ description: 'x', quantity: '1', unitPrice: '10', accountId: w.acct('6100') }] });
  const s = w.svc.getSettings();
  assert.throws(() => w.db.prepare('UPDATE bill_lines SET account_id = ? WHERE bill_id = ?').run(w.acct('4000'), d.id), /expense or asset account/);
  assert.throws(() => w.db.prepare('UPDATE bill_lines SET account_id = ? WHERE bill_id = ?').run(s.receivablesAccountId, d.id), /expense or asset account/);
  assert.throws(() => w.db.prepare('UPDATE bill_lines SET account_id = ? WHERE bill_id = ?').run(s.prepaymentsAccountId, d.id), /expense or asset account/);
  assert.throws(() => w.db.prepare("UPDATE bill_lines SET description = '' WHERE bill_id = ?").run(d.id), /description/);
  assert.throws(() => w.db.prepare("UPDATE bills SET bill_date = '2026-02-30' WHERE id = ?").run(d.id), /real date/);
  assert.throws(() => w.db.prepare('UPDATE bills SET memo = ? WHERE id = ?').run('x'.repeat(501), d.id), /memo/);
  assert.throws(() => w.db.prepare('UPDATE bills SET number = 9 WHERE id = ?').run(d.id), /no number/);
  w.db.prepare("INSERT INTO bill_payments(id, vendor_id, date, method, account_id, amount, status, created_by, created_at) VALUES ('dp', ?, '2026-05-10', 'cash', ?, 1000000, 'draft', 'user-owner', 'now')").run(w.vendor.id, w.acct('1000'));
  assert.throws(() => w.db.prepare("UPDATE bill_payments SET account_id = ? WHERE id = 'dp'").run(w.acct('6100')), /bank or cash/);
  assert.throws(() => w.db.prepare("UPDATE bill_payments SET account_id = ? WHERE id = 'dp'").run(s.prepaymentsAccountId), /bank or cash/);
  assert.throws(() => w.db.prepare("UPDATE bill_payments SET date = '2026-13-45' WHERE id = 'dp'").run(), /real date/);
  // a manual journal entry cannot be re-pointed at payables or relabelled as a purchase document
  const e = w.svc.createDraft({ date: '2026-05-01', memo: 'm', lines: [{ accountId: w.acct('1000'), debit: '5', credit: '0' }, { accountId: w.acct('4000'), debit: '0', credit: '5' }] });
  assert.throws(() => w.db.prepare('UPDATE journal_lines SET account_id = ? WHERE entry_id = ? AND debit > 0').run(s.payablesAccountId, e.id), /maintained by sales and purchase documents/);
  assert.throws(() => w.db.prepare("UPDATE journal_entries SET source = 'bill' WHERE id = ?").run(e.id), /cannot change/);
});

test('a bill needs a posted, matching journal entry, and the vendor number is unique, at the database level', () => {
  const w = world();
  const mk = (ref: string) => w.svc.createBillDraft({ vendorId: w.vendor.id, billDate: '2026-05-21', vendorRef: ref, lines: [{ description: 'x', quantity: '1', unitPrice: '10', accountId: w.acct('6100') }] });
  const d = mk('U-1');
  // an ordinary manual entry is not a bill entry
  const manual = w.svc.postEntry(w.svc.createDraft({ date: '2026-05-21', memo: 'x', lines: [{ accountId: w.acct('1000'), debit: '10', credit: '0' }, { accountId: w.acct('4000'), debit: '0', credit: '10' }] }).id);
  assert.throws(() => w.db.prepare("UPDATE bills SET status = 'posted', number = 3, entry_id = ?, posted_at = 'now', posted_by = 'user-owner' WHERE id = ?").run(manual.id, d.id), /own posted journal entry|does not match/);
  // the same vendor number twice, straight into the table
  assert.throws(() => w.db.prepare("INSERT INTO bills(id, vendor_id, bill_date, due_date, vendor_ref, status, amount_decimals, created_by, created_at) VALUES ('dup', ?, '2026-05-22', '2026-06-21', 'u-1', 'draft', 2, 'user-owner', 'now')").run(w.vendor.id), /UNIQUE/);
  // an application cannot be dated before the credit or payment it comes from
  assert.throws(() => w.db.prepare("INSERT INTO bill_applications(id, kind, source_id, bill_id, amount, date, status, created_by, created_at) VALUES ('early', 'vendor_credit', ?, ?, 1, '2026-05-02', 'active', 'user-owner', 'now')").run(w.vc.id, w.b2.id), /before the payment or vendor credit|nothing can be applied/);
});

test('the sales side gained the same rule: an application cannot predate its credit memo or payment', () => {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => '2026-06-15' });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const cust = svc.createCustomer({ name: 'Early Customer' });
  const inv = svc.postInvoice(svc.createInvoiceDraft({ customerId: cust.id, issueDate: '2026-05-01', lines: [{ description: 'x', quantity: '1', unitPrice: '100', revenueAccountId: acct('4000'), taxRateId: null }] }).id);
  const cm = svc.postCreditMemo(svc.createCreditMemoDraft({ customerId: cust.id, date: '2026-05-20', lines: [{ description: 'x', quantity: '1', unitPrice: '30', revenueAccountId: acct('4000'), taxRateId: null }] }).id);
  assert.throws(() => db.prepare("INSERT INTO applications(id, kind, source_id, invoice_id, amount, date, status, created_by, created_at) VALUES ('e1', 'credit_memo', ?, ?, 10, '2026-05-10', 'active', 'user-owner', 'now')").run(cm.id, inv.id), /before the payment or credit memo/);
  void healthy;
});

test('the health check lists the new purchase safeguards and notices when one is removed', () => {
  const w = world();
  healthy(w.svc);
  w.db.exec('DROP TRIGGER bills_frozen; DROP TRIGGER bill_lines_draft_only_update');
  w.db.prepare('UPDATE bill_lines SET net = net + 10000 WHERE bill_id = ?').run(w.b1.id);
  const r = w.svc.checkBooks();
  assert.equal(r.ok, false);
  assert.equal(r.checks.find((c) => c.id === 'purchase_math')!.ok, false);
  assert.equal(r.checks.find((c) => c.id === 'safeguards')!.ok, false);
});

test('the health check notices payables that no longer agree with the vendors', () => {
  const w = world();
  w.db.exec('DROP TRIGGER lines_control_accounts_update; DROP TRIGGER lines_posted_no_update');
  const e = w.svc.postEntry(w.svc.createDraft({ date: '2026-05-25', memo: 'sneaky', lines: [{ accountId: w.acct('6100'), debit: '5', credit: '0' }, { accountId: w.acct('4000'), debit: '0', credit: '5' }] }).id);
  w.db.prepare('UPDATE journal_lines SET account_id = ? WHERE entry_id = ? AND credit > 0').run(w.svc.getSettings().payablesAccountId, e.id);
  const r = w.svc.checkBooks();
  assert.equal(r.checks.find((c) => c.id === 'ap_ledger')!.ok, false);
  assert.equal(r.checks.find((c) => c.id === 'purchase_entries')!.ok, false);
});
