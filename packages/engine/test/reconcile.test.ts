// KP-12 part B: bank reconciliation. A person ticks ledger lines of a bank or cash account against a statement's ending balance and may finish only
// when the difference is exactly zero. Proved in the engine (plain-language refusals), in the database on its own, in the health check, and over HTTP.
// Synthetic data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDb } from '../src/db.ts';
import { createService, type Service } from '../src/service.ts';
import { createWorkspace } from '../src/workspace.ts';
import { createApp } from '../src/server.ts';
import { removeDir } from './remove-dir.ts';
import { createServer, fetch } from './secure.ts';
import { secureOwner } from './support.ts';

process.env.BOOKS_NO_AI = '1';
const PW = 'a long enough passphrase';
const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const msg = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return String(e.message) + (e.issues ?? []).map((i: any) => ` [${i.path}: ${i.message}]`).join(''); } };
const healthy = (svc: Service) => { const r = svc.checkBooks(); assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => !c.ok))); };

function setup() {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => '2026-06-30' });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const bank = acct('1000');
  /** A posted entry moving `amount` into (positive) or out of (negative) the bank account against another account. */
  const move = (date: string, amount: number, memo = 'move', other = amount > 0 ? '3000' : '6700') => {
    const abs = String(Math.abs(amount));
    const d = svc.createDraft({ date, memo, lines: [{ accountId: bank, debit: amount > 0 ? abs : '0', credit: amount > 0 ? '0' : abs }, { accountId: acct(other), debit: amount > 0 ? '0' : abs, credit: amount > 0 ? abs : '0' }] }) as any;
    svc.postEntry(d.id);
    const e = svc.loadEntry(d.id) as any;
    return { entryId: d.id as string, number: e.number as number, lineId: e.lines.find((l: any) => l.accountId === bank).id as string };
  };
  return { db, svc, acct, bank, move };
}
const detail = (svc: Service, id: string) => svc.getReconciliation(id);
const lineOfEntry = (d: any, entryId: string) => d.lines.find((l: any) => l.entryId === entryId);

// ================================================================= the standard flow

test('a reconciliation is started, lines are ticked, the difference follows, and it can be finished only at exactly zero', () => {
  const { svc, bank, move } = setup();
  const dep = move('2026-05-02', 1000, 'Opening deposit');
  const pay = move('2026-05-09', -80.5, 'Fuel');
  const fee = move('2026-05-20', -12, 'Bank fee');
  const late = move('2026-06-03', -5, 'After the statement');
  const r = svc.startReconciliation({ accountId: bank, statementDate: '2026-05-31', endingBalance: '907.50' });
  assert.equal(r.status, 'in_progress');
  assert.equal(r.openingBalance, '0', 'the first one starts from zero when no figure is stated');
  assert.equal(r.openingEntered, true);
  assert.deepEqual(r.lines.map((l) => l.entryId), [dep.entryId, pay.entryId, fee.entryId], 'only posted lines of the account on or before the date are listed');
  assert.equal(r.difference, '907.5');
  assert.equal(r.canFinish, false);
  let d = svc.setReconciliationCleared(r.id, { lineIds: [dep.lineId, pay.lineId], cleared: true });
  assert.equal(d.difference, '-12', 'ending - (opening + cleared) = 907.5 - 919.5');
  assert.deepEqual([d.totals.clearedCount, d.totals.cleared, d.totals.unclearedCount, d.totals.uncleared], [2, '919.5', 1, '-12']);
  assert.equal(code(() => svc.finishReconciliation(r.id)), 'difference_not_zero');
  assert.match(msg(() => svc.finishReconciliation(r.id)), /difference is -?[\d.]+/);
  d = svc.setReconciliationCleared(r.id, { lineIds: [fee.lineId], cleared: true });
  assert.equal(d.difference, '0');
  assert.equal(d.canFinish, true);
  const done = svc.finishReconciliation(r.id);
  assert.equal(done.status, 'finished');
  assert.ok(done.finishedBy && done.finishedAt);
  assert.equal(done.canUndo, true);
  assert.equal(lineOfEntry(done, late.entryId), undefined, 'a line after the statement date is not part of it');
  healthy(svc);
});

test('the ledger is untouched by reconciling, and closed periods may be reconciled', () => {
  const { svc, db, bank, move } = setup();
  const a = move('2026-04-10', 300, 'April money');
  svc.closePeriod('2026-04');
  const before = (db.prepare('SELECT COUNT(*) AS n, SUM(debit) AS d, SUM(credit) AS c FROM journal_lines').get() as any);
  const entries = (db.prepare('SELECT COUNT(*) AS n FROM journal_entries').get() as any).n;
  const r = svc.startReconciliation({ accountId: bank, statementDate: '2026-04-30', endingBalance: '300' });
  svc.setReconciliationCleared(r.id, { lineIds: [a.lineId], cleared: true });
  svc.finishReconciliation(r.id);
  assert.deepEqual(db.prepare('SELECT COUNT(*) AS n, SUM(debit) AS d, SUM(credit) AS c FROM journal_lines').get(), before);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM journal_entries').get() as any).n, entries);
  healthy(svc);
});

test('only an active bank or cash account can be reconciled; the refusal says how to fix it', () => {
  const { svc, acct } = setup();
  for (const c of ['1100', '1200', '2000', '4000']) {
    const m = msg(() => svc.startReconciliation({ accountId: acct(c), statementDate: '2026-05-31', endingBalance: '0' }));
    assert.match(m, /accountId: .*not a bank or cash account/, c);
  }
  assert.match(msg(() => svc.startReconciliation({ accountId: 'nope', statementDate: '2026-05-31', endingBalance: '0' })), /does not exist/);
});

test('the statement date and ending balance are checked: a future date, a missing figure, too many decimals, junk', () => {
  const { svc, bank } = setup();
  assert.match(msg(() => svc.startReconciliation({ accountId: bank, statementDate: '2026-07-01', endingBalance: '0' })), /in the future/);
  assert.match(msg(() => svc.startReconciliation({ accountId: bank, statementDate: '2026-05-31' })), /Enter the ending balance/);
  assert.match(msg(() => svc.startReconciliation({ accountId: bank, endingBalance: '5' })), /ending date/);
  assert.match(msg(() => svc.startReconciliation({ accountId: bank, statementDate: '2026-05-31', endingBalance: '1.234' })), /decimal place/);
  assert.match(msg(() => svc.startReconciliation({ accountId: bank, statementDate: '2026-05-31', endingBalance: 'abc' })), /endingBalance/);
  assert.match(msg(() => svc.startReconciliation({ accountId: bank, statementDate: '2026-05-31', endingBalance: '99999999999999' })), /too large|Invalid amount/);
  assert.match(msg(() => svc.startReconciliation({ accountId: bank, statementDate: '2026-02-30', endingBalance: '1' })), /real date/);
  assert.equal(svc.listReconciliations().length, 0, 'nothing was stored');
});

test('only one reconciliation is in progress per account; it can be changed or discarded, and a discard is in the change log', () => {
  const { svc, db, bank, move } = setup();
  const a = move('2026-05-02', 100);
  const r = svc.startReconciliation({ accountId: bank, statementDate: '2026-05-31', endingBalance: '100' });
  assert.equal(code(() => svc.startReconciliation({ accountId: bank, statementDate: '2026-06-15', endingBalance: '100' })), 'reconciliation_in_progress');
  svc.setReconciliationCleared(r.id, { lineIds: [a.lineId], cleared: true });
  assert.match(msg(() => svc.updateReconciliation(r.id, { statementDate: '2026-05-01' })), /dated after 2026-05-01/);
  const moved = svc.updateReconciliation(r.id, { endingBalance: '99', statementDate: '2026-05-30' });
  assert.deepEqual([moved.endingBalance, moved.statementDate, moved.difference], ['99', '2026-05-30', '-1']);
  assert.deepEqual(svc.discardReconciliation(r.id), { discarded: true });
  assert.equal(svc.listReconciliations().length, 0);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'reconciliations' AND action = 'discard' AND record_id = ?").get(r.id) as any).n, 1);
  // its line is free again
  const again = svc.startReconciliation({ accountId: bank, statementDate: '2026-05-31', endingBalance: '100' });
  svc.setReconciliationCleared(again.id, { lineIds: [a.lineId], cleared: true });
  healthy(svc);
});

// ================================================================= opening balance and the chain

test('the first reconciliation starts from a stated opening balance; every later one from the last ending balance, and nothing else', () => {
  const { svc, bank, move } = setup();
  const a = move('2026-05-10', 250, 'May receipt');
  const first = svc.startReconciliation({ accountId: bank, statementDate: '2026-05-31', endingBalance: '1250', openingBalance: '1000' });
  assert.equal(first.openingBalance, '1000');
  assert.equal(first.openingEntered, true);
  svc.setReconciliationCleared(first.id, { lineIds: [a.lineId], cleared: true });
  svc.finishReconciliation(first.id);
  const b = move('2026-06-12', -50, 'June payment');
  const d = svc.reconciliationDefaults(bank);
  assert.deepEqual([d.openingBalance, d.openingIsEntered, d.previous?.statementDate, d.previous?.endingBalance], ['1250', false, '2026-05-31', '1250']);
  assert.match(msg(() => svc.startReconciliation({ accountId: bank, statementDate: '2026-06-30', endingBalance: '1200', openingBalance: '1000' })), /openingBalance: .*last reconciliation's ending balance, 1250/);
  assert.match(msg(() => svc.startReconciliation({ accountId: bank, statementDate: '2026-05-31', endingBalance: '1200' })), /must be later/);
  assert.match(msg(() => svc.startReconciliation({ accountId: bank, statementDate: '2026-05-20', endingBalance: '1200' })), /must be later/);
  const second = svc.startReconciliation({ accountId: bank, statementDate: '2026-06-30', endingBalance: '1200', openingBalance: '1250' });
  assert.equal(second.openingBalance, '1250');
  assert.equal(second.openingEntered, false);
  svc.setReconciliationCleared(second.id, { lineIds: [b.lineId], cleared: true });
  assert.equal(svc.finishReconciliation(second.id).status, 'finished');
  healthy(svc);
});

test('a negative (overdrawn) balance reconciles too', () => {
  const { svc, bank, move } = setup();
  const a = move('2026-05-10', -400, 'Overdraft payment');
  const r = svc.startReconciliation({ accountId: bank, statementDate: '2026-05-31', endingBalance: '-400' });
  svc.setReconciliationCleared(r.id, { lineIds: [a.lineId], cleared: true });
  assert.equal(svc.finishReconciliation(r.id).status, 'finished');
});

// ================================================================= a line is cleared once; finished is frozen

test('a line can be cleared in only one reconciliation; ticking is checked line by line and all-or-nothing', () => {
  const { svc, bank, move, acct } = setup();
  const a = move('2026-05-02', 100); const b = move('2026-05-20', 50); const c = move('2026-06-10', 70);
  const r1 = svc.startReconciliation({ accountId: bank, statementDate: '2026-05-31', endingBalance: '100' });
  svc.setReconciliationCleared(r1.id, { lineIds: [a.lineId], cleared: true });
  assert.equal(code(() => svc.setReconciliationCleared(r1.id, { lineIds: [b.lineId, c.lineId], cleared: true })), 'validation_failed', 'the line after the statement date refuses the whole batch');
  assert.equal(detail(svc, r1.id).totals.clearedCount, 1, 'nothing of the refused batch was ticked');
  svc.finishReconciliation(r1.id);
  const r2 = svc.startReconciliation({ accountId: bank, statementDate: '2026-06-30', endingBalance: '220' });
  assert.equal(detail(svc, r2.id).lines.some((l) => l.lineId === a.lineId), false, 'a line cleared earlier is not offered again');
  // a line of another account, a draft entry's line, a made-up id
  const other = svc.createDraft({ date: '2026-05-05', memo: 'x', lines: [{ accountId: acct('6100'), debit: '5', credit: '0' }, { accountId: acct('6200'), debit: '0', credit: '5' }] }) as any;
  svc.postEntry(other.id);
  const otherLine = (svc.loadEntry(other.id) as any).lines[0].id;
  assert.match(msg(() => svc.setReconciliationCleared(r2.id, { lineIds: [otherLine], cleared: true })), /another account/);
  assert.match(msg(() => svc.setReconciliationCleared(r2.id, { lineIds: ['no-such-line'], cleared: true })), /does not exist/);
  const draft = svc.createDraft({ date: '2026-06-11', memo: 'draft', lines: [{ accountId: bank, debit: '9', credit: '0' }, { accountId: acct('3000'), debit: '0', credit: '9' }] }) as any;
  assert.match(msg(() => svc.setReconciliationCleared(r2.id, { lineIds: [(svc.loadEntry(draft.id) as any).lines[0].id], cleared: true })), /not posted/);
  // clearing a line that is cleared in a finished one
  assert.equal(code(() => svc.setReconciliationCleared(r2.id, { lineIds: [a.lineId], cleared: true })), 'already_cleared');
  // unticking something not ticked is quiet; ticking twice is quiet
  svc.setReconciliationCleared(r2.id, { lineIds: [b.lineId, b.lineId, c.lineId], cleared: true });
  svc.setReconciliationCleared(r2.id, { lineIds: [b.lineId], cleared: true });
  svc.setReconciliationCleared(r2.id, { lineIds: [a.lineId], cleared: false });
  assert.equal(detail(svc, r2.id).totals.clearedCount, 2);
  assert.equal(code(() => svc.setReconciliationCleared(r1.id, { lineIds: [b.lineId], cleared: true })), 'not_in_progress', 'a finished reconciliation is frozen');
  assert.equal(code(() => svc.updateReconciliation(r1.id, { endingBalance: '1' })), 'not_in_progress');
  assert.equal(code(() => svc.discardReconciliation(r1.id)), 'not_in_progress');
  assert.equal(code(() => svc.finishReconciliation(r1.id)), 'not_in_progress');
});

test('a finished reconciliation reports its lines as they were, and a line cleared by a later one was outstanding then', () => {
  const { svc, bank, move } = setup();
  const a = move('2026-05-02', 100); const b = move('2026-05-28', -40, 'Check not cashed yet');
  const r1 = svc.startReconciliation({ accountId: bank, statementDate: '2026-05-31', endingBalance: '100' });
  svc.setReconciliationCleared(r1.id, { lineIds: [a.lineId], cleared: true });
  svc.finishReconciliation(r1.id);
  const r2 = svc.startReconciliation({ accountId: bank, statementDate: '2026-06-30', endingBalance: '60' });
  svc.setReconciliationCleared(r2.id, { lineIds: [b.lineId], cleared: true });
  svc.finishReconciliation(r2.id);
  const first = detail(svc, r1.id);
  assert.deepEqual(first.lines.map((l) => [l.entryNumber, l.cleared, l.clearedLater]), [[a.number, true, false], [b.number, false, true]]);
  assert.deepEqual([first.totals.uncleared, first.totals.ledgerBalance], ['-40', '60']);
});

// ================================================================= undo

test('only the latest finished reconciliation can be undone, with a reason, in the change log; its lines are released', () => {
  const { svc, db, bank, move } = setup();
  const a = move('2026-05-02', 100); const b = move('2026-06-10', 20);
  const r1 = svc.startReconciliation({ accountId: bank, statementDate: '2026-05-31', endingBalance: '100' });
  svc.setReconciliationCleared(r1.id, { lineIds: [a.lineId], cleared: true });
  svc.finishReconciliation(r1.id);
  const r2 = svc.startReconciliation({ accountId: bank, statementDate: '2026-06-30', endingBalance: '120' });
  svc.setReconciliationCleared(r2.id, { lineIds: [b.lineId], cleared: true });
  svc.finishReconciliation(r2.id);
  assert.equal(detail(svc, r1.id).canUndo, false);
  assert.equal(code(() => svc.undoReconciliation(r1.id, { reason: 'wrong one' })), 'not_latest');
  assert.equal(code(() => svc.undoReconciliation(r2.id, {})), 'validation_failed');
  assert.equal(code(() => svc.undoReconciliation(r2.id, { reason: '   ' })), 'validation_failed');
  const u = svc.undoReconciliation(r2.id, { reason: 'Typed the wrong ending balance' });
  assert.equal(u.status, 'undone');
  assert.deepEqual([u.undoReason, u.clearedCount], ['Typed the wrong ending balance', null]);
  const log = db.prepare("SELECT detail FROM change_log WHERE table_name = 'reconciliations' AND action = 'undo' AND record_id = ?").all(r2.id) as any[];
  assert.equal(log.length, 1);
  assert.match(log[0].detail, /Typed the wrong ending balance/);
  assert.equal(JSON.parse(log[0].detail).releasedLines, 1);
  assert.equal(code(() => svc.undoReconciliation(r2.id, { reason: 'again' })), 'not_finished');
  // the line is free: a new reconciliation can clear it, with a different ending balance
  const again = svc.startReconciliation({ accountId: bank, statementDate: '2026-06-30', endingBalance: '120' });
  assert.equal(again.openingBalance, '100');
  assert.ok(detail(svc, again.id).lines.some((l) => l.lineId === b.lineId && !l.cleared));
  // while one is in progress, the finished one cannot be undone
  assert.equal(code(() => svc.undoReconciliation(r1.id, { reason: 'x' })), 'reconciliation_in_progress');
  svc.discardReconciliation(again.id);
  svc.undoReconciliation(r1.id, { reason: 'Start over' });
  assert.equal(svc.startReconciliation({ accountId: bank, statementDate: '2026-05-31', endingBalance: '100', openingBalance: '0' }).openingBalance, '0');
  healthy(svc);
});

test('undo is refused while a reconciliation of the account is in progress', () => {
  const { svc, bank, move } = setup();
  const a = move('2026-05-02', 100);
  const r1 = svc.startReconciliation({ accountId: bank, statementDate: '2026-05-31', endingBalance: '100' });
  svc.setReconciliationCleared(r1.id, { lineIds: [a.lineId], cleared: true });
  svc.finishReconciliation(r1.id);
  const r2 = svc.startReconciliation({ accountId: bank, statementDate: '2026-06-30', endingBalance: '100' });
  assert.equal(code(() => svc.undoReconciliation(r1.id, { reason: 'x' })), 'reconciliation_in_progress');
  assert.match(detail(svc, r1.id).undoProblem ?? '', /in progress/);
  svc.discardReconciliation(r2.id);
  assert.equal(svc.undoReconciliation(r1.id, { reason: 'x' }).status, 'undone');
});

// ================================================================= what a cleared line protects

test('a posted entry with a cleared line cannot be reversed or voided until the reconciliation is undone; an uncleared one still can; ticking in progress does not block', () => {
  const { svc, db, bank, move, acct } = setup();
  const a = move('2026-05-02', 100, 'Cleared entry'); const b = move('2026-05-05', 30, 'Not cleared entry');
  const r = svc.startReconciliation({ accountId: bank, statementDate: '2026-05-31', endingBalance: '100' });
  svc.setReconciliationCleared(r.id, { lineIds: [a.lineId], cleared: true });
  // in progress: a reversal is allowed (nothing is final yet)
  svc.reverseEntry(b.entryId);
  svc.finishReconciliation(r.id);
  assert.equal(code(() => svc.reverseEntry(a.entryId)), 'entry_reconciled');
  assert.match(msg(() => svc.reverseEntry(a.entryId)), /cleared in the bank reconciliation to 2026-05-31.*Undo that reconciliation/);
  assert.equal(svc.checkReversal(a.entryId).ok, false);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM journal_entries WHERE reversal_of = ?').get(a.entryId) as any).n, 0, 'nothing was created');
  // a payment cleared against the bank cannot be voided either
  const customer = svc.createCustomer({ name: 'Acme Ltd' });
  const inv = svc.postInvoice(svc.createInvoiceDraft({ customerId: customer.id, issueDate: '2026-06-01', lines: [{ description: 'Work', quantity: '1', unitPrice: '200', revenueAccountId: acct('4000'), taxRateId: null }] }).id) as any;
  const pay = svc.recordPayment({ customerId: customer.id, date: '2026-06-05', method: 'transfer', accountId: bank, amount: '200', allocations: [{ invoiceId: inv.id, amount: '200' }] }) as any;
  const payLine = (db.prepare('SELECT jl.id FROM journal_lines jl WHERE jl.entry_id = ? AND jl.account_id = ?').get(pay.entryId, bank) as any).id;
  const r2 = svc.startReconciliation({ accountId: bank, statementDate: '2026-06-30', endingBalance: '300' });
  svc.setReconciliationCleared(r2.id, { lineIds: [payLine], cleared: true });
  svc.finishReconciliation(r2.id);
  assert.equal(code(() => svc.voidDocument('payment', pay.id, { reason: 'bounced' })), 'entry_reconciled');
  assert.equal((svc.getPayment(pay.id) as any).status, 'posted', 'the payment is untouched');
  // undo it (newest first) and the void works; the reversal then shows up uncleared
  svc.undoReconciliation(r2.id, { reason: 'The payment bounced' });
  svc.voidDocument('payment', pay.id, { reason: 'bounced' });
  healthy(svc);
});

test('the database alone refuses to reverse an entry with a cleared line, however it is inserted', () => {
  const { svc, db, bank, move } = setup();
  const a = move('2026-05-02', 100);
  const r = svc.startReconciliation({ accountId: bank, statementDate: '2026-05-31', endingBalance: '100' });
  svc.setReconciliationCleared(r.id, { lineIds: [a.lineId], cleared: true });
  const insert = () => db.prepare("INSERT INTO journal_entries(id, date, memo, status, reversal_of, source, created_by, device_id, created_at) VALUES ('rev1','2026-06-01','x','draft',?, 'reversal','user-owner','d','2026-06-01T00:00:00Z')").run(a.entryId);
  insert(); // in progress: allowed
  db.prepare("DELETE FROM journal_entries WHERE id = 'rev1'").run();
  svc.finishReconciliation(r.id);
  assert.throws(insert, /undo that reconciliation before reversing or voiding/);
});

// ================================================================= the database on its own

test('the database refuses to bend the rules even for raw SQL', () => {
  const { svc, db, bank, move, acct } = setup();
  const a = move('2026-05-02', 100); const b = move('2026-05-20', 25); const late = move('2026-06-10', 7);
  const r = svc.startReconciliation({ accountId: bank, statementDate: '2026-05-31', endingBalance: '100' });
  const tick = (rid: string, lineId: string, amount: string) => () => db.prepare('INSERT INTO reconciliation_lines(reconciliation_id, line_id, amount) VALUES (?,?,?)').run(rid, lineId, amount);
  assert.throws(tick(r.id, late.lineId, '7000000'), /on or before the statement date/);
  assert.throws(tick(r.id, a.lineId, '1'), /exact amount/);
  assert.throws(tick(r.id, (svc.loadEntry(a.entryId) as any).lines.find((l: any) => l.accountId !== bank).id, '100000000'), /of this account/);
  tick(r.id, a.lineId, '100000000')();
  assert.throws(tick(r.id, a.lineId, '100000000'), /UNIQUE|PRIMARY/);
  assert.throws(() => db.prepare("INSERT INTO reconciliations(id, account_id, statement_date, opening_balance, ending_balance, status, started_by, started_at) VALUES ('x2',?, '2026-06-30', 0, 0, 'in_progress','user-owner','t')").run(bank), /UNIQUE/, 'one in progress per account');
  assert.throws(() => db.prepare("INSERT INTO reconciliations(id, account_id, statement_date, opening_balance, ending_balance, status, started_by, started_at, finished_by, finished_at) VALUES ('x3',?, '2026-06-30', 0, 0, 'finished','user-owner','t','user-owner','t')").run(bank), /starts in progress/);
  // finishing with a difference through raw SQL
  db.prepare('UPDATE reconciliations SET ending_balance = 90000000 WHERE id = ?').run(r.id);
  assert.throws(() => db.prepare("UPDATE reconciliations SET status = 'finished', finished_by = 'user-owner', finished_at = 't' WHERE id = ?").run(r.id), /difference is exactly zero/);
  tick(r.id, b.lineId, '25000000')();
  db.prepare("UPDATE reconciliations SET ending_balance = ? WHERE id = ?").run(125_000_000, r.id);
  db.prepare("UPDATE reconciliations SET status = 'finished', finished_by = 'user-owner', finished_at = 't' WHERE id = ?").run(r.id);
  // frozen
  assert.throws(() => db.prepare('UPDATE reconciliations SET ending_balance = 1 WHERE id = ?').run(r.id), /frozen/);
  assert.throws(() => db.prepare('UPDATE reconciliations SET opening_balance = 1 WHERE id = ?').run(r.id), /never change/);
  assert.throws(() => db.prepare('UPDATE reconciliations SET account_id = ? WHERE id = ?').run(acct('1100'), r.id), /never change/);
  assert.throws(() => db.prepare('DELETE FROM reconciliations WHERE id = ?').run(r.id), /cannot be deleted/);
  assert.throws(() => db.prepare('DELETE FROM reconciliation_lines WHERE reconciliation_id = ?').run(r.id), /frozen/);
  assert.throws(() => db.prepare('UPDATE reconciliation_lines SET amount = 1 WHERE reconciliation_id = ?').run(r.id), /never changes/);
  assert.throws(tick(r.id, late.lineId, '7000000'), /in progress/);
  // undo needs a reason, and releases
  assert.throws(() => db.prepare("UPDATE reconciliations SET status = 'undone', undone_by = 'user-owner', undone_at = 't' WHERE id = ?").run(r.id), /CHECK/);
  db.prepare("UPDATE reconciliations SET status = 'undone', undone_by = 'user-owner', undone_at = 't', undo_reason = 'because' WHERE id = ?").run(r.id);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM reconciliation_lines').get() as any).n, 0, 'the undo released the lines');
  assert.throws(() => db.prepare("UPDATE reconciliations SET status = 'in_progress' WHERE id = ?").run(r.id), /undone/);
});

test('the database keeps the chain: opening equals the last ending, dates move forward, only the latest is undone, a bank account keeps its class', () => {
  const { svc, db, bank, move } = setup();
  const a = move('2026-05-02', 100);
  const r1 = svc.startReconciliation({ accountId: bank, statementDate: '2026-05-31', endingBalance: '100' });
  svc.setReconciliationCleared(r1.id, { lineIds: [a.lineId], cleared: true });
  const raw = (id: string, date: string, opening: number) => () => db.prepare("INSERT INTO reconciliations(id, account_id, statement_date, opening_balance, ending_balance, status, started_by, started_at) VALUES (?,?,?,?,0,'in_progress','user-owner','t')").run(id, bank, date, opening);
  assert.throws(() => svc.setCashFlow(bank, { cashFlow: 'operating' }), /bank reconciliation/);
  svc.finishReconciliation(r1.id);
  assert.throws(raw('z1', '2026-06-30', 5), /opening balance must be the ending balance/);
  assert.throws(raw('z2', '2026-05-31', 100_000_000), /must be after the date of the last finished/);
  raw('z3', '2026-06-30', 100_000_000)();
  assert.throws(() => db.prepare("UPDATE reconciliations SET statement_date = '2026-05-15' WHERE id = 'z3'").run(), /must be after/);
  assert.throws(() => db.prepare("UPDATE reconciliations SET status = 'undone', undone_by = 'user-owner', undone_at = 't', undo_reason = 'r' WHERE id = ?").run(r1.id), /in progress/);
  assert.throws(() => db.prepare("UPDATE accounts SET cash_flow = 'operating' WHERE id = ?").run(bank), /bank reconciliation/);
});

// ================================================================= the health check

test('the health check proves the chain, and notices damage made by bypassing the database rules', () => {
  const { svc, db, bank, move } = setup();
  const a = move('2026-05-02', 100); const b = move('2026-06-10', 20);
  const r1 = svc.startReconciliation({ accountId: bank, statementDate: '2026-05-31', endingBalance: '100' });
  svc.setReconciliationCleared(r1.id, { lineIds: [a.lineId], cleared: true });
  svc.finishReconciliation(r1.id);
  const r2 = svc.startReconciliation({ accountId: bank, statementDate: '2026-06-30', endingBalance: '120' });
  svc.setReconciliationCleared(r2.id, { lineIds: [b.lineId], cleared: true });
  svc.finishReconciliation(r2.id);
  const find = () => svc.checkBooks().checks.find((c) => c.id === 'reconciliations')!;
  assert.deepEqual([find().ok, find().detail], [true, '2 finished reconciliations add up']);
  // an attacker who drops the safeguards and edits a finished figure is caught by the check
  db.exec('DROP TRIGGER reconciliation_update_rules');
  db.prepare('UPDATE reconciliations SET ending_balance = ending_balance + 1000000 WHERE id = ?').run(r1.id);
  assert.equal(find().ok, false);
  assert.match(find().detail, /away from its ending balance/);
  db.prepare('UPDATE reconciliations SET ending_balance = ending_balance - 1000000 WHERE id = ?').run(r1.id);
  assert.equal(find().ok, true);
  db.prepare('UPDATE reconciliations SET opening_balance = 5000000 WHERE id = ?').run(r2.id);
  assert.match(find().detail, /starts from 5/);
});

// ================================================================= suggestions from imported statement lines

test('statement lines suggest which ledger lines to tick (exact amount, 30 days, one to one), and nothing is ticked by itself', () => {
  const { svc, bank, move, acct } = setup();
  const FILE = ['Date,Description,Amount,Balance', '2026-05-03,Deposit,100.00,100.00', '2026-05-12,SHELL,-40.00,60.00', '2026-05-21,Same again,-40.00,20.00', '2026-05-30,Odd,-1.00,19.00'].join('\n');
  const MAP = { skipRows: 1, dateColumn: 0, dateFormat: 'ymd', descriptionColumns: [1], amount: { kind: 'signed', column: 2, positiveIs: 'in' }, balanceColumn: 3, numberStyle: 'us' } as const;
  const st = svc.importStatement({ accountId: bank, filename: 'may.csv', csv: FILE, mapping: MAP, openingBalance: '0.00' });
  const dep = move('2026-05-02', 100, 'Deposit'); const fuel1 = move('2026-05-11', -40, 'Fuel one'); const fuel2 = move('2026-05-20', -40, 'Fuel two');
  const far = move('2026-02-01', -1, 'Too far from the statement line');
  const unmatched = move('2026-05-25', -77, 'Nothing like it');
  void acct;
  const r = svc.startReconciliation({ accountId: bank, statementId: st.id });
  assert.deepEqual([r.statementDate, r.endingBalance], ['2026-05-30', '19'], 'defaults come from the statement');
  const s = (e: { entryId: string }) => lineOfEntry(r, e.entryId).suggestion;
  assert.equal(s(dep).description, 'Deposit');
  assert.equal(s(fuel1).date, '2026-05-12', 'closest date first');
  assert.equal(s(fuel2).date, '2026-05-21', 'a statement line is suggested for one ledger line only');
  assert.notEqual(s(fuel1).bankLineId, s(fuel2).bankLineId);
  assert.equal(s(far), null, 'outside the window');
  assert.equal(s(unmatched), null);
  assert.equal(r.totals.clearedCount, 0, 'suggesting ticks nothing');
  // ticking the suggested ones is the person's act, and the difference then follows
  const ids = r.lines.filter((l) => l.suggestion).map((l) => l.lineId);
  const d = svc.setReconciliationCleared(r.id, { lineIds: ids, cleared: true });
  assert.equal(d.totals.cleared, '20');
  assert.equal(d.lines.filter((l) => l.suggestion).length, 0, 'ticked lines carry no suggestion');
});

test('a statement line linked to an entry is suggested for it even when its date is far away', () => {
  const { svc, bank, acct } = setup();
  const FILE = ['Date,Description,Amount,Balance', '2026-05-30,BANK FEE,-12.00,-12.00'].join('\n');
  const MAP = { skipRows: 1, dateColumn: 0, dateFormat: 'ymd', descriptionColumns: [1], amount: { kind: 'signed', column: 2, positiveIs: 'in' }, balanceColumn: 3, numberStyle: 'us' } as const;
  const st = svc.importStatement({ accountId: bank, filename: 'may.csv', csv: FILE, mapping: MAP, openingBalance: '0.00' });
  const line = svc.listLines({ statementId: st.id }).lines[0]!;
  const d = svc.codeBankLine(line.id, { accountId: acct('6700') });
  const entry = svc.loadEntry(d.entry!.id) as any;
  // back-date the draft by editing it before it is posted
  svc.updateDraft(d.entry!.id, { date: '2026-03-01', memo: 'Bank fee', lines: entry.lines.map((l: any) => ({ accountId: l.accountId, debit: l.debit, credit: l.credit })) });
  svc.postEntry(d.entry!.id);
  const r = svc.startReconciliation({ accountId: bank, statementDate: '2026-05-31', endingBalance: '-12' });
  assert.equal(lineOfEntry(r, d.entry!.id).suggestion.linked, true);
});

// ================================================================= rights

test('a viewer can read reconciliations but not start, tick, finish, undo or discard; a bookkeeper can; the CSV needs the export right', () => {
  const { svc, bank, move } = setup();
  const a = move('2026-05-02', 100);
  const r = svc.startReconciliation({ accountId: bank, statementDate: '2026-05-31', endingBalance: '100' });
  secureOwner(svc);
  const viewer = svc.createUser({ username: 'vic', role: 'viewer', password: PW });
  const keeper = svc.createUser({ username: 'kim', role: 'bookkeeper', password: PW });
  svc.as(viewer.id, () => {
    assert.equal(svc.getReconciliation(r.id).id, r.id);
    assert.equal(svc.listReconciliations().length, 1);
    assert.ok(svc.reconciliationDefaults(bank));
    assert.equal(code(() => svc.startReconciliation({ accountId: bank, statementDate: '2026-06-30', endingBalance: '1' })), 'forbidden');
    assert.equal(code(() => svc.setReconciliationCleared(r.id, { lineIds: [a.lineId], cleared: true })), 'forbidden');
    assert.equal(code(() => svc.updateReconciliation(r.id, { endingBalance: '1' })), 'forbidden');
    assert.equal(code(() => svc.finishReconciliation(r.id)), 'forbidden');
    assert.equal(code(() => svc.undoReconciliation(r.id, { reason: 'x' })), 'forbidden');
    assert.equal(code(() => svc.discardReconciliation(r.id)), 'forbidden');
    assert.equal(code(() => svc.reconciliationCsv(r.id)), 'forbidden');
  });
  svc.as(keeper.id, () => {
    svc.setReconciliationCleared(r.id, { lineIds: [a.lineId], cleared: true });
    assert.equal(svc.finishReconciliation(r.id).status, 'finished');
    assert.equal(svc.reconciliationCsv(r.id).filename, 'reconciliation-1000-2026-05-31.csv');
  });
  assert.equal(svc.getReconciliation(r.id).finishedBy !== null, true);
});

// ================================================================= the report and the CSV

test('the CSV carries the summary, the cleared lines and the lines not cleared, and makes formulas harmless', () => {
  const { svc, bank, move } = setup();
  const a = move('2026-05-02', 1000, '=HYPERLINK("x")'); const b = move('2026-05-20', -12.5, 'Bank fee'); move('2026-05-25', -3, 'Outstanding');
  const r = svc.startReconciliation({ accountId: bank, statementDate: '2026-05-31', endingBalance: '987.50', openingBalance: '0' });
  svc.setReconciliationCleared(r.id, { lineIds: [a.lineId, b.lineId], cleared: true });
  svc.finishReconciliation(r.id);
  const { csv, filename } = svc.reconciliationCsv(r.id);
  assert.equal(filename, 'reconciliation-1000-2026-05-31.csv');
  const lines = csv.replace(/^﻿/, '').split('\r\n');
  assert.equal(lines[0], 'Section,Date,Entry,Description,Amount');
  assert.ok(lines.includes('Summary,,,Statement ending balance,987.50'));
  assert.ok(lines.includes('Summary,,,Difference (ending balance - (opening + cleared)),0.00'));
  assert.ok(lines.some((l) => /^Cleared,2026-05-02,\d+,"'=HYPERLINK\(""x""\)",1000\.00$/.test(l)), 'a formula is neutralised');
  assert.ok(lines.includes('Cleared,,,Total cleared,987.50'));
  assert.ok(lines.some((l) => /^Not cleared,2026-05-25,\d+,Outstanding,-3\.00$/.test(l)));
  assert.ok(lines.includes('Books,,,Ledger balance on 2026-05-31,984.50'));
  assert.ok(lines.some((l) => l.includes('Opening balance (entered, not proven')));
});

// ================================================================= over HTTP

test('HTTP: defaults, start, tick, finish, CSV and undo, with the right failures', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-recon-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Recon Co' });
  const server = createServer(createApp(ws, { withoutSecret: true, devLog: true }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); });
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`https://127.0.0.1:${port}${path}`, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body === undefined ? undefined : JSON.stringify(body) });
    const type = res.headers.get('content-type') ?? '';
    return { status: res.status, type, json: type.includes('json') ? await res.json() as any : null, text: type.includes('json') ? '' : await res.text() };
  };
  const accounts = (await call('GET', '/api/accounts')).json as any[];
  const id = (c: string) => accounts.find((a) => a.code === c).id;
  const d0 = await call('GET', `/api/reconciliations/defaults?accountId=${id('1000')}`);
  assert.deepEqual([d0.status, d0.json.canReconcile, d0.json.openingBalance, d0.json.openingIsEntered], [200, true, null, true]);
  const draft = (await call('POST', '/api/entries', { date: '2020-01-05', memo: 'Seed money', lines: [{ accountId: id('1000'), debit: '500', credit: '0' }, { accountId: id('3000'), debit: '0', credit: '500' }] })).json;
  await call('POST', `/api/entries/${draft.id}/post`, {});
  const line = ((await call('GET', `/api/entries/${draft.id}`)).json.lines as any[]).find((l) => l.accountId === id('1000')).id;
  const bad = await call('POST', '/api/reconciliations', { accountId: id('1100'), statementDate: '2020-01-31', endingBalance: '500' });
  assert.deepEqual([bad.status, bad.json.error.code], [422, 'validation_failed']);
  const r = (await call('POST', '/api/reconciliations', { accountId: id('1000'), statementDate: '2020-01-31', endingBalance: '500' })).json;
  assert.equal(r.status, 'in_progress');
  assert.equal((await call('GET', `/api/reconciliations?accountId=${id('1000')}`)).json.length, 1);
  const noFinish = await call('POST', `/api/reconciliations/${r.id}/finish`, {});
  assert.deepEqual([noFinish.status, noFinish.json.error.code], [422, 'difference_not_zero']);
  const ticked = await call('POST', `/api/reconciliations/${r.id}/clear`, { lineIds: [line], cleared: true });
  assert.equal(ticked.json.difference, '0');
  assert.equal((await call('PUT', `/api/reconciliations/${r.id}`, { endingBalance: '500' })).status, 200);
  assert.equal((await call('POST', `/api/reconciliations/${r.id}/finish`, {})).json.status, 'finished');
  const csv = await call('GET', `/api/reconciliations/${r.id}/csv`);
  assert.deepEqual([csv.status, csv.type, csv.text.includes('Statement ending balance')], [200, 'text/csv; charset=utf-8', true]);
  assert.equal((await call('GET', `/api/reconciliations/${r.id}`)).json.lines.length, 1);
  const noReason = await call('POST', `/api/reconciliations/${r.id}/undo`, {});
  assert.equal(noReason.status, 422);
  assert.equal((await call('POST', `/api/reconciliations/${r.id}/undo`, { reason: 'Test undo' })).json.status, 'undone');
  assert.equal((await call('DELETE', `/api/reconciliations/${r.id}`)).status, 409, 'an undone one is part of the record');
  assert.equal((await call('GET', '/api/reconciliations/nope-id')).status, 404);
});

test('a statement a reconciliation was started from cannot be removed while the reconciliation exists', () => {
  const { svc, bank } = setup();
  const FILE = ['Date,Description,Amount,Balance', '2026-05-03,Deposit,100.00,100.00'].join('\n');
  const MAP = { skipRows: 1, dateColumn: 0, dateFormat: 'ymd', descriptionColumns: [1], amount: { kind: 'signed', column: 2, positiveIs: 'in' }, balanceColumn: 3, numberStyle: 'us' } as const;
  const st = svc.importStatement({ accountId: bank, filename: 'may.csv', csv: FILE, mapping: MAP, openingBalance: '0.00' });
  const r = svc.startReconciliation({ accountId: bank, statementId: st.id });
  assert.equal(svc.getStatement(st.id).removable, false);
  assert.equal(code(() => svc.removeStatement(st.id)), 'statement_in_use');
  svc.discardReconciliation(r.id);
  assert.equal(svc.getStatement(st.id).removable, true);
  assert.deepEqual(svc.removeStatement(st.id), { removed: true });
});
