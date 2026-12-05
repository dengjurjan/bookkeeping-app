import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService, type Service } from '../src/service.ts';
import { parseAmount, toCanonical } from '../../shared/src/index.ts';

function setup(today = '2026-02-10') {
  const db = openDb(':memory:');
  let now = today;
  const svc = createService(db, { today: () => now });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  return { db, svc, acct, setToday: (d: string) => { now = d; } };
}
type A = (c: string) => string;
const je = (acct: A, date: string, dr: string, cr: string, amt: string, memo = 'm2') => ({
  date, memo, lines: [{ accountId: acct(dr), debit: amt, credit: '0' }, { accountId: acct(cr), debit: '0', credit: amt }] });
const post = (svc: Service, acct: A, date: string, dr: string, cr: string, amt: string) =>
  svc.postEntry(svc.createDraft(je(acct, date, dr, cr, amt)).id);
const healthy = (svc: Service) => {
  const r = svc.checkBooks();
  assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => !c.ok)));
};
const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const bal = (svc: Service, c: string, q: any = {}) => svc.trialBalance(q).accounts.find((a) => a.code === c)!.balance;
const closeMonths = (svc: Service, y: number, upTo = 11) => { for (let m = 1; m <= upTo; m++) svc.closePeriod(`${y}-${String(m).padStart(2, '0')}`); };

/** A small 2025 business: investment, sales, rent and supplies. Profit is 600. */
function year2025(svc: Service, acct: A) {
  post(svc, acct, '2025-01-02', '1000', '3000', '5000'); // owner invests
  post(svc, acct, '2025-03-10', '1000', '4000', '1000'); // sales
  post(svc, acct, '2025-06-01', '6000', '1000', '300');  // rent
  post(svc, acct, '2025-09-15', '6100', '2200', '100');  // supplies on credit (accrued)
}

test('a retained earnings account exists by default and settings validate it', () => {
  const { svc, acct } = setup();
  const s = svc.getSettings();
  assert.equal(svc.listAccounts().find((a) => a.id === s.retainedEarningsAccountId)!.name, 'Retained Earnings');
  assert.equal(code(() => svc.updateSettings({ ...s, retainedEarningsAccountId: acct('4000') })), 'validation_failed');
  assert.equal(code(() => svc.updateSettings({ ...s, retainedEarningsAccountId: 'nope' })), 'validation_failed');
  assert.equal(code(() => svc.updateSettings({ ...s, retainedEarningsAccountId: acct('3000') })), 'no error');
});

test('income statement, balance sheet and trial balance agree', () => {
  const { svc, acct } = setup();
  year2025(svc, acct);
  const is = svc.incomeStatement({ from: '2025-01-01', to: '2025-12-31' });
  assert.equal(is.totalRevenue, '1000');
  assert.equal(is.totalExpenses, '400');
  assert.equal(is.netIncome, '600');
  assert.deepEqual(is.expenses.map((e) => [e.code, e.amount]), [['6000', '300'], ['6100', '100']]);
  // date ranges
  assert.equal(svc.incomeStatement({ from: '2025-01-01', to: '2025-05-31' }).netIncome, '1000');
  assert.equal(svc.incomeStatement({ from: '2025-06-01', to: '2025-12-31' }).netIncome, '-400');
  const bs = svc.balanceSheet({ asOf: '2025-12-31' });
  assert.equal(bs.totalAssets, '5700');
  assert.equal(bs.totalLiabilities, '100');
  assert.equal(bs.unclosedEarnings, '600');
  assert.equal(bs.totalEquity, '5600');
  assert.equal(bs.balanced, true);
  assert.equal(svc.balanceSheet({ asOf: '2025-03-31' }).totalAssets, '6000');
  assert.equal(svc.balanceSheet({ asOf: '2025-03-31' }).balanced, true);
  assert.equal(svc.trialBalance({ asOf: '2025-03-31' }).totalDebit, '6000');
  assert.equal(code(() => svc.incomeStatement({ from: '2025-12-31', to: '2025-01-01' })), 'validation_failed');
  assert.equal(code(() => svc.balanceSheet({ asOf: 'tomorrow' })), 'validation_failed');
});

test('general ledger shows opening, running and closing balances', () => {
  const { svc, acct } = setup();
  year2025(svc, acct);
  const gl = svc.generalLedger({ accountId: acct('1000'), from: '2025-03-01', to: '2025-12-31' });
  const cash = gl.accounts[0];
  assert.equal(cash.openingBalance, '5000');
  assert.deepEqual(cash.lines.map((l) => [l.date, l.debit, l.credit, l.balance]), [
    ['2025-03-10', '1000', '0', '6000'], ['2025-06-01', '0', '300', '5700']]);
  assert.equal(cash.closingBalance, '5700');
  assert.equal(code(() => svc.generalLedger({ accountId: 'nope' })), 'not_found');
  // all accounts: every closing balance matches the trial balance
  const all = svc.generalLedger({ from: '2025-01-01', to: '2025-12-31' });
  for (const a of all.accounts) assert.equal(a.closingBalance, bal(svc, a.code, { asOf: '2025-12-31' }), a.code);
});

test('year-end close is blocked until the year is ready', () => {
  const { svc, acct, setToday } = setup('2025-12-15');
  year2025(svc, acct);
  const codes = () => svc.previewYearClose(2025).blockers.map((b) => b.code);
  assert.ok(codes().includes('not_ended'));
  setToday('2026-02-10');
  assert.deepEqual(codes(), ['months_open']);
  closeMonths(svc, 2025);
  assert.deepEqual(codes(), []);
  const d = svc.createDraft(je(acct, '2025-12-20', '1000', '4000', '1'));
  assert.deepEqual(codes(), ['has_drafts']);
  svc.deleteDraft(d.id);
  assert.equal(code(() => svc.closeFiscalYear(2026)), 'cannot_close_year');
  // 2026 cannot be closed before 2025
  setToday('2027-02-01');
  assert.ok(svc.previewYearClose(2026).blockers.some((b) => b.code === 'previous_year_open'));
});

test('year-end close moves profit to retained earnings and zeroes the books', () => {
  const { svc, acct } = setup();
  year2025(svc, acct);
  closeMonths(svc, 2025);
  const preview = svc.previewYearClose(2025);
  assert.equal(preview.netIncome, '600');
  assert.deepEqual(preview.lines.map((l) => [l.code, l.debit, l.credit]),
    [['4000', '1000', '0'], ['6000', '0', '300'], ['6100', '0', '100'], ['3100', '0', '600']]);
  const out = svc.closeFiscalYear(2025);
  assert.equal(out.closed, true);
  assert.ok(out.closingEntryNumber);
  // post-closing: revenue and expense are zero, retained earnings holds the profit
  assert.equal(bal(svc, '4000'), '0');
  assert.equal(bal(svc, '6000'), '0');
  assert.equal(bal(svc, '3100'), '600');
  // pre-closing view still shows the year's activity
  assert.equal(bal(svc, '4000', { preClosing: true }), '1000');
  // the income statement for the closed year is unchanged
  assert.equal(svc.incomeStatement({ from: '2025-01-01', to: '2025-12-31' }).netIncome, '600');
  const bs = svc.balanceSheet({ asOf: '2025-12-31' });
  assert.equal(bs.unclosedEarnings, '0');
  assert.equal(bs.totalEquity, '5600');
  assert.equal(bs.balanced, true);
  // the closing entry is a normal posted entry on the last day, and the year is locked
  const ce = svc.listEntries('posted').find((e) => e.source === 'year_end_close')!;
  assert.equal(ce.date, '2025-12-31');
  assert.equal(svc.listPeriods(2025).periods[11].status, 'closed');
  assert.equal(code(() => svc.closeFiscalYear(2025)), 'already_closed');
  healthy(svc);
});

test('a closed fiscal year is protected in the engine and in the database', () => {
  const { db, svc, acct } = setup();
  year2025(svc, acct);
  closeMonths(svc, 2025);
  svc.closeFiscalYear(2025);
  assert.equal(code(() => svc.reopenPeriod('2025-06', { reason: 'just checking' })), 'year_closed');
  assert.throws(() => db.prepare("UPDATE periods SET status = 'open' WHERE key = '2025-06'").run(), /closed fiscal year/);
  assert.equal(code(() => post(svc, acct, '2025-11-01', '1000', '4000', '5')), 'period_closed');
  const ce = svc.listEntries('posted').find((e) => e.source === 'year_end_close')!;
  assert.equal(code(() => svc.reverseEntry(ce.id)), 'closing_entry');
  assert.equal(code(() => svc.reverseAndReenter(ce.id)), 'closing_entry');
  assert.equal(code(() => svc.updateSettings({ ...svc.getSettings(), fiscalYearStartMonth: 4 })), 'fiscal_year_locked');
  // other settings can still change
  assert.equal(code(() => svc.updateSettings({ ...svc.getSettings(), productName: 'Renamed' })), 'no error');
  healthy(svc);
});

test('if the last month was already closed, the year-end close reopens and recloses it, with a record', () => {
  const { svc, acct } = setup();
  year2025(svc, acct);
  closeMonths(svc, 2025, 12);
  svc.closeFiscalYear(2025);
  const log = svc.listAudit({ recordId: '2025-12' }).map((l) => [l.action, l.detail.reason ?? null]);
  assert.deepEqual(log, [['close', 'Year-end close'], ['reopen', 'Year-end close'], ['close', null]]);
  healthy(svc);
});

test('a loss debits retained earnings, and a quiet year closes without an entry', () => {
  const { svc, acct } = setup('2027-03-01');
  post(svc, acct, '2025-01-02', '1000', '3000', '1000');
  post(svc, acct, '2025-05-01', '6000', '1000', '250'); // loss of 250 in 2025
  closeMonths(svc, 2025);
  const p = svc.previewYearClose(2025);
  assert.equal(p.netIncome, '-250');
  assert.deepEqual(p.lines.map((l) => [l.code, l.debit, l.credit]), [['6000', '0', '250'], ['3100', '250', '0']]);
  svc.closeFiscalYear(2025);
  assert.equal(bal(svc, '3100'), '-250');
  assert.equal(svc.balanceSheet({ asOf: '2025-12-31' }).balanced, true);
  // 2026 has no activity: it closes with no entry
  closeMonths(svc, 2026);
  const out = svc.closeFiscalYear(2026);
  assert.equal(out.closed, true);
  assert.equal(out.closingEntryNumber, null);
  healthy(svc);
});

test('reopening a fiscal year reverses the closing and leaves reports correct', () => {
  const { svc, acct } = setup('2027-03-01');
  year2025(svc, acct);
  closeMonths(svc, 2025);
  svc.closeFiscalYear(2025);
  closeMonths(svc, 2026);
  svc.closeFiscalYear(2026);
  assert.equal(code(() => svc.reopenFiscalYear(2025, { reason: 'fix a bill' })), 'later_year_closed');
  assert.equal(code(() => svc.reopenFiscalYear(2026, {})), 'validation_failed');
  svc.reopenFiscalYear(2026, { reason: 'checking' });
  const out = svc.reopenFiscalYear(2025, { reason: 'Vendor bill was missing' });
  assert.equal(out.closed, false);
  assert.equal(svc.listPeriods(2025).periods[11].status, 'open');
  assert.equal(svc.listPeriods(2025).periods[10].status, 'closed'); // earlier months stay closed
  assert.equal(bal(svc, '4000'), '1000');             // revenue is back
  assert.equal(bal(svc, '3100'), '0');                // and so is retained earnings
  assert.equal(svc.incomeStatement({ from: '2025-01-01', to: '2025-12-31' }).netIncome, '600');
  assert.equal(svc.balanceSheet({ asOf: '2025-12-31' }).balanced, true);
  // add the missing bill, then close again
  post(svc, acct, '2025-12-20', '6100', '2200', '50');
  healthy(svc);
});

test('re-closing after a reopen picks up late entries', () => {
  const { svc, acct } = setup('2027-03-01');
  year2025(svc, acct);
  closeMonths(svc, 2025);
  svc.closeFiscalYear(2025);
  svc.reopenFiscalYear(2025, { reason: 'late bill' });
  post(svc, acct, '2025-12-20', '6100', '2200', '50');
  assert.equal(svc.previewYearClose(2025).netIncome, '550');
  svc.closeFiscalYear(2025);
  assert.equal(bal(svc, '3100'), '550');
  assert.equal(svc.incomeStatement({ from: '2025-01-01', to: '2025-12-31' }).netIncome, '550');
  healthy(svc);
});

test('with a July fiscal year start, years and reports follow it', () => {
  const { svc, acct } = setup('2026-09-01');
  svc.updateSettings({ ...svc.getSettings(), fiscalYearStartMonth: 7 });
  post(svc, acct, '2025-07-15', '1000', '4000', '700'); // fiscal 2025-2026 (July 2025 to June 2026)
  post(svc, acct, '2026-06-20', '6000', '1000', '200');
  post(svc, acct, '2026-07-05', '1000', '4000', '40');  // next fiscal year
  const p = svc.previewYearClose(2025);
  assert.equal(p.label, '2025-2026');
  assert.equal(p.start, '2025-07-01');
  assert.equal(p.end, '2026-06-30');
  assert.equal(p.netIncome, '500');
  closeMonths(svc, 2025, 0);
  for (const k of ['2025-07', '2025-08', '2025-09', '2025-10', '2025-11', '2025-12', '2026-01', '2026-02', '2026-03', '2026-04', '2026-05']) svc.closePeriod(k);
  svc.closeFiscalYear(2025);
  assert.equal(bal(svc, '3100'), '500');
  assert.equal(bal(svc, '4000'), '40'); // only the new fiscal year's revenue remains open
  assert.equal(svc.listFiscalYears().find((y) => y.startYear === 2025)!.closed, true);
  healthy(svc);
});

test('the health check catches a closed year that was tampered with', () => {
  const { db, svc, acct } = setup();
  year2025(svc, acct);
  closeMonths(svc, 2025);
  svc.closeFiscalYear(2025);
  healthy(svc);
  // raw database access: safeguards removed, then revenue slipped into the closed year via a draft that is flipped to posted
  db.exec('DROP TRIGGER entries_no_post_in_closed_period');
  const sneaky = svc.createDraft(je(acct, '2025-07-01', '1000', '4000', '99')); // drafts may be created anywhere
  db.prepare(
    "UPDATE journal_entries SET status = 'posted', number = (SELECT MAX(number) + 1 FROM journal_entries), posted_at = ? WHERE id = ?",
  ).run(new Date().toISOString(), sneaky.id);
  const r = svc.checkBooks();
  assert.equal(r.ok, false);
  assert.ok(r.checks.some((c) => !c.ok && (c.id === 'year_end' || c.id === 'closed_periods')));
});

// ---- Random: a whole fiscal year of random activity, closed, with every report cross-checked ----
function prng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

for (const seed of [11, 12, 13, 14]) {
  test(`random year: reports agree with each other, close, reopen and close again (seed ${seed})`, () => {
    const { svc, acct } = setup('2027-03-01');
    const rnd = prng(seed * 104729);
    const pick = <T,>(xs: T[]) => xs[Math.floor(rnd() * xs.length)];
    const accts = ['1000', '1500', '2200', '3000', '4000', '6000', '6100']; // not 1100 or 2000: receivables and payables belong to documents
    for (let i = 0; i < 80; i++) {
      const m = String(1 + Math.floor(rnd() * 12)).padStart(2, '0');
      const d = String(1 + Math.floor(rnd() * 28)).padStart(2, '0');
      const amt = toCanonical(parseAmount(String(1 + Math.floor(rnd() * 500))) + parseAmount(pick(['0', '0.25', '0.75'])));
      const dr = pick(accts);
      const cr = pick(accts.filter((x) => x !== dr));
      post(svc, acct, `2025-${m}-${d}`, dr, cr, amt);
    }
    const range = { from: '2025-01-01', to: '2025-12-31' };
    const is = svc.incomeStatement(range);
    const bsBefore = svc.balanceSheet({ asOf: '2025-12-31' });
    assert.equal(bsBefore.balanced, true);
    assert.equal(bsBefore.unclosedEarnings, is.netIncome);
    closeMonths(svc, 2025);
    svc.closeFiscalYear(2025);
    const bsAfter = svc.balanceSheet({ asOf: '2025-12-31' });
    assert.equal(bsAfter.balanced, true);
    assert.equal(bsAfter.unclosedEarnings, '0');
    assert.equal(bsAfter.totalAssets, bsBefore.totalAssets);
    assert.equal(bsAfter.totalEquity, bsBefore.totalEquity);
    assert.equal(svc.incomeStatement(range).netIncome, is.netIncome);
    for (const a of svc.generalLedger({ from: '2025-01-01', to: '2025-12-31' }).accounts) assert.equal(a.closingBalance, bal(svc, a.code, { asOf: '2025-12-31' }));
    for (const a of svc.trialBalance().accounts.filter((x) => x.type === 'revenue' || x.type === 'expense')) assert.equal(a.balance, '0');
    healthy(svc);
    svc.reopenFiscalYear(2025, { reason: 'random reopen' });
    assert.equal(svc.balanceSheet({ asOf: '2025-12-31' }).unclosedEarnings, is.netIncome);
    healthy(svc);
    svc.closeFiscalYear(2025);
    assert.equal(svc.balanceSheet({ asOf: '2025-12-31' }).totalEquity, bsBefore.totalEquity);
    healthy(svc);
  });
}
