// A card payment is on two statements (the bank's and the card's). It must be entered once, whichever way they are imported. Made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService, type Service } from '../src/service.ts';

process.env.BOOKS_NO_AI = '1';
const MAP = { skipRows: 1, dateColumn: 0, dateFormat: 'ymd', descriptionColumns: [1], amount: { kind: 'signed', column: 2, positiveIs: 'in' }, balanceColumn: null, numberStyle: 'us' } as const;
const file = (date: string, text: string, amount: string) => `Date,Description,Amount\n${date},${text},${amount}`;

function setup() {
  const svc = createService(openDb(':memory:'), { today: () => '2026-06-30' });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const bank = acct('1000'), card = acct('2300');
  const load = (accountId: string, csv: string, closingBalance: string) => svc.importStatement({ accountId, filename: 'x.csv', csv, mapping: MAP, openingBalance: '0.00', closingBalance });
  const bankFile = () => load(bank, file('2026-05-09', 'AMEX EPAYMENT ACH PMT', '-500.00'), '-500.00');
  const cardFile = () => load(card, file('2026-05-07', 'MOBILE PAYMENT - THANK YOU', '500.00'), '-500.00');
  return { svc, bank, card, acct, bankFile, cardFile };
}
/** Everything the review screen would send if the person pressed the button without changing anything. */
function applyAsProposed(svc: Service, statementId?: string) {
  const r = svc.proposeBankEntries(statementId ? { statementId } : {});
  const items = r.proposals.map((p) => p.action === 'link' ? { lineId: p.lineId, ...(p.linkEntryId ? { entryId: p.linkEntryId } : { linkLineId: p.linkLineId! }) }
    : p.newAccountKey ? { lineId: p.lineId, newAccountKey: p.newAccountKey } : { lineId: p.lineId, accountId: p.accountId! });
  return svc.applyBankProposals({ newAccounts: r.newAccounts, items });
}
const once = (svc: Service) => {
  assert.equal(svc.listEntries().length, 1, 'one payment, one entry');
  const lines = svc.listLines({}).lines;
  assert.deepEqual(lines.map((l) => l.state), ['drafted', 'drafted'], 'both statement lines are accounted for');
  assert.equal(new Set(lines.map((l) => l.entry!.id)).size, 1);
  const r = svc.checkBooks(); assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => !c.ok)));
};

for (const posted of [false, true]) {
  test(`the bank statement first (entry ${posted ? 'posted' : 'still a draft'}), then the card statement`, () => {
    const s = setup();
    const b = s.bankFile();
    const line = s.svc.listLines({ statementId: b.id }).lines[0]!;
    const d = s.svc.codeBankLine(line.id, { accountId: s.card });
    if (posted) s.svc.postEntry(d.entry!.id);
    const c = s.cardFile();
    assert.equal(applyAsProposed(s.svc, c.id).linked, 1);
    once(s.svc);
  });
}

test('the entry names both statement lines it stands for', () => {
  const s = setup();
  s.bankFile(); s.cardFile(); applyAsProposed(s.svc);
  assert.deepEqual(s.svc.listEntries()[0]!.onStatements.map((l) => l.account), ['2300 Credit Card', '1000 Cash and Bank']);
});

test('both statements waiting at the same time make one entry', () => {
  const s = setup();
  s.bankFile(); s.cardFile();
  const r = applyAsProposed(s.svc);
  assert.equal(r.drafts, 1); assert.equal(r.linked, 1);
  once(s.svc);
});

test('letting go of the second line keeps the entry; a second real payment is its own entry', () => {
  const s = setup();
  s.bankFile(); s.cardFile(); applyAsProposed(s.svc);
  const second = s.svc.listLines({ accountId: s.card }).lines[0]!;
  s.svc.undoBankLine(second.id);
  assert.equal(s.svc.listEntries().length, 1);
  assert.equal(s.svc.bankLineSuggestions(second.id)[0]!.kind, 'transfer');
});

test('a payment entered once from each statement is reported by Check my books', () => {
  const s = setup();
  const b = s.bankFile(), c = s.cardFile();
  s.svc.codeBankLine(s.svc.listLines({ statementId: b.id }).lines[0]!.id, { accountId: s.card });
  s.svc.codeBankLine(s.svc.listLines({ statementId: c.id }).lines[0]!.id, { accountId: s.bank });
  const r = s.svc.checkBooks();
  assert.equal(r.ok, false);
  assert.match(r.checks.find((x) => x.id === 'bank_twice')!.detail, /^1 look entered twice/);
});

for (const posted of [true, false]) {
  test(`a payment entered twice is listed, and removing the card's copy leaves one (${posted ? 'posted' : 'drafts'})`, () => {
    const s = setup();
    const b = s.bankFile(), c = s.cardFile();
    const first = s.svc.codeBankLine(s.svc.listLines({ statementId: b.id }).lines[0]!.id, { accountId: s.card });
    const second = s.svc.codeBankLine(s.svc.listLines({ statementId: c.id }).lines[0]!.id, { accountId: s.bank });
    if (posted) { s.svc.postEntry(first.entry!.id); s.svc.postEntry(second.entry!.id); }
    const [pair, ...more] = s.svc.listEnteredTwice();
    assert.equal(more.length, 0);
    assert.equal(pair!.keep.entryId, first.entry!.id);
    assert.equal(pair!.drop.entryId, second.entry!.id);
    assert.throws(() => s.svc.fixEnteredTwice({ pairs: [{ keepEntryId: second.entry!.id, dropEntryId: first.entry!.id }] }), /changed/);
    assert.deepEqual(s.svc.fixEnteredTwice({ pairs: [{ keepEntryId: pair!.keep.entryId, dropEntryId: pair!.drop.entryId }] }), posted ? { reversed: 1, deleted: 0 } : { reversed: 0, deleted: 1 });
    assert.equal(s.svc.listEnteredTwice().length, 0);
    assert.deepEqual(s.svc.listLines({}).lines.map((l) => l.entry!.id), [first.entry!.id, first.entry!.id]);
    const r = s.svc.checkBooks(); assert.equal(r.ok, true, JSON.stringify(r.checks.filter((x) => !x.ok)));
  });
}

test('when the copies name different accounts, the one that stands for both lines is kept and the pair is marked', () => {
  const s = setup();
  const b = s.bankFile(), c = s.cardFile();
  const bankEntry = s.svc.codeBankLine(s.svc.listLines({ statementId: b.id }).lines[0]!.id, { accountId: s.acct('2500') });
  const cardEntry = s.svc.codeBankLine(s.svc.listLines({ statementId: c.id }).lines[0]!.id, { accountId: s.bank });
  s.svc.postEntry(bankEntry.entry!.id); s.svc.postEntry(cardEntry.entry!.id);
  const [pair] = s.svc.listEnteredTwice();
  assert.equal(pair!.sameAccounts, false);
  assert.equal(pair!.keep.entryId, cardEntry.entry!.id);
  assert.equal(s.svc.fixEnteredTwice({ pairs: [{ keepEntryId: pair!.keep.entryId, dropEntryId: pair!.drop.entryId }] }).reversed, 1);
  assert.equal(s.svc.checkBooks().ok, true);
});

test('money paid out of an account is not taken for the transfer that funded it', () => {
  const s = setup();
  const b = s.bankFile();
  s.svc.codeBankLine(s.svc.listLines({ statementId: b.id }).lines[0]!.id, { accountId: s.card });
  // the card then spends the same amount: it came in by that transfer, this is it going out
  const c = s.svc.importStatement({ accountId: s.card, filename: 'y.csv', csv: file('2026-05-10', 'HARDWARE STORE', '-500.00'), mapping: MAP, openingBalance: '0.00', closingBalance: '500.00' });
  const [p] = s.svc.proposeBankEntries({ statementId: c.id }).proposals;
  assert.equal(p!.action === 'link', false);
  assert.doesNotMatch(JSON.stringify(p), /duplicate/i);
});
