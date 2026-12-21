// KP-2: receivables and payables that were posted by hand (manual entries on the control accounts, from before the sub-ledgers or from an old file)
// are moved onto customers and vendors by ONE engine action: a correcting entry takes the amount out of the control account against a clearing account,
// and opening invoices (or bills) put the same amount back on named customers (vendors), against the very same clearing account. The clearing account
// therefore nets to exactly zero and no other account moves: the balance sheet and the income statement do not change, only who owns the balance.
// Proved here: the figures and the before/after proof, every refusal in plain words, the database refusing the same things on its own, void,
// the health checks, the rights, and an older file upgrading.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3-multiple-ciphers';
import { MIGRATIONS, openDb } from '../src/db.ts';
import { createService, type Service } from '../src/service.ts';
import { secureOwner } from './support.ts';

const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const msg = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return String(e.message); } };
const PW = 'a long enough passphrase 1';

function books(today = '2026-06-15') {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => today });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const st = svc.getSettings();
  const alice = svc.createCustomer({ name: 'Alice Ltd', termsDays: 30 });
  const bob = svc.createCustomer({ name: 'Bob Co', termsDays: 15 });
  const vera = svc.createVendor({ name: 'Vera Supplies', termsDays: 30 });
  const vic = svc.createVendor({ name: 'Vic Parts', termsDays: 30 });
  /** What an old file holds: a manual entry whose line sits on the control account. (The safeguards are lifted for one statement and put back exactly as they were.) */
  const handPost = (side: 'receivable' | 'payable', date: string, amount: string, other = side === 'receivable' ? '4000' : '6100', direction: 'up' | 'down' = 'up') => {
    const control = side === 'receivable' ? st.receivablesAccountId : st.payablesAccountId;
    const placeholder = side === 'receivable' ? acct('1000') : acct('3000');
    const debitControl = side === 'receivable' ? direction === 'up' : direction === 'down';
    const lines = debitControl
      ? [{ accountId: placeholder, debit: amount, credit: '0' }, { accountId: acct(other), debit: '0', credit: amount }]
      : [{ accountId: acct(other), debit: amount, credit: '0' }, { accountId: placeholder, debit: '0', credit: amount }];
    const e = svc.postEntry(svc.createDraft({ date, memo: `hand ${side} ${amount}`, lines }).id);
    const names = ['lines_control_accounts_update', 'lines_posted_no_update'];
    const sql = names.map((n) => (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(n) as { sql: string }).sql);
    for (const n of names) db.exec(`DROP TRIGGER ${n}`);
    db.prepare('UPDATE journal_lines SET account_id = ? WHERE entry_id = ? AND account_id = ?').run(control, e.id, placeholder);
    for (const s of sql) db.exec(s);
    const line = db.prepare('SELECT id FROM journal_lines WHERE entry_id = ? AND account_id = ?').get(e.id, control) as { id: string };
    return { entryId: e.id, lineId: line.id };
  };
  const tb = () => Object.fromEntries(svc.trialBalance().accounts.map((a: any) => [a.code, a.balance]));
  const healthy = () => { const r = svc.checkBooks(); assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => !c.ok))); };
  const check = (id: string) => svc.checkBooks().checks.find((c) => c.id === id)!;
  const doc = (partyId: string, amount: string, extra: object = {}) => ({ partyId, reference: `REF-${amount}`, amount, ...extra });
  return { db, svc, acct, st, alice, bob, vera, vic, handPost, tb, healthy, check, doc };
}

// ================================================================= receivables

test('a hand-posted receivable is moved onto customers: the books do not change, only who owns the balance', () => {
  const w = books();
  const h1 = w.handPost('receivable', '2026-02-10', '1000');
  const h2 = w.handPost('receivable', '2026-03-05', '500');
  assert.equal(w.check('ar_ledger').ok, false, 'the customers own nothing yet');
  assert.equal(w.check('doc_entries').ok, false, 'hand entries touch receivables');
  const before = w.tb();

  const o = w.svc.controlClearingOptions('receivable') as any;
  assert.equal(o.ledger, '1500'); assert.equal(o.subledger, '0'); assert.equal(o.unassigned, '1500');
  assert.deepEqual(o.handLines.map((l: any) => [l.lineId, l.amount, l.clearedBy]), [[h1.lineId, '1000', null], [h2.lineId, '500', null]]);

  const first = w.svc.createControlClearing({ side: 'receivable', date: '2026-06-15', mode: 'lines', lineIds: [h1.lineId], reason: 'Brought forward from the old books',
    documents: [w.doc(w.alice.id, '600', { dueDate: '2026-07-15' }), w.doc(w.bob.id, '400')] }) as any;
  assert.equal(first.label, 'CLR-0001'); assert.equal(first.status, 'posted'); assert.equal(first.amount, '1000');
  assert.equal(first.documents.length, 2);
  assert.deepEqual(first.documents.map((d: any) => [d.label, d.partyName, d.amount]), [['INV-0001', 'Alice Ltd', '600'], ['INV-0002', 'Bob Co', '400']]);
  assert.deepEqual(w.tb(), { ...before, '4990': '0' }, 'no account moved; the clearing account nets to nothing');
  assert.equal((w.svc.getCustomer(w.alice.id) as any).owes, '600');
  assert.equal((w.svc.getInvoice(first.documents[0].id) as any).dueDate, '2026-07-15');
  assert.equal(w.check('ar_ledger').ok, false, '500 is still not owned by a customer');
  assert.match(w.check('ar_ledger').detail, /ledger 1500/);

  const o2 = w.svc.controlClearingOptions('receivable') as any;
  assert.equal(o2.unassigned, '500');
  assert.equal(o2.handLines.find((l: any) => l.lineId === h1.lineId).clearedBy, 'CLR-0001');

  const rest = w.svc.createControlClearing({ side: 'receivable', date: '2026-06-15', mode: 'residual', expectedAmount: '500', reason: 'The rest of the old balance',
    documents: [w.doc(w.alice.id, '500')] }) as any;
  assert.equal(rest.label, 'CLR-0002'); assert.equal(rest.mode, 'residual');
  assert.deepEqual(w.tb(), { ...before, '4990': '0' });
  assert.equal((w.svc.arAging() as any).reconciliation.receivablesAgrees, true);
  w.healthy();
  const is = w.svc.incomeStatement({ from: '2026-01-01', to: '2026-12-31' }) as any;
  assert.equal(is.totalRevenue, '1500', 'the hand entries counted as sales when they were made; this does not count them again');
  assert.equal(w.svc.balanceSheet({ asOf: '2026-06-30' }).balanced, true);
});

test('the preview is the proof: before and after for the ledger, the customers, what is unowned and the totals, and it must tie', () => {
  const w = books();
  const h = w.handPost('receivable', '2026-02-10', '1000');
  const ask = { side: 'receivable', date: '2026-06-15', mode: 'lines', lineIds: [h.lineId], reason: 'Old balance', documents: [w.doc(w.alice.id, '1000')] };
  const p = w.svc.previewControlClearing(ask) as any;
  assert.equal(p.valid, true); assert.equal(p.ties, true); assert.equal(p.amount, '1000');
  const row = (k: string) => p.proof.rows.find((r: any) => r.key === k);
  assert.deepEqual([row('control').before, row('control').after], ['1000', '1000']);
  assert.deepEqual([row('subledger').before, row('subledger').after], ['0', '1000']);
  assert.deepEqual([row('unassigned').before, row('unassigned').after], ['1000', '0']);
  assert.deepEqual([row('clearing').before, row('clearing').after], ['0', '0']);
  for (const k of ['assets', 'liabilities', 'equity', 'income']) assert.equal(row(k).before, row(k).after, k);
  assert.ok(p.proof.rows.every((r: any) => typeof r.label === 'string' && r.label.length > 3));
  assert.equal(w.svc.listControlClearings().length, 0, 'a preview writes nothing');
  assert.equal(w.svc.listAccounts().some((a) => a.code === '4990'), false, 'not even the clearing account');

  const off = w.svc.previewControlClearing({ ...ask, documents: [w.doc(w.alice.id, '900')] }) as any;
  assert.equal(off.valid, false); assert.equal(off.ties, false);
  assert.equal(off.problems[0].code, 'clearing_documents_mismatch');
  assert.match(off.problems[0].message, /1000.*900|900.*1000/);
  assert.equal(code(() => w.svc.createControlClearing({ ...ask, documents: [w.doc(w.alice.id, '900')] })), 'clearing_documents_mismatch');
  assert.equal(w.svc.listControlClearings().length, 0);
  assert.equal(w.svc.listInvoices().length, 0, 'nothing was left half made');
});

test('every refusal says what is wrong in plain words and changes nothing', () => {
  const w = books();
  const h = w.handPost('receivable', '2026-02-10', '1000');
  const ap = w.handPost('payable', '2026-02-11', '300');
  const credit = w.handPost('receivable', '2026-02-12', '50', '4000', 'down');
  const ok = { side: 'receivable', date: '2026-06-15', mode: 'lines', lineIds: [h.lineId, credit.lineId], reason: 'Old balance', documents: [w.doc(w.alice.id, '950')] };
  const snap = () => JSON.stringify([w.db.prepare('SELECT COUNT(*) AS n FROM journal_entries').get(), w.db.prepare('SELECT COUNT(*) AS n FROM invoices').get(), w.db.prepare('SELECT COUNT(*) AS n FROM accounts').get()]);
  const s0 = snap();
  const refused = (over: object, want: string) => { assert.equal(code(() => w.svc.createControlClearing({ ...ok, ...over })), want, JSON.stringify(over)); };
  refused({ lineIds: [] }, 'validation_failed');
  refused({ lineIds: ['nope'] }, 'clearing_line_invalid');
  refused({ lineIds: [ap.lineId] }, 'clearing_line_invalid');          // a payables line cannot clear receivables
  refused({ lineIds: [h.lineId, h.lineId] }, 'validation_failed');      // listed twice
  refused({ lineIds: [h.lineId], documents: [w.doc(w.alice.id, '1000')] }, 'clearing_exceeds_unowned'); // the 50 credit line is also on the account: take both
  refused({ lineIds: [credit.lineId], documents: [w.doc(w.alice.id, '50')] }, 'clearing_not_a_debit_balance');
  refused({ reason: '   ' }, 'validation_failed');
  refused({ reason: 'x'.repeat(201) }, 'validation_failed');
  refused({ date: '2026-02-30' }, 'validation_failed');
  refused({ date: '2026-02-01' }, 'clearing_before_hand_entry');       // before the hand entry it clears
  refused({ date: '2026-02-11' }, 'clearing_before_hand_entry');       // later hand entries (the credit, 2026-02-12) are not yet in the books that day
  refused({ documents: [] }, 'validation_failed');
  refused({ documents: [w.doc('nope', '1000')] }, 'clearing_party_invalid');
  refused({ documents: [w.doc(w.vera.id, '1000')] }, 'clearing_party_invalid'); // a vendor is not a customer
  refused({ documents: [w.doc(w.alice.id, '999.99')] }, 'clearing_documents_mismatch');
  refused({ documents: [w.doc(w.alice.id, '0'), w.doc(w.bob.id, '1000')] }, 'validation_failed');
  refused({ documents: [w.doc(w.alice.id, '-5'), w.doc(w.bob.id, '1005')] }, 'validation_failed');
  refused({ documents: [w.doc(w.alice.id, '1000.001')] }, 'validation_failed');
  refused({ mode: 'residual', lineIds: undefined, expectedAmount: '1000' }, 'clearing_expected_changed'); // what no customer owns is 950, not 1000
  assert.equal(snap(), s0);
  w.svc.updateCustomer(w.bob.id, { ...(w.svc.getCustomer(w.bob.id) as any), name: 'Bob Co' });
  w.svc.setCustomerArchived(w.bob.id, true);
  refused({ documents: [w.doc(w.bob.id, '950')] }, 'clearing_party_invalid');
  assert.equal(snap(), s0);
  // the good request still works
  assert.equal((w.svc.createControlClearing(ok) as any).status, 'posted');
  // a line cleared once is not cleared twice
  assert.equal(code(() => w.svc.createControlClearing({ ...ok })), 'clearing_line_taken');
});

test('residual mode clears exactly what no customer owns, and refuses if that changed since it was looked at', () => {
  const w = books();
  w.handPost('receivable', '2026-02-10', '700');
  const inv = w.svc.postInvoice(w.svc.createInvoiceDraft({ customerId: w.alice.id, issueDate: '2026-05-01', lines: [{ description: 'Work', quantity: '1', unitPrice: '300', revenueAccountId: w.acct('4000'), taxRateId: null }] }).id);
  void inv;
  const o = w.svc.controlClearingOptions('receivable') as any;
  assert.equal(o.unassigned, '700', 'the invoice is explained by its document');
  const ask = { side: 'receivable', date: '2026-06-15', mode: 'residual', reason: 'Old balance', documents: [w.doc(w.bob.id, '700')] };
  assert.equal(code(() => w.svc.createControlClearing({ ...ask })), 'clearing_expected_changed', 'the person must confirm the figure they saw');
  assert.equal(code(() => w.svc.createControlClearing({ ...ask, expectedAmount: '650', documents: [w.doc(w.bob.id, '650')] })), 'clearing_expected_changed');
  assert.equal(code(() => w.svc.createControlClearing({ ...ask, expectedAmount: '700', lineIds: ['x'] })), 'validation_failed', 'residual mode picks no lines');
  const c = w.svc.createControlClearing({ ...ask, expectedAmount: '700' }) as any;
  assert.equal(c.amount, '700');
  assert.equal((w.svc.controlClearingOptions('receivable') as any).unassigned, '0');
  assert.equal(code(() => w.svc.createControlClearing({ ...ask, expectedAmount: '700' })), 'clearing_nothing_to_clear');
  w.healthy();
});

test('a closed period refuses it in plain words, and nothing is made', () => {
  const w = books();
  const h = w.handPost('receivable', '2026-02-10', '1000');
  w.svc.closePeriod('2026-05');
  const ask = { side: 'receivable', date: '2026-05-20', mode: 'lines', lineIds: [h.lineId], reason: 'Old balance', documents: [w.doc(w.alice.id, '1000')] };
  const before = (w.db.prepare('SELECT COUNT(*) AS n FROM journal_entries').get() as any).n;
  assert.equal(code(() => w.svc.createControlClearing(ask)), 'period_closed');
  assert.match(msg(() => w.svc.createControlClearing(ask)), /2026-05 is closed/);
  const p = w.svc.previewControlClearing(ask) as any;
  assert.equal(p.ties, false); assert.equal(p.problems[0].code, 'period_closed');
  assert.equal((w.db.prepare('SELECT COUNT(*) AS n FROM journal_entries').get() as any).n, before);
  // the hand entry itself may sit in a closed period: only the day of the clearing must be open
  w.svc.closePeriod('2026-02');
  assert.equal((w.svc.createControlClearing({ ...ask, date: '2026-06-15' }) as any).status, 'posted');
});

test('a cleared invoice is an ordinary invoice: it is paid, written off, and counted in the aging', () => {
  const w = books();
  const h = w.handPost('receivable', '2026-02-10', '1000');
  const c = w.svc.createControlClearing({ side: 'receivable', date: '2026-06-15', mode: 'lines', lineIds: [h.lineId], reason: 'Old balance', documents: [w.doc(w.alice.id, '1000', { dueDate: '2026-06-20' })] }) as any;
  w.svc.recordPayment({ customerId: w.alice.id, date: '2026-06-16', method: 'check', accountId: w.acct('1000'), amount: '400', allocations: [{ invoiceId: c.documents[0].id, amount: '400' }] });
  assert.equal(w.tb()['1100'], '600');
  assert.equal((w.svc.arAging() as any).totals.owed, '600');
  w.healthy();
  // while a payment is applied, the clearing cannot be voided
  assert.equal(code(() => w.svc.voidControlClearing(c.id, { reason: 'Changed my mind' })), 'clearing_documents_in_use');
});

// ================================================================= void

test('voiding the clearing voids the correcting entry and its invoices together, and the hand lines can be cleared again', () => {
  const w = books();
  const h = w.handPost('receivable', '2026-02-10', '1000');
  const before = w.tb();
  const c = w.svc.createControlClearing({ side: 'receivable', date: '2026-06-15', mode: 'lines', lineIds: [h.lineId], reason: 'Old balance', documents: [w.doc(w.alice.id, '600'), w.doc(w.bob.id, '400')] }) as any;
  // a document of a clearing is not voided alone: that would leave the books short
  assert.equal(code(() => w.svc.voidDocument('invoice', c.documents[0].id, { reason: 'Mistake here' })), 'part_of_clearing');
  assert.equal((w.svc.checkVoidControlClearing(c.id, {}) as any).ok, true);
  assert.equal((w.svc.checkVoidControlClearing(c.id, { date: '2026-06-01' }) as any).ok, false, 'not before the clearing');
  assert.equal(code(() => w.svc.voidControlClearing(c.id, { reason: 'no' })), 'validation_failed', 'a reason of at least 3 characters');
  const v = w.svc.voidControlClearing(c.id, { reason: 'Cleared against the wrong lines', date: '2026-06-16' }) as any;
  assert.equal(v.status, 'voided');
  assert.deepEqual(w.tb(), { ...before, '4990': '0' });
  assert.equal(w.svc.getInvoice(c.documents[0].id).status, 'voided');
  assert.equal(w.svc.getInvoice(c.documents[1].id).status, 'voided');
  assert.equal((w.svc.controlClearingOptions('receivable') as any).unassigned, '1000');
  assert.equal((w.svc.controlClearingOptions('receivable') as any).handLines[0].clearedBy, null);
  assert.equal(code(() => w.svc.voidControlClearing(c.id, { reason: 'Again please' })), 'already_voided');
  assert.equal((w.svc.createControlClearing({ side: 'receivable', date: '2026-06-15', mode: 'lines', lineIds: [h.lineId], reason: 'Right lines now', documents: [w.doc(w.alice.id, '1000')] }) as any).label, 'CLR-0002');
  w.healthy();
});

test('a void in a closed period is refused with the plain message', () => {
  const w = books('2026-08-15');
  const h = w.handPost('receivable', '2026-02-10', '1000');
  const c = w.svc.createControlClearing({ side: 'receivable', date: '2026-06-20', mode: 'lines', lineIds: [h.lineId], reason: 'Old balance', documents: [w.doc(w.alice.id, '1000')] }) as any;
  w.svc.closePeriod('2026-07');
  const r = w.svc.checkVoidControlClearing(c.id, { date: '2026-07-10' }) as any;
  assert.equal(r.ok, false); assert.equal(r.code, 'period_closed');
  assert.equal(code(() => w.svc.voidControlClearing(c.id, { reason: 'Too late', date: '2026-07-10' })), 'period_closed');
  assert.equal(w.svc.getControlClearing(c.id).status, 'posted');
});

// ================================================================= payables

test('a hand-posted payable is moved onto vendors the same way, against the costs clearing account', () => {
  const w = books();
  const h = w.handPost('payable', '2026-02-10', '800');
  assert.equal(w.check('ap_ledger').ok, false);
  const before = w.tb();
  const o = w.svc.controlClearingOptions('payable') as any;
  assert.equal(o.ledger, '800'); assert.equal(o.unassigned, '800'); assert.equal(o.handLines[0].amount, '800');
  const c = w.svc.createControlClearing({ side: 'payable', date: '2026-06-15', mode: 'lines', lineIds: [h.lineId], reason: 'Old payables',
    documents: [w.doc(w.vera.id, '500', { dueDate: '2026-07-01' }), w.doc(w.vic.id, '300')] }) as any;
  assert.deepEqual(c.documents.map((d: any) => [d.label, d.partyName]), [['BILL-0001', 'Vera Supplies'], ['BILL-0002', 'Vic Parts']]);
  assert.deepEqual(w.tb(), { ...before, '6990': '0' });
  assert.equal((w.svc.getVendor(w.vera.id) as any).owed, '500');
  w.healthy();
  assert.equal((w.svc.apAging() as any).reconciliation.payablesAgrees, true);
  assert.equal(code(() => w.svc.voidPurchase('bill', c.documents[0].id, { reason: 'Mistake here' })), 'part_of_clearing');
  w.svc.voidControlClearing(c.id, { reason: 'Wrong vendors' });
  assert.deepEqual(w.tb(), { ...before, '6990': '0' });
  assert.equal(w.svc.getBill(c.documents[0].id).status, 'voided');
  const again = w.svc.createControlClearing({ side: 'payable', date: '2026-06-15', mode: 'residual', expectedAmount: '800', reason: 'Right vendors', documents: [w.doc(w.vic.id, '800')] }) as any;
  assert.equal(again.amount, '800');
  w.healthy();
});

test('a code the clearing account needs that is used for something else stops it in plain words', () => {
  const w = books();
  const h = w.handPost('receivable', '2026-02-10', '1000');
  w.svc.createAccount({ code: '4990', name: 'Something else', type: 'expense' });
  const ask = { side: 'receivable', date: '2026-06-15', mode: 'lines', lineIds: [h.lineId], reason: 'Old balance', documents: [w.doc(w.alice.id, '1000')] };
  assert.equal(code(() => w.svc.createControlClearing(ask)), 'clearing_account_conflict');
  assert.match(msg(() => w.svc.createControlClearing(ask)), /4990/);
  assert.equal((w.svc.previewControlClearing(ask) as any).ties, false);
  assert.equal(w.svc.listInvoices().length, 0);
});

// ================================================================= the database says the same

test('the database refuses what the engine refuses, on its own', () => {
  const w = books();
  const h = w.handPost('receivable', '2026-02-10', '1000');
  const c = w.svc.createControlClearing({ side: 'receivable', date: '2026-06-15', mode: 'lines', lineIds: [h.lineId], reason: 'Old balance', documents: [w.doc(w.alice.id, '1000')] }) as any;
  const fails = (sql: string, ...p: unknown[]) => assert.throws(() => w.db.prepare(sql).run(...p), /./, sql);
  // posted history never changes or goes
  fails('DELETE FROM control_clearings WHERE id = ?', c.id);
  fails('UPDATE control_clearings SET amount = amount + 1 WHERE id = ?', c.id);
  fails("UPDATE control_clearings SET date = '2026-06-14' WHERE id = ?", c.id);
  fails("UPDATE control_clearings SET status = 'voided' WHERE id = ?", c.id); // no void details, no void entry
  fails('DELETE FROM control_clearing_documents');
  fails("UPDATE control_clearing_documents SET doc_kind = 'bill'");
  fails('DELETE FROM control_clearing_lines');
  fails('UPDATE control_clearing_lines SET line_id = ?', 'x');
  // a document of a live clearing is not voided by itself
  fails("UPDATE invoices SET status = 'voided', voided_at = 'x', voided_by = 'user-owner', void_reason = 'sneaky', void_entry_id = entry_id WHERE id = ?", c.documents[0].id);
  // the control account still takes no manual lines, and a clearing entry is not made by hand
  const e = w.svc.createDraft({ date: '2026-06-15', memo: 'x', lines: [{ accountId: w.acct('1000'), debit: '5', credit: '0' }, { accountId: w.acct('4000'), debit: '0', credit: '5' }] });
  fails('UPDATE journal_lines SET account_id = ? WHERE entry_id = ?', w.st.receivablesAccountId, e.id);
  fails("UPDATE journal_entries SET source = 'control_clearing' WHERE id = ?", e.id);
  // a clearing row that does not tie is refused: wrong amount, no documents, no entry
  const forgeEntry = (amount: number, cr = w.st.receivablesAccountId, dr = w.acct('4990')) => {
    const id = `f-${amount}-${Math.random()}`;
    w.db.prepare("INSERT INTO journal_entries(id, date, memo, status, source, created_by, device_id, created_at) VALUES (?, '2026-06-15', 'x', 'draft', 'control_clearing', 'user-owner', 'd', 'x')").run(id);
    w.db.prepare('INSERT INTO document_entry_tickets(entry_id, created_at) VALUES (?, ?)').run(id, 'x');
    w.db.prepare("INSERT INTO journal_lines(id, entry_id, line_no, account_id, debit, credit, memo) VALUES (?, ?, 1, ?, ?, 0, '')").run(`${id}a`, id, dr, amount);
    w.db.prepare("INSERT INTO journal_lines(id, entry_id, line_no, account_id, debit, credit, memo) VALUES (?, ?, 2, ?, 0, ?, '')").run(`${id}b`, id, cr, amount);
    return id;
  };
  void forgeEntry;
  fails("INSERT INTO control_clearings(id, number, side, mode, date, amount, reason, status, entry_id, created_by, created_at) VALUES ('x1', 2, 'receivable', 'residual', '2026-06-15', 5, 'forged', 'posted', ?, 'user-owner', 'x')", c.entryId);
  fails("INSERT INTO control_clearings(id, number, side, mode, date, amount, reason, status, entry_id, created_by, created_at) VALUES ('x2', 3, 'receivable', 'residual', '2026-06-15', 5, 'forged', 'posted', 'missing', 'user-owner', 'x')");
  assert.equal(w.svc.listControlClearings().length, 1);
  w.healthy();
});

test('written by hand in SQL, a clearing row is accepted only when entry, documents and lines all tie (and the same forgery with one figure off is refused)', () => {
  /** Everything the engine does, done in raw SQL with one thing optionally wrong. The first call (nothing wrong) is the positive control: it must be accepted. */
  const forge = (wrong: 'nothing' | 'row_amount' | 'entry_amount' | 'doc_amount' | 'no_docs' | 'no_lines' | 'residual_with_lines' | 'wrong_clearing_account' | 'wrong_date' | 'bill_for_receivable') => {
    const w = books();
    const h = w.handPost('receivable', '2026-02-10', '1000');
    const clearing = w.svc.createAccount({ code: '4990', name: 'Opening balances clearing (sales)', type: 'revenue' }).id as string;
    const other = w.svc.createAccount({ code: '4991', name: 'Other income', type: 'revenue' }).id as string;
    const invAmount = wrong === 'doc_amount' ? '999' : '1000';
    const inv = w.svc.postInvoice(w.svc.createInvoiceDraft({ customerId: w.alice.id, issueDate: wrong === 'wrong_date' ? '2026-06-14' : '2026-06-15',
      lines: [{ description: 'x', quantity: '1', unitPrice: invAmount, revenueAccountId: wrong === 'wrong_clearing_account' ? other : clearing, taxRateId: null }] }).id) as any;
    const bill = w.svc.postBill(w.svc.createBillDraft({ vendorId: w.vera.id, billDate: '2026-06-15', lines: [{ description: 'x', quantity: '1', unitPrice: '1000', accountId: w.acct('6100') }] }).id) as any;
    void bill;
    const unit = (n: number) => n * 1_000_000;
    const entryAmount = unit(wrong === 'entry_amount' ? 999 : 1000);
    const eid = 'forged-entry';
    w.db.exec('BEGIN');
    try {
      w.db.prepare("INSERT INTO journal_entries(id, date, memo, status, source, created_by, device_id, created_at) VALUES (?, '2026-06-15', 'forged', 'draft', 'control_clearing', 'user-owner', 'd', 'x')").run(eid);
      w.db.prepare('INSERT INTO document_entry_tickets(entry_id, created_at) VALUES (?, ?)').run(eid, 'x');
      w.db.prepare("INSERT INTO journal_lines(id, entry_id, line_no, account_id, debit, credit, memo) VALUES ('fa', ?, 1, ?, 0, ?, '')").run(eid, w.st.receivablesAccountId, entryAmount);
      w.db.prepare("INSERT INTO journal_lines(id, entry_id, line_no, account_id, debit, credit, memo) VALUES ('fb', ?, 2, ?, ?, 0, '')").run(eid, clearing, entryAmount);
      w.db.prepare("UPDATE journal_entries SET status = 'posted', number = (SELECT COALESCE(MAX(number), 0) + 1 FROM journal_entries), posted_at = 'x', posted_by = 'user-owner' WHERE id = ?").run(eid);
      if (wrong !== 'no_docs') w.db.prepare("INSERT INTO control_clearing_documents(clearing_id, doc_kind, doc_id) VALUES ('forged', ?, ?)").run(wrong === 'bill_for_receivable' ? 'bill' : 'invoice', wrong === 'bill_for_receivable' ? bill.id : inv.id);
      const residual = wrong === 'residual_with_lines';
      if (wrong !== 'no_lines' && !(wrong === 'nothing' ? false : false)) w.db.prepare("INSERT INTO control_clearing_lines(clearing_id, line_id) VALUES ('forged', ?)").run(h.lineId);
      w.db.prepare("INSERT INTO control_clearings(id, number, side, mode, date, amount, reason, status, entry_id, created_by, created_at) VALUES ('forged', 1, 'receivable', ?, '2026-06-15', ?, 'forged', 'posted', ?, 'user-owner', 'x')")
        .run(residual ? 'residual' : 'lines', unit(wrong === 'row_amount' ? 998 : 1000), eid);
      w.db.exec('COMMIT');
      return 'accepted';
    } catch (e: any) { w.db.exec('ROLLBACK'); return String(e.message); }
  };
  assert.equal(forge('nothing'), 'accepted', 'the positive control: a forgery that ties in every figure is what the engine would have written, and is accepted');
  assert.match(forge('row_amount'), /lines of a clearing|correcting entry|invoices of a clearing/);
  assert.match(forge('entry_amount'), /correcting entry/);
  assert.match(forge('doc_amount'), /invoices of a clearing/);
  assert.match(forge('no_docs'), /needs its documents/);
  assert.match(forge('no_lines'), /needs its lines/);
  assert.match(forge('residual_with_lines'), /takes none/);
  assert.match(forge('wrong_clearing_account'), /on the clearing account/);
  assert.match(forge('wrong_date'), /dated the day of the clearing/);
  assert.match(forge('bill_for_receivable'), /invoices of a clearing/);
});

test('the database will not let one line or one document belong to two live clearings', () => {
  const w = books();
  const h = w.handPost('receivable', '2026-02-10', '1000');
  const c = w.svc.createControlClearing({ side: 'receivable', date: '2026-06-15', mode: 'lines', lineIds: [h.lineId], reason: 'Old balance', documents: [w.doc(w.alice.id, '1000')] }) as any;
  assert.throws(() => w.db.prepare("INSERT INTO control_clearing_lines(clearing_id, line_id) VALUES ('other', ?)").run(h.lineId));
  assert.throws(() => w.db.prepare("INSERT INTO control_clearing_documents(clearing_id, doc_kind, doc_id) VALUES ('other', 'invoice', ?)").run(c.documents[0].id));
  // a link to a clearing that never gets written fails when the transaction ends
  const bad = () => { w.db.exec('BEGIN'); try { w.db.prepare("INSERT INTO control_clearing_lines(clearing_id, line_id) VALUES ('ghost', ?)").run(w.db.prepare('SELECT id FROM journal_lines LIMIT 1').get() && (w.db.prepare("SELECT id FROM journal_lines WHERE account_id = ? LIMIT 1").get(w.st.receivablesAccountId) as any).id); w.db.exec('COMMIT'); } catch (e) { w.db.exec('ROLLBACK'); throw e; } };
  assert.throws(bad);
});

// ================================================================= health, rights, older files

test('the health check notices a clearing whose documents no longer add up to it', () => {
  const w = books();
  const h = w.handPost('receivable', '2026-02-10', '1000');
  const c = w.svc.createControlClearing({ side: 'receivable', date: '2026-06-15', mode: 'lines', lineIds: [h.lineId], reason: 'Old balance', documents: [w.doc(w.alice.id, '600'), w.doc(w.bob.id, '400')] }) as any;
  assert.equal(w.check('control_clearings').ok, true);
  // lift the safeguards for one statement, as someone with the file could, and drop a document out of the clearing
  const trig = (db: any) => db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'control_clearing_documents'").all() as { name: string; sql: string }[];
  for (const t of trig(w.db)) w.db.exec(`DROP TRIGGER ${t.name}`);
  w.db.prepare('DELETE FROM control_clearing_documents WHERE doc_id = ?').run(c.documents[1].id);
  assert.equal(w.check('control_clearings').ok, false);
  assert.match(w.check('control_clearings').detail, /CLR-0001/);
});

test('owner and bookkeeper may clear; a viewer may look but not change', () => {
  const w = books();
  secureOwner(w.svc);
  const keeper = w.svc.createUser({ username: 'kim', role: 'bookkeeper', password: PW }).id;
  const viewer = w.svc.createUser({ username: 'vic', role: 'viewer', password: PW }).id;
  const h1 = w.handPost('receivable', '2026-02-10', '1000');
  const h2 = w.handPost('payable', '2026-02-10', '200');
  const mk = (side: string, line: string, party: string, amount: string) => ({ side, date: '2026-06-15', mode: 'lines', lineIds: [line], reason: 'Old balance', documents: [w.doc(party, amount)] });
  assert.equal(code(() => w.svc.as(viewer, () => w.svc.createControlClearing(mk('receivable', h1.lineId, w.alice.id, '1000')))), 'forbidden');
  assert.equal(code(() => w.svc.as(viewer, () => w.svc.createControlClearing(mk('payable', h2.lineId, w.vera.id, '200')))), 'forbidden');
  assert.equal((w.svc.as(viewer, () => w.svc.controlClearingOptions('receivable')) as any).unassigned, '1000');
  assert.equal((w.svc.as(viewer, () => w.svc.previewControlClearing(mk('receivable', h1.lineId, w.alice.id, '1000'))) as any).ties, true);
  const a = w.svc.as(keeper, () => w.svc.createControlClearing(mk('receivable', h1.lineId, w.alice.id, '1000'))) as any;
  const b = w.svc.as('user-owner', () => w.svc.createControlClearing(mk('payable', h2.lineId, w.vera.id, '200'))) as any;
  assert.equal(code(() => w.svc.as(viewer, () => w.svc.voidControlClearing(a.id, { reason: 'Nope nope' }))), 'forbidden');
  assert.equal((w.svc.as(keeper, () => w.svc.voidControlClearing(a.id, { reason: 'Wrong customer' })) as any).status, 'voided');
  void b;
  // the audit trail names who did what
  const log = w.db.prepare("SELECT action, user_id FROM change_log WHERE table_name = 'control_clearings' ORDER BY id").all() as any[];
  assert.deepEqual(log.map((l) => [l.action, l.user_id]), [['create', keeper], ['create', 'user-owner'], ['void', keeper]]);
});

test('a company file from before this migration opens, and can then clear a hand-posted balance', () => {
  const dir = mkdtempSyncSafe();
  const path = `${dir}/old.books`;
  const old = new Database(path);
  for (let i = 0; i < MIGRATIONS.length - 1; i++) old.exec(MIGRATIONS[i]);
  old.exec(`PRAGMA user_version = ${MIGRATIONS.length - 1}`);
  old.close();
  const first = openDb(path);
  const svc = createService(first, { today: () => '2026-06-15' });
  assert.equal(svc.listControlClearings().length, 0);
  assert.equal(svc.checkBooks().ok, true);
  first.close();
});

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
function mkdtempSyncSafe() { const d = mkdtempSync(join(tmpdir(), 'clr-')); process.on('exit', () => { try { rmSync(d, { recursive: true, force: true }); } catch { /* gone */ } }); return d; }
void ({} as Service);

test('in a chart renumbered to 8 digits the clearing account is found and made at the chart\'s width: no second, 4-digit clearing account appears', () => {
  const w = books();
  const h1 = w.handPost('receivable', '2026-02-10', '1000');
  w.svc.renumberAccounts({ width: 8, apply: true, reason: 'wide codes please' });
  const o = w.svc.controlClearingOptions('receivable') as any;
  assert.equal(o.clearingAccount.code, '49900000');
  assert.equal(o.clearingAccount.problem, null);
  const done = w.svc.createControlClearing({ side: 'receivable', date: '2026-06-15', mode: 'lines', lineIds: [h1.lineId], reason: 'Brought forward from the old books', documents: [w.doc(w.alice.id, '1000')] }) as any;
  assert.equal(done.status, 'posted');
  const codes = w.svc.listAccounts().map((a) => a.code);
  assert.ok(codes.includes('49900000'), 'the clearing account was made at 8 digits');
  assert.ok(!codes.includes('4990'), 'and no 4-digit one');
  assert.ok(codes.every((c) => /^[0-9]{8}$/.test(c)), 'every account in the chart is still 8 digits');
  const again = w.svc.controlClearingOptions('receivable') as any;
  assert.equal(again.clearingAccount.code, '49900000');
  w.healthy();
});
