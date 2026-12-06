// Proposing accounts for waiting bank lines (made-up data only). The proposals must be explainable, never touch the books by themselves,
// and applying them must be all-or-nothing and only ever make drafts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { merchantKey, nextCode, suggest, type AcctRef } from '../src/bank-suggest.ts';

const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const A = (id: string, c: string, name: string, type: string, extra: Partial<AcctRef> = {}): AcctRef => ({ id, code: c, name, type, archived: false, control: false, ...extra });
const L = (id: string, description: string, amount: bigint) => ({ id, date: '2026-05-05', description, amount, accountId: 'bank' });

test('a merchant key ignores store numbers, dates and card noise', () => {
  assert.equal(merchantKey('POS DEBIT SHELL OIL 12345 COLUMBUS OH'), 'shell oil');
  assert.equal(merchantKey('Shell Oil #9981 05/04'), 'shell oil');
  assert.equal(merchantKey('1234'), '');
});

test('new account codes stay in their block, skip used numbers, and never collide', () => {
  assert.equal(nextCode('expense', new Set()), '6000');
  assert.equal(nextCode('expense', new Set(['6000', '6010'])), '6020');
  assert.equal(nextCode('revenue', new Set()), '4000');
  assert.equal(nextCode('liability', new Set(['2000'])), '2010');
});

test('proposals: history, transfer, category, existing account, new account, fallback', () => {
  const accounts = [A('bank', '1000', 'Checking', 'asset'), A('b2', '1010', 'Savings - 4433', 'asset'), A('fuel', '6100', 'Fuel', 'expense'), A('arch', '6200', 'Meals', 'expense', { archived: true }), A('ar', '1100', 'Accounts receivable', 'asset', { control: true })];
  const out = suggest({
    accounts,
    lines: [
      L('l1', 'POS DEBIT SHELL OIL 1234', -4000n),
      L('l2', 'ACH DEPOSIT FROM ACCOUNT ENDING IN 4433', 10000n),
      L('l3', 'ZOOM.US 888', -1500n),
      L('l4', 'TASTY CAFE 22', -900n),
      L('l5', 'QWERTY 77', -100n),
      L('l6', 'ASDF 88', 500n),
      L('l7', 'ACME HARDWARE', -300n),
      L('l8', 'ZOOM.US 999', -1500n),
    ],
    matches: new Map(),
    history: [{ description: 'ACME HARDWARE 5', accountId: 'fuel', inbound: false }, { description: 'ACME HARDWARE 6', accountId: 'fuel', inbound: false }],
  });
  const by = (id: string) => out.proposals.find((p) => p.lineId === id)!;
  assert.equal(by('l1').accountId, 'fuel', 'fuel matches the existing Fuel account');
  assert.equal(by('l2').accountId, 'b2'); assert.equal(by('l2').confidence, 'high', 'a transfer is recognised by the digits in the name');
  assert.ok(by('l3').newAccountKey, 'no software account: one is proposed');
  assert.equal(by('l3').newAccountKey, by('l8').newAccountKey, 'two lines share one proposed account');
  assert.ok(by('l4').newAccountKey, 'the archived Meals account is not used');
  assert.equal(by('l7').accountId, 'fuel'); assert.equal(by('l7').confidence, 'high', 'twice before, same account');
  assert.equal(out.newAccounts.find((n) => n.name === 'Uncategorized expense')?.type, 'expense');
  assert.equal(out.newAccounts.find((n) => n.name === 'Uncategorized income')?.type, 'revenue');
  assert.equal(by('l5').confidence, 'low');
  const codes = out.newAccounts.map((n) => n.code);
  assert.equal(new Set(codes).size, codes.length, 'proposed codes are unique');
  for (const c of codes) assert.ok(!accounts.some((a) => a.code === c), 'and do not collide with existing ones');
  assert.equal(out.newAccounts.find((n) => n.name === 'Software and subscriptions')?.lines, 2);
});

test('money arriving never lands in an expense account because of the words in its description', () => {
  const accounts = [A('bank', '1000', 'Checking', 'asset'), A('wages', '6300', 'Wages and Salaries', 'expense'), A('winc', '4200', 'Wages income', 'revenue'), A('iexp', '6800', 'Interest expense', 'expense')];
  const out = suggest({ accounts, matches: new Map(), history: [], lines: [L('in', 'ACME PAYROLL 0XV14', 300000n), L('out', 'GUSTO PAYROLL FEE', -5000n), L('int', 'INTEREST PAID', -700n), L('int2', 'INTEREST PAYMENT', 900n)] });
  const by = (id: string) => out.proposals.find((p) => p.lineId === id)!;
  assert.equal(by('in').accountId, 'winc', 'payroll arriving is income');
  assert.equal(by('out').accountId, 'wages', 'payroll paid out is the wage expense');
  assert.equal(by('int').accountId, 'iexp', 'interest paid is an expense');
  assert.ok(by('int2').newAccountKey, 'interest received with no income account proposes a new one');
  assert.equal(out.newAccounts.find((n) => n.name === 'Interest income')?.type, 'revenue');
  const none = suggest({ accounts: [A('bank', '1000', 'Checking', 'asset')], matches: new Map(), history: [], lines: [L('in', 'ACME PAYROLL', 100n)] });
  assert.deepEqual(none.newAccounts.map((n) => [n.name, n.type]), [['Wages income', 'revenue']], 'a new account for incoming pay is revenue, never an expense');
});

test('what you decided for a shop when paying it is not applied to money coming back from it', () => {
  const accounts = [A('bank', '1000', 'Checking', 'asset'), A('fuel', '6100', 'Fuel', 'expense'), A('sales', '4000', 'Sales', 'revenue')];
  const out = suggest({ accounts, matches: new Map(), history: [{ description: 'CORNER STORE 1', accountId: 'fuel', inbound: false }], lines: [L('out', 'CORNER STORE 9', -100n), L('in', 'CORNER STORE 9', 100n)] });
  assert.equal(out.proposals[0]!.accountId, 'fuel');
  assert.notEqual(out.proposals[1]!.accountId, 'fuel');
});

test('a single exact payment is proposed as a match; two candidates are left to the person', () => {
  const accounts = [A('bank', '1000', 'Checking', 'asset')];
  const c = (id: string) => ({ kind: 'payment' as const, id, number: 7, party: 'Acme' });
  const out = suggest({ accounts, lines: [L('a', 'ACME', 100n), L('b', 'ACME', 100n)], matches: new Map([['a', [c('p1')]], ['b', [c('p1'), c('p2')]]]), history: [] });
  assert.equal(out.proposals[0]!.action, 'match');
  assert.equal(out.proposals[1]!.action, 'entry');
});

function world() {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => '2026-06-30' });
  const bank = svc.listAccounts().find((a) => a.code === '1000')!.id;
  const csv = ['Date,Description,Amount,Balance', '2026-05-02,SHELL OIL 12,-40.00,-40.00', '2026-05-03,GODADDY DOMAIN,-15.00,-55.00', '2026-05-04,MYSTERY 1,20.00,-35.00'].join('\n');
  const map = { skipRows: 1, dateColumn: 0, dateFormat: 'ymd', descriptionColumns: [1], amount: { kind: 'signed', column: 2, positiveIs: 'in' }, balanceColumn: 3, numberStyle: 'us' };
  const s = svc.importStatement({ accountId: bank, filename: 'a.csv', csv, mapping: map, openingBalance: '0' });
  return { db, svc, bank, s };
}

test('propose reads only; apply makes drafts and the new accounts, nothing posted, and logs it', () => {
  const { svc, s } = world();
  const before = svc.listAccounts().length;
  const p = svc.proposeBankEntries({ statementId: s.id });
  assert.equal(p.proposals.length, 3);
  assert.equal(svc.listAccounts().length, before, 'proposing creates nothing');
  assert.equal(svc.listLines({ state: 'new' }).total, 3);
  const items = p.proposals.map((x) => ({ lineId: x.lineId, newAccountKey: x.newAccountKey ?? undefined, accountId: x.accountId ?? undefined }));
  const r = svc.applyBankProposals({ newAccounts: p.newAccounts, items });
  assert.deepEqual([r.drafts, r.matched, r.newAccounts], [3, 0, p.newAccounts.length]);
  assert.equal(svc.listLines({ state: 'drafted' }).total, 3);
  assert.ok(svc.listLines({ state: 'drafted' }).lines.every((l) => l.entry?.status === 'draft'));
  assert.equal(svc.checkBooks().ok, true);
});

test('apply is all or nothing: one bad item undoes the new accounts and the other drafts', () => {
  const { svc, s } = world();
  const p = svc.proposeBankEntries({ statementId: s.id });
  const before = svc.listAccounts().length;
  const items = p.proposals.map((x) => ({ lineId: x.lineId, newAccountKey: x.newAccountKey ?? undefined, accountId: x.accountId ?? undefined }));
  items.push({ lineId: items[0]!.lineId, newAccountKey: undefined, accountId: undefined }); // the same line twice, second without an account
  assert.notEqual(code(() => svc.applyBankProposals({ newAccounts: p.newAccounts, items })), 'no error');
  assert.equal(svc.listAccounts().length, before);
  assert.equal(svc.listLines({ state: 'new' }).total, 3);
});

test('a proposed code that is already taken is refused by name, and an unused new account is not created', () => {
  const { svc, s } = world();
  const p = svc.proposeBankEntries({ statementId: s.id });
  const first = p.proposals.find((x) => x.newAccountKey)!;
  const na = p.newAccounts.map((n) => ({ ...n, code: '1000' })); // taken by the bank account
  assert.equal(code(() => svc.applyBankProposals({ newAccounts: na, items: [{ lineId: first.lineId, newAccountKey: first.newAccountKey! }] })), 'duplicate_code');
  const extra = [...p.newAccounts, { key: 'expense:unused', code: '6990', name: 'Unused', type: 'expense' as const, lines: 0 }];
  svc.applyBankProposals({ newAccounts: extra, items: [{ lineId: first.lineId, newAccountKey: first.newAccountKey! }] });
  assert.ok(!svc.listAccounts().some((a) => a.name === 'Unused'));
});
