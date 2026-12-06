// Drilling into reports: the ledger behind a figure must add up to that figure, leave out what the report leaves out, and open on the
// right dates without being told them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService, type Service } from '../src/service.ts';

function setup() {
  const svc = createService(openDb(':memory:'), { today: () => '2026-02-10' });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const post = (date: string, dr: string, cr: string, amt: string) => svc.postEntry(svc.createDraft({ date, memo: 'x', lines: [{ accountId: acct(dr), debit: amt, credit: '0' }, { accountId: acct(cr), debit: '0', credit: amt }] }).id);
  return { svc, acct, post };
}
const row = (svc: Service, kind: 'revenue' | 'expenses', id: string, q: object) => (svc.incomeStatement(q) as any)[kind].find((r: any) => r.accountId === id).amount;

test('the ledger behind an income statement figure comes to that figure, before and after the year is closed', () => {
  const { svc, acct, post } = setup();
  post('2025-01-02', '1000', '3000', '5000');
  post('2025-03-10', '1000', '4000', '1000');
  post('2025-06-10', '6000', '1000', '300');
  for (let m = 1; m <= 11; m++) svc.closePeriod(`2025-${String(m).padStart(2, '0')}`);
  svc.closeFiscalYear(2025);
  const q = { from: '2025-01-01', to: '2025-12-31' };
  for (const [kind, code] of [['revenue', '4000'], ['expenses', '6000']] as const) {
    const shown = row(svc, kind, acct(code), q);
    const withClosing = svc.generalLedger({ accountId: acct(code), ...q }).accounts[0]!;
    const without = svc.generalLedger({ accountId: acct(code), ...q, preClosing: true }).accounts[0]!;
    assert.equal(without.activity, shown, `${code} reconciles when closing entries are left out, as the statement leaves them out`);
    assert.equal(without.lines.some((l) => l.source === 'year_end_close'), false);
    assert.equal(withClosing.lines.some((l) => l.source === 'year_end_close'), true);
    assert.equal(withClosing.closingBalance, '0');
  }
});

test('a balance as of a date reconciles with the ledger that ends on that date, and the start defaults to that date’s fiscal year', () => {
  const { svc, acct, post } = setup();
  post('2025-01-02', '1000', '3000', '5000');
  post('2025-09-10', '1000', '4000', '1000');
  post('2026-01-15', '1000', '4000', '700');
  const bsBank = (svc.balanceSheet({ asOf: '2025-12-31' }) as any).assets.find((r: any) => r.accountId === acct('1000')).amount;
  const gl = svc.generalLedger({ accountId: acct('1000'), to: '2025-12-31' });
  assert.equal(gl.from, '2025-01-01', 'opens on the fiscal year that the end date falls in, not today’s');
  assert.equal(gl.accounts[0]!.closingBalance, bsBank);
  const tb = svc.trialBalance({ asOf: '2025-12-31' }).accounts.find((a) => a.accountId === acct('1000'))!;
  assert.equal(gl.accounts[0]!.closingBalance, tb.balance);
  assert.equal(svc.generalLedger({ accountId: acct('1000') }).from, '2026-01-01');
});
