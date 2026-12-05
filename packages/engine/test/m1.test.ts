import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService, type Service } from '../src/service.ts';
import { parseAmount, toCanonical } from '../../shared/src/index.ts';

const TODAY = '2026-06-15';
function setup() {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => TODAY });
  const acct = (code: string) => svc.listAccounts().find((a) => a.code === code)!.id;
  return { db, svc, acct };
}
const entry = (acct: (c: string) => string, amount: string, date: string) => ({
  date, memo: 'm1', lines: [
    { accountId: acct('1000'), debit: amount, credit: '0' },
    { accountId: acct('4000'), debit: '0', credit: amount },
  ] });
const post = (svc: Service, acct: (c: string) => string, amount: string, date: string) =>
  svc.postEntry(svc.createDraft(entry(acct, amount, date)).id);
const healthy = (svc: Service) => {
  const r = svc.checkBooks();
  assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => !c.ok)));
};
const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };

test('a period cannot be closed before it ends, or while drafts exist in it', () => {
  const { svc, acct } = setup();
  assert.equal(code(() => svc.closePeriod('2026-06')), 'period_not_ended');
  const d = svc.createDraft(entry(acct, '10', '2026-03-10'));
  assert.equal(code(() => svc.closePeriod('2026-03')), 'has_drafts');
  svc.deleteDraft(d.id);
  assert.equal(svc.closePeriod('2026-03').status, 'closed');
  assert.equal(code(() => svc.closePeriod('2026-03')), 'already_closed');
  assert.equal(code(() => svc.closePeriod('2026-13')), 'validation_failed');
});

test('a closed period refuses posting in the engine and in the database', () => {
  const { db, svc, acct } = setup();
  post(svc, acct, '10', '2026-03-05');
  svc.closePeriod('2026-03');
  const d = svc.createDraft(entry(acct, '20', '2026-03-20'));
  assert.equal(svc.previewEntry(entry(acct, '20', '2026-03-20')).periodClosed, true);
  assert.equal(code(() => svc.postEntry(d.id)), 'period_closed');
  // bypass the engine: the trigger still refuses
  assert.throws(() => db.prepare("UPDATE journal_entries SET status='posted', number=2 WHERE id = ?").run(d.id), /closed period/);
  // other months are unaffected
  post(svc, acct, '5', '2026-04-01');
  healthy(svc);
});

test('reopening needs a reason, is logged, and allows posting again', () => {
  const { svc, acct } = setup();
  svc.closePeriod('2026-03');
  assert.equal(code(() => svc.reopenPeriod('2026-03', {})), 'validation_failed');
  assert.equal(code(() => svc.reopenPeriod('2026-03', { reason: 'x' })), 'validation_failed');
  assert.equal(code(() => svc.reopenPeriod('2026-04', { reason: 'not closed anyway' })), 'not_closed');
  svc.reopenPeriod('2026-03', { reason: 'Late vendor bill' });
  post(svc, acct, '10', '2026-03-31');
  const log = svc.listAudit({ recordId: '2026-03' });
  assert.deepEqual(log.map((l) => l.action), ['reopen', 'close']);
  assert.equal(log[0].detail.reason, 'Late vendor bill');
  svc.closePeriod('2026-03');
  healthy(svc);
});

test('periods follow the fiscal year start month', () => {
  const { svc } = setup();
  assert.equal(svc.listPeriods().label, '2026');
  svc.updateSettings({ ...svc.getSettings(), fiscalYearStartMonth: 7 });
  const fy = svc.listPeriods();
  assert.equal(fy.fiscalYearStart, 2025); // June 2026 is in the fiscal year that began July 2025
  assert.equal(fy.label, '2025-2026');
  assert.equal(fy.periods[0].key, '2025-07');
  assert.equal(fy.periods[11].key, '2026-06');
  assert.equal(fy.periods[11].end, '2026-06-30');
  assert.equal(fy.periods[7].end, '2026-02-28');
  assert.equal(svc.listPeriods(2027).periods[0].key, '2027-07');
});

test('reversal needs an open period and can use a different date', () => {
  const { svc, acct } = setup();
  const p = post(svc, acct, '100', '2026-03-05');
  svc.closePeriod('2026-03');
  assert.equal(code(() => svc.reverseEntry(p.id)), 'period_closed');
  const r = svc.reverseEntry(p.id, { date: '2026-04-02' });
  assert.equal(r.date, '2026-04-02');
  assert.equal(svc.loadEntry(p.id).reversedBy, r.number);
  healthy(svc);
});

test('reverse and re-enter reverses and hands back an editable draft copy', () => {
  const { svc, acct } = setup();
  const p = post(svc, acct, '100.5', '2026-05-05');
  const out = svc.reverseAndReenter(p.id, { date: '2026-05-06' });
  assert.equal(out.reversal.status, 'posted');
  assert.equal(out.reversal.reversalOf, p.id);
  assert.equal(out.draft.status, 'draft');
  assert.equal(out.draft.totalDebit, '100.5');
  assert.equal(out.draft.date, '2026-05-06');
  assert.deepEqual(out.draft.lines.map((l) => [l.accountCode, l.debit, l.credit]), [['1000', '100.5', '0'], ['4000', '0', '100.5']]);
  // the corrected entry can be edited and posted
  const fixed = svc.updateDraft(out.draft.id, entry(acct, '99.5', '2026-05-06'));
  svc.postEntry(fixed.id);
  assert.equal(svc.trialBalance().accounts.find((a) => a.code === '1000')!.balance, '99.5');
  // repeating on the same entry fails and leaves nothing half-done
  const before = svc.listEntries().length;
  assert.equal(code(() => svc.reverseAndReenter(p.id)), 'already_reversed');
  assert.equal(svc.listEntries().length, before);
  healthy(svc);
});

test('accounts: edit, archive rules, delete rules', () => {
  const { db, svc, acct } = setup();
  const cash = acct('1000');
  const renamed = svc.updateAccount(cash, { code: '1010', name: 'Operating Cash' });
  assert.equal(renamed.code, '1010');
  assert.equal(code(() => svc.updateAccount(cash, { code: '1100', name: 'x' })), 'duplicate_code');
  assert.equal(code(() => svc.updateAccount(cash, { code: '', name: 'x' })), 'validation_failed');

  const supplies = acct('6100');
  assert.equal(svc.listAccounts().find((a) => a.id === supplies)!.hasHistory, false);
  const arch = svc.setArchived(supplies, true);
  assert.equal(arch.archived, true);
  assert.equal(code(() => svc.createDraft({ date: '2026-05-01', memo: '', lines: [
    { accountId: supplies, debit: '1', credit: '0' }, { accountId: acct('4000'), debit: '0', credit: '1' }] })), 'validation_failed');
  svc.setArchived(supplies, false);

  svc.updateAccount(cash, { code: '1000', name: 'Cash' });
  post(svc, acct, '50', '2026-05-01'); // gives accounts 1000 and 4000 history and a balance
  assert.equal(code(() => svc.setArchived(cash, true)), 'nonzero_balance');
  assert.equal(code(() => svc.deleteAccount(cash)), 'has_history');
  assert.throws(() => db.prepare('DELETE FROM accounts WHERE id = ?').run(cash), /archived|FOREIGN|constraint/i);
  assert.throws(() => db.prepare("UPDATE accounts SET type = 'expense', normal_balance = 'debit' WHERE id = ?").run(acct('4000')), /type cannot change/);
  assert.deepEqual(svc.deleteAccount(supplies), { deleted: true });
  assert.equal(svc.listAccounts().some((a) => a.id === supplies), false);
  healthy(svc);
});

test('an account with a zero balance after a reversal can be archived but keeps its history', () => {
  const { svc, acct } = setup();
  const p = post(svc, acct, '30', '2026-05-01');
  svc.reverseEntry(p.id);
  const a = svc.setArchived(acct('4000'), true);
  assert.equal(a.archived, true);
  assert.equal(a.hasHistory, true);
  // archived accounts still show in reports
  assert.ok(svc.trialBalance().accounts.some((x) => x.code === '4000'));
  healthy(svc);
});

test('the audit trail is append-only and records who, what and where', () => {
  const { db, svc, acct } = setup();
  const p = post(svc, acct, '10', '2026-05-01');
  const log = svc.listAudit({ recordId: p.id });
  assert.deepEqual(log.map((l) => l.action), ['post', 'create_draft']);
  assert.equal(log[0].user, 'owner');
  assert.equal(log[0].deviceId, 'device-local');
  assert.throws(() => db.prepare("UPDATE change_log SET action = 'x'").run(), /audit trail cannot be changed/);
  assert.throws(() => db.prepare('DELETE FROM change_log').run(), /audit trail cannot be changed/);
});

test('health check notices tampering that bypasses the engine and triggers', () => {
  const { db, svc, acct } = setup();
  const p = post(svc, acct, '10', '2026-05-01');
  healthy(svc);
  // someone with raw database access removes the safeguards, then alters posted data
  db.exec('DROP TRIGGER lines_posted_no_update');
  db.prepare('UPDATE journal_lines SET debit = 11 WHERE entry_id = ? AND debit > 0').run(p.id);
  const r = svc.checkBooks();
  assert.equal(r.ok, false);
  assert.ok(r.checks.some((c) => c.id === 'entries_balanced' && !c.ok));
});

// ---- Random operations including period close and reopen ----
function prng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

for (const seed of [1, 2, 3, 4, 5]) {
  test(`random posting with period close and reopen keeps the books healthy (seed ${seed})`, () => {
    const { svc, acct } = setup();
    const rnd = prng(seed * 7919);
    const months = ['2026-02', '2026-03', '2026-04'];
    const closed = new Set<string>();
    const codes = ['1000', '1500', '2200', '3000', '4000', '6000', '6100']; // not 1100 or 2000: receivables and payables belong to documents
    const pick = <T,>(xs: T[]) => xs[Math.floor(rnd() * xs.length)];
    for (let i = 0; i < 120; i++) {
      const month = pick(months);
      const day = String(1 + Math.floor(rnd() * 28)).padStart(2, '0');
      const date = `${month}-${day}`;
      const op = rnd();
      if (op < 0.5) {
        const amt = toCanonical(parseAmount(String(1 + Math.floor(rnd() * 900))) + parseAmount(pick(['0', '0.25', '0.5'])));
        const d = svc.createDraft({ date, memo: `r${i}`, lines: [
          { accountId: acct(pick(codes)), debit: amt, credit: '0' }, { accountId: acct(pick(codes)), debit: '0', credit: amt }] });
        if (closed.has(month)) {
          assert.equal(code(() => svc.postEntry(d.id)), 'period_closed');
          svc.deleteDraft(d.id);
        } else svc.postEntry(d.id);
      } else if (op < 0.65) {
        const target = svc.listEntries('posted').find((e) => !e.reversalOf && e.reversedBy === null);
        if (target) {
          const dt = closed.has(month) ? '2026-05-10' : date;
          const out = rnd() < 0.5 ? svc.reverseEntry(target.id, { date: dt }) : svc.reverseAndReenter(target.id, { date: dt }).reversal;
          assert.equal(out.status, 'posted');
          // a re-entered draft is left as is, or removed when its month is about to be closed
        }
      } else if (op < 0.8) {
        for (const e of svc.listEntries('draft')) svc.deleteDraft(e.id);
        if (!closed.has(month)) { svc.closePeriod(month); closed.add(month); }
      } else if (op < 0.9) {
        if (closed.has(month)) { svc.reopenPeriod(month, { reason: `random ${i}` }); closed.delete(month); }
      } else {
        assert.equal(code(() => svc.closePeriod('2026-06')), 'period_not_ended');
      }
      if (i % 20 === 0) healthy(svc);
    }
    healthy(svc);
    assert.equal(svc.trialBalance().balanced, true);
  });
}
