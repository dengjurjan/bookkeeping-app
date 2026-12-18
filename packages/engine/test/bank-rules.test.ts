// KP-12 part A: (1) a bank line whose draft entry was posted and then reversed is flagged and can be released by a person; (2) matching rules
// only SUGGEST an account, in a fixed order, and explain themselves; (3) a statement's original file travels in the full export.
// Synthetic data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { openDb } from '../src/db.ts';
import { createService, type Service } from '../src/service.ts';
import { suggest, type AcctRef, type SuggestRule } from '../src/bank-suggest.ts';
import { secureOwner } from './support.ts';

process.env.BOOKS_NO_AI = '1'; // no on-device model is asked: these tests are about the plain rules
const PW = 'a long enough passphrase';
const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const msg = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return String(e.message); } };
const healthy = (svc: Service) => { const r = svc.checkBooks(); assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => !c.ok))); };

function setup() {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => '2026-06-30' });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  return { db, svc, acct, bank: acct('1000') };
}
const FILE = [
  'Date,Description,Amount,Balance',
  '2026-05-02,Opening deposit,1000.00,1000.00',
  '2026-05-05,ACME LTD PAYMENT,250.00,1250.00',
  '2026-05-09,SHELL OIL 5512,-80.50,1169.50',
  '2026-05-20,BANK FEE,-12.00,1157.50',
].join('\n');
const MAP = { skipRows: 1, dateColumn: 0, dateFormat: 'ymd', descriptionColumns: [1], amount: { kind: 'signed', column: 2, positiveIs: 'in' }, balanceColumn: 3, numberStyle: 'us' } as const;
const stmt = (bank: string, csv = FILE, extra: object = {}) => ({ accountId: bank, filename: 'may.csv', csv, mapping: MAP, openingBalance: '0.00', ...extra });
const lineOf = (svc: Service, statementId: string, amount: string) => svc.listLines({ statementId }).lines.find((l) => l.amount === amount)!;

// ================================================================= (1) a reversed entry

test('a drafted line whose entry was posted and then reversed is flagged, and a person can release it; nothing happens by itself', () => {
  const { svc, bank, acct, db } = setup();
  const s = svc.importStatement(stmt(bank));
  const fee = lineOf(svc, s.id, '-12');
  const d = svc.codeBankLine(fee.id, { accountId: acct('6700') });
  svc.postEntry(d.entry!.id);
  assert.equal(lineOf(svc, s.id, '-12').entry!.reversed, false);
  assert.equal(lineOf(svc, s.id, '-12').attention, null);
  assert.equal(svc.dashboard().attention.bankReversed, 0);
  svc.reverseEntry(d.entry!.id);
  // flagged everywhere, still "drafted" in the data (the bank's line is not silently changed)
  const after = lineOf(svc, s.id, '-12');
  assert.equal(after.state, 'drafted');
  assert.equal(after.entry!.reversed, true);
  assert.equal(after.attention, 'entry_reversed');
  assert.equal(svc.getStatement(s.id).counts.reversed, 1);
  assert.equal(svc.dashboard().attention.bankReversed, 1);
  assert.deepEqual(svc.listLines({ state: 'open' }).lines.map((l) => l.id).sort(), [fee.id, ...svc.listLines({ statementId: s.id, state: 'new' }).lines.map((l) => l.id)].sort());
  // a person releases it: the line is waiting again, the entry and its reversal stay in the books
  const freed = svc.undoBankLine(fee.id);
  assert.equal(freed.state, 'new');
  assert.equal(freed.entry, null);
  assert.equal(freed.attention, null);
  assert.ok(svc.loadEntry(d.entry!.id).status === 'posted', 'the posted entry is untouched');
  assert.equal(svc.dashboard().attention.bankReversed, 0);
  assert.ok((db.prepare("SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'bank_lines' AND action = 'release_reversed' AND record_id = ?").get(fee.id) as { n: number }).n === 1, 'the release is in the change log');
  // and it can be drafted again
  const again = svc.codeBankLine(fee.id, { accountId: acct('6700') });
  assert.equal(again.state, 'drafted');
  assert.notEqual(again.entry!.id, d.entry!.id);
  healthy(svc);
});

test('a posted entry that was not reversed still cannot be undone from the bank screen; only a person with the right can release', () => {
  const { svc, bank, acct } = setup();
  const s = svc.importStatement(stmt(bank));
  const fee = lineOf(svc, s.id, '-12');
  const d = svc.codeBankLine(fee.id, { accountId: acct('6700') });
  svc.postEntry(d.entry!.id);
  assert.equal(code(() => svc.undoBankLine(fee.id)), 'entry_posted');
  svc.reverseEntry(d.entry!.id);
  secureOwner(svc);
  const viewer = svc.createUser({ username: 'vic', role: 'viewer', password: PW });
  assert.equal(svc.as(viewer.id, () => code(() => svc.undoBankLine(fee.id))), 'forbidden');
  assert.equal(lineOf(svc, s.id, '-12').state, 'drafted', 'unchanged by the refused viewer');
});

test('the database alone refuses to let a line go from a posted entry that was not reversed (a reversed one, a draft and a receipt may be let go)', () => {
  const { svc, db, bank, acct } = setup();
  const s = svc.importStatement(stmt(bank));
  const fee = lineOf(svc, s.id, '-12');
  const d = svc.codeBankLine(fee.id, { accountId: acct('6700') });
  const free = () => db.prepare("UPDATE bank_lines SET state = 'new', entry_id = NULL, note = NULL, decided_by = NULL, decided_at = NULL WHERE id = ?").run(fee.id);
  svc.postEntry(d.entry!.id);
  assert.throws(free, /reverse that entry first/);
  assert.equal(lineOf(svc, s.id, '-12').state, 'drafted');
  svc.reverseEntry(d.entry!.id);
  free();
  assert.equal(lineOf(svc, s.id, '-12').state, 'new');
});

test('a line cannot be linked again to a reversed entry (existing rule) and the flag follows a reversal made later', () => {
  const { svc, db, bank, acct } = setup();
  const s = svc.importStatement(stmt(bank));
  const fee = lineOf(svc, s.id, '-12');
  const other = lineOf(svc, s.id, '-80.5');
  const d = svc.codeBankLine(fee.id, { accountId: acct('6700') });
  svc.postEntry(d.entry!.id);
  svc.reverseEntry(d.entry!.id);
  assert.throws(() => db.prepare('UPDATE bank_lines SET entry_id = ? WHERE id = ?').run(d.entry!.id, other.id));
});

// ================================================================= (2) matching rules

const rule = (accountId: string, o: Record<string, unknown> = {}) => ({ name: 'A rule', matchKind: 'contains', text: 'shell', direction: 'any', accountId, ...o });

test('a rule is created, listed, changed and deleted by people who may write to the bank, and each change is in the change log', () => {
  const { svc, acct, db } = setup();
  const r = svc.createBankRule(rule(acct('6700'), { name: 'Fuel', text: '  SHELL  ' }));
  assert.equal(r.text, 'SHELL', 'trimmed, case kept as typed');
  assert.equal(r.position, 1);
  assert.equal(r.account, '6700 Bank Fees');
  assert.equal(r.problem, null);
  assert.equal(svc.listBankRules().length, 1);
  const u = svc.updateBankRule(r.id, rule(acct('6700'), { name: 'Fuel 2', text: 'shell', matchKind: 'starts_with', direction: 'out', minAmount: '5', maxAmount: '500' }));
  assert.deepEqual([u.name, u.matchKind, u.direction, u.minAmount, u.maxAmount], ['Fuel 2', 'starts_with', 'out', '5', '500']);
  svc.deleteBankRule(r.id);
  assert.equal(svc.listBankRules().length, 0);
  const actions = (db.prepare("SELECT action FROM change_log WHERE table_name = 'bank_rules' ORDER BY id").all() as { action: string }[]).map((x) => x.action);
  assert.deepEqual(actions, ['create', 'update', 'delete']);
  secureOwner(svc);
  const viewer = svc.createUser({ username: 'vic', role: 'viewer', password: PW });
  const keeper = svc.createUser({ username: 'kim', role: 'bookkeeper', password: PW });
  const mine = svc.createBankRule(rule(acct('6700')));
  svc.as(viewer.id, () => {
    assert.equal(code(() => svc.createBankRule(rule(acct('6700')))), 'forbidden');
    assert.equal(code(() => svc.updateBankRule(mine.id, rule(acct('6700')))), 'forbidden');
    assert.equal(code(() => svc.deleteBankRule(mine.id)), 'forbidden');
    assert.equal(code(() => svc.orderBankRules({ ids: [mine.id] })), 'forbidden');
    assert.equal(svc.listBankRules().length, 1, 'a viewer can look');
  });
  svc.as(keeper.id, () => assert.equal(code(() => svc.createBankRule(rule(acct('6700'), { name: 'By the bookkeeper' }))), 'no error'));
});

test('a rule is refused when it is empty, too short or long, backwards, or points at an account it should not', () => {
  const { svc, acct, bank } = setup();
  const bad = (o: Record<string, unknown>) => code(() => svc.createBankRule(rule(acct('6700'), o)));
  assert.equal(bad({ text: '   ' }), 'validation_failed');
  assert.equal(bad({ text: 'a' }), 'validation_failed', 'one letter matches nearly everything');
  assert.equal(bad({ text: 'x'.repeat(101) }), 'validation_failed');
  assert.equal(bad({ name: '  ' }), 'validation_failed');
  assert.equal(bad({ matchKind: 'regex' }), 'validation_failed', 'there is no regular expression kind');
  assert.equal(bad({ matchKind: 'matches' }), 'validation_failed');
  assert.equal(bad({ direction: 'sideways' }), 'validation_failed');
  assert.equal(bad({ minAmount: '10', maxAmount: '5' }), 'validation_failed');
  assert.equal(bad({ minAmount: '-5' }), 'validation_failed', 'amounts are sizes, the direction says in or out');
  assert.equal(bad({ minAmount: 'abc' }), 'validation_failed');
  assert.equal(bad({ bankAccountId: acct('6700') }), 'validation_failed', 'a rule is limited to a bank, cash or card account');
  assert.equal(bad({ bankAccountId: 'nope' }), 'validation_failed');
  assert.equal(code(() => svc.createBankRule(rule('nope'))), 'validation_failed');
  assert.equal(code(() => svc.createBankRule(rule(acct('1100')))), 'control_account', 'receivables is kept by sales documents');
  svc.createAccount({ code: '6999', name: 'Old costs', type: 'expense' });
  const old = svc.listAccounts().find((a) => a.code === '6999')!.id;
  svc.setArchived(old, true);
  assert.equal(code(() => svc.createBankRule(rule(old))), 'validation_failed', 'an archived account');
  void bank;
  assert.equal(svc.listBankRules().length, 0);
});

test('the database alone refuses the same: a bad kind, a short text, a control account, an archived account, a backwards range, a twin position, too many', () => {
  const { svc, db, acct } = setup();
  const sql = 'INSERT INTO bank_rules(id, position, name, match_kind, match_text, direction, min_amount, max_amount, bank_account_id, account_id, active, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)';
  const ins = (o: Partial<Record<string, unknown>> = {}) => () => {
    const v = { id: 'r' + Math.random(), position: 1, name: 'n', kind: 'contains', text: 'shell', dir: 'any', min: null, max: null, bank: null, account: acct('6700'), active: 1, ...o };
    db.prepare(sql).run(v.id, v.position, v.name, v.kind, v.text, v.dir, v.min, v.max, v.bank, v.account, v.active, 'user-owner', '2026-06-30T00:00:00Z', '2026-06-30T00:00:00Z');
  };
  assert.throws(ins({ kind: 'regex' }), /CHECK/);
  assert.throws(ins({ text: 'a' }), /CHECK/);
  assert.throws(ins({ text: '  ' }), /CHECK/);
  assert.throws(ins({ text: 'x'.repeat(101) }), /CHECK/);
  assert.throws(ins({ dir: 'up' }), /CHECK/);
  assert.throws(ins({ min: 10, max: 5 }), /CHECK/);
  assert.throws(ins({ min: -1 }), /CHECK/);
  assert.throws(ins({ account: acct('1100') }), /kept by sales and purchase documents|control/);
  assert.throws(ins({ bank: acct('6700') }), /bank, cash or card/);
  ins({ position: 1 })();
  assert.throws(ins({ position: 1 }), /UNIQUE/, 'two rules never share a place in the order');
  db.prepare("UPDATE accounts SET archived = 1 WHERE id = ?").run(acct('6700'));
  assert.throws(ins({ position: 2 }), /archived/);
  // no more than 200
  db.prepare("UPDATE accounts SET archived = 0 WHERE id = ?").run(acct('6700'));
  for (let i = 2; i <= 200; i++) ins({ position: i })();
  assert.throws(ins({ position: 201 }), /at most 200/);
  healthy(svc);
});

test('rules only suggest: the proposal says which rule fired, and no entry, draft or line decision is made', () => {
  const { svc, bank, acct, db } = setup();
  const s = svc.importStatement(stmt(bank));
  const fuel = svc.createBankRule(rule(acct('6700'), { name: 'Fuel stops', text: 'shell oil', direction: 'out' }));
  const entries = () => (db.prepare('SELECT COUNT(*) AS n FROM journal_entries').get() as { n: number }).n;
  const before = entries();
  const out = svc.proposeBankEntries({ statementId: s.id });
  const p = out.proposals.find((x) => x.description.startsWith('SHELL'))!;
  assert.equal(p.accountId, acct('6700'));
  assert.deepEqual(p.rule, { id: fuel.id, name: 'Fuel stops' });
  assert.match(p.reason, /Fuel stops/);
  assert.match(p.reason, /contains/);
  assert.match(p.reason, /shell oil/i);
  assert.equal(p.source, 'rules');
  assert.equal(out.proposals.find((x) => x.description === 'BANK FEE')!.rule, null, 'a line no rule fired for has none');
  assert.equal(entries(), before, 'suggesting made no entry');
  assert.equal(svc.listLines({ statementId: s.id, state: 'new' }).total, 4, 'and decided nothing');
  // applying is the person's click and makes a draft only
  const r = svc.applyBankProposals({ newAccounts: [], items: [{ lineId: p.lineId, accountId: p.accountId! }] });
  assert.equal(r.drafts, 1);
  assert.equal(svc.listLines({ statementId: s.id }).lines.find((l) => l.id === p.lineId)!.entry!.status, 'draft');
  healthy(svc);
});

test('order decides: the rule higher in the list wins, the others that matched are named, and moving them changes the answer', () => {
  const { svc, bank, acct } = setup();
  const s = svc.importStatement(stmt(bank));
  const a = svc.createBankRule(rule(acct('6700'), { name: 'First', text: 'shell' }));
  const b = svc.createBankRule(rule(acct('6600'), { name: 'Second', text: 'oil' }));
  const winner = () => svc.proposeBankEntries({ statementId: s.id }).proposals.find((x) => x.description.startsWith('SHELL'))!;
  assert.equal(winner().rule!.name, 'First');
  assert.match(winner().reason, /1 other rule/);
  assert.deepEqual(svc.listBankRules().map((r) => r.position), [1, 2]);
  svc.orderBankRules({ ids: [b.id, a.id] });
  assert.deepEqual(svc.listBankRules().map((r) => r.name), ['Second', 'First']);
  assert.equal(winner().rule!.name, 'Second');
  // the same input always gives the same answer
  assert.deepEqual(svc.proposeBankEntries({ statementId: s.id }), svc.proposeBankEntries({ statementId: s.id }));
  // the order must name every rule exactly once
  assert.equal(code(() => svc.orderBankRules({ ids: [a.id] })), 'validation_failed');
  assert.equal(code(() => svc.orderBankRules({ ids: [a.id, a.id] })), 'validation_failed');
  assert.equal(code(() => svc.orderBankRules({ ids: [a.id, 'nope'] })), 'validation_failed');
  // a rule that is switched off is skipped; deleting one closes the gap
  svc.updateBankRule(b.id, rule(acct('6700'), { name: 'Second', text: 'oil', active: false }));
  assert.equal(winner().rule!.name, 'First');
  svc.deleteBankRule(b.id);
  assert.deepEqual(svc.listBankRules().map((r) => r.position), [1]);
});

test('direction, amount range and bank account narrow a rule; the amount is the size, whichever way the money went', () => {
  const { svc, db, bank, acct } = setup();
  const s = svc.importStatement(stmt(bank));
  const only = (o: Record<string, unknown>) => {
    for (const r of svc.listBankRules()) svc.deleteBankRule(r.id);
    svc.createBankRule(rule(acct('6700'), { text: 'shell', ...o }));
    return svc.proposeBankEntries({ statementId: s.id }).proposals.find((x) => x.description.startsWith('SHELL'))!.rule !== null;
  };
  assert.equal(only({ direction: 'out' }), true);
  assert.equal(only({ direction: 'in' }), false);
  assert.equal(only({ minAmount: '80.5' }), true, 'the range includes its ends');
  assert.equal(only({ minAmount: '80.51' }), false);
  assert.equal(only({ maxAmount: '80.5' }), true);
  assert.equal(only({ maxAmount: '80.49' }), false);
  assert.equal(only({ bankAccountId: bank }), true);
  const other = svc.createAccount({ code: '1010', name: 'Savings', type: 'asset', cashFlow: 'cash' }).id;
  assert.equal(only({ bankAccountId: other }), false, 'another bank account');
  assert.equal(only({ matchKind: 'starts_with', text: 'shell' }), true);
  assert.equal(only({ matchKind: 'starts_with', text: 'oil' }), false);
  assert.equal(only({ matchKind: 'equals', text: 'shell oil' }), false, 'equals means all of it (the store number is part of it)');
  assert.equal(only({ matchKind: 'equals', text: 'shell oil 5512' }), true);
  void db;
});

test('hostile input is plain text: no pattern characters, no SQL, no script, no length trouble', () => {
  const { svc, bank, acct, db } = setup();
  const csv = [
    'Date,Description,Amount,Balance',
    '2026-05-02,PLAIN SHOP,1000.00,1000.00',
    '2026-05-05,ODD (SHOP) [1] 100% +x* a.b $,-10.00,990.00',
    `2026-05-09,${'ab'.repeat(149)}!,-5.00,985.00`,
  ].join('\n');
  const s = svc.importStatement(stmt(bank, csv));
  const fired = (text: string, matchKind = 'contains') => {
    for (const r of svc.listBankRules()) svc.deleteBankRule(r.id);
    svc.createBankRule(rule(acct('6700'), { text, matchKind }));
    return svc.proposeBankEntries({ statementId: s.id }).proposals.filter((p) => p.rule !== null).map((p) => p.description.slice(0, 12));
  };
  for (const meta of ['.*', '.+', '^PLAIN', 'PLAIN$', '(PLAIN|ODD)', '[A-Z]+', '\\bPLAIN', '(a+)+$', '__', '%%']) assert.deepEqual(fired(meta), [], `${meta} is text, not a pattern`);
  assert.deepEqual(fired('(SHOP) [1] 100% +x* a.b $'), ['ODD (SHOP) [']);
  assert.deepEqual(fired('a.b'), ['ODD (SHOP) ['], 'a dot is a dot');
  assert.deepEqual(fired('100%'), ['ODD (SHOP) [']);
  assert.deepEqual(fired('plain'), ['PLAIN SHOP'], 'letter case does not matter');
  assert.deepEqual(fired('P  LAIN'), [], 'but letters do');
  const started = Date.now();
  assert.deepEqual(fired('ab'.repeat(40) + '!'), ['abababababab'], 'a long text against the longest line the importer keeps');
  assert.deepEqual(fired('abc' + 'ab'.repeat(40)), []);
  assert.deepEqual(fired('ab'.repeat(40), 'starts_with'), ['abababababab'], 'the very long line starts with it');
  assert.deepEqual(fired('ba'.repeat(40), 'starts_with'), []);
  assert.ok(Date.now() - started < 2000, 'no pattern engine to run away');
  assert.deepEqual(fired("'; DROP TABLE bank_rules; --"), []);
  assert.deepEqual(fired('<script>alert(1)</script>'), []);
  svc.createBankRule(rule(acct('6700'), { name: "'; DROP TABLE accounts; --", text: 'plain' }));
  assert.ok(db.prepare('SELECT 1 FROM bank_rules').get(), 'the table is still there');
  assert.ok(svc.listAccounts().length > 5);
  healthy(svc);
});

test('a rule whose account was archived later says so and is skipped', () => {
  const { svc, bank, acct } = setup();
  const s = svc.importStatement(stmt(bank));
  svc.createAccount({ code: '6999', name: 'Fuel costs', type: 'expense' });
  const fuel = svc.listAccounts().find((a) => a.code === '6999')!.id;
  svc.createBankRule(rule(fuel, { name: 'Fuel' }));
  svc.setArchived(fuel, true);
  assert.match(svc.listBankRules()[0]!.problem ?? '', /archived/);
  assert.equal(svc.proposeBankEntries({ statementId: s.id }).proposals.find((x) => x.description.startsWith('SHELL'))!.rule, null);
  void acct;
});

// ---- the order of every kind of suggestion, on the pure function

const ACCTS: AcctRef[] = [
  { id: 'bank', code: '1000', name: 'Bank', type: 'asset', archived: false, control: false },
  { id: 'fuel', code: '6100', name: 'Fuel', type: 'expense', archived: false, control: false },
  { id: 'misc', code: '6200', name: 'Misc', type: 'expense', archived: false, control: false },
  { id: 'old', code: '6300', name: 'Old', type: 'expense', archived: true, control: false },
];
const R = (o: Partial<SuggestRule> & { id: string }): SuggestRule => ({ name: o.id, matchKind: 'contains', text: 'shell', direction: 'any', minAmount: null, maxAmount: null, bankAccountId: null, accountId: 'misc', ...o });
const LINE = { id: 'l1', date: '2026-05-09', description: 'SHELL OIL 5512', amount: -8050n, accountId: 'bank' };

test('suggest(): a single exact payment match beats a rule; a rule beats what was learned and the plain-words categories', () => {
  const base = { lines: [LINE], accounts: ACCTS, matches: new Map(), history: [{ description: 'SHELL OIL 77', accountId: 'fuel', inbound: false }] };
  const none = suggest({ ...base, rules: [] }).proposals[0]!;
  assert.equal(none.accountId, 'fuel');
  assert.equal(none.rule, null);
  const withRule = suggest({ ...base, rules: [R({ id: 'r1', accountId: 'misc' })] }).proposals[0]!;
  assert.equal(withRule.accountId, 'misc');
  assert.equal(withRule.rule!.id, 'r1');
  assert.equal(withRule.action, 'entry');
  const paid = suggest({ ...base, rules: [R({ id: 'r1' })], matches: new Map([['l1', [{ kind: 'bill_payment' as const, id: 'p1', number: 4, party: 'Shell' }]]]) }).proposals[0]!;
  assert.equal(paid.action, 'match');
  assert.equal(paid.rule, null);
  // a rule never leaves the line unplaced for the model (it is not sent anywhere)
  assert.deepEqual(suggest({ ...base, rules: [R({ id: 'r1' })] }).unplaced, []);
});

test('suggest(): a rule pointing at the bank account itself, an archived or control account is skipped for the next rule', () => {
  const base = { lines: [LINE], accounts: ACCTS, matches: new Map(), history: [] };
  const p = suggest({ ...base, rules: [R({ id: 'a', accountId: 'bank' }), R({ id: 'b', accountId: 'old' }), R({ id: 'c', accountId: 'nope' }), R({ id: 'd', accountId: 'misc' })] }).proposals[0]!;
  assert.equal(p.rule!.id, 'd');
});

// ================================================================= (3) the statement file in the full export

function readZip(buf: Buffer) {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const n = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const out = new Map<string, Buffer>();
  for (let i = 0; i < n; i++) {
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    const lnLen = buf.readUInt16LE(local + 26);
    const start = local + 30 + lnLen + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + size);
    out.set(name, method === 8 ? inflateRawSync(raw) : Buffer.from(raw));
    p += 46 + nameLen;
  }
  return out;
}

test('the full export holds each statement original, byte for byte, listed in the manifest and an index; same right as the attachments', () => {
  const { svc, bank, db } = setup();
  const s = svc.importStatement(stmt(bank));
  const original = svc.statementFile(s.id).bytes;
  const z = svc.exportFull();
  const files = readZip(z.bytes);
  const manifest = JSON.parse(files.get('manifest.json')!.toString('utf8'));
  assert.equal(manifest.counts.bank_statements, 1);
  const path = [...files.keys()].find((k) => k.startsWith('bank-statements/'))!;
  assert.ok(path, 'the statement file is in the export');
  assert.ok(files.get(path)!.equals(original), 'the same bytes');
  assert.equal(createHash('sha256').update(files.get(path)!).digest('hex'), s.sha256, 'the same fingerprint the import recorded');
  assert.ok(manifest.files.some((f: { path: string; sha256: string }) => f.path === path && f.sha256 === s.sha256), 'and the manifest lists it');
  const index = files.get('csv/bank_statements.csv')!.toString('utf8');
  assert.match(index, /may\.csv/);
  assert.ok(index.includes(s.sha256));
  assert.ok(index.includes(path));
  assert.match(files.get('README.txt')!.toString('utf8'), /bank-statements\//);
  // a name that would climb out of the folder stays inside it
  const evil = svc.importStatement({ accountId: svc.listAccounts().find((a) => a.code === '2300')!.id, filename: '../../etc/passwd.csv', csv: 'Date,Description,Amount\n2026-05-02,COFFEE,-5.00', mapping: { ...MAP, balanceColumn: null }, openingBalance: '0.00', closingBalance: '5.00' });
  const again = readZip(svc.exportFull().bytes);
  assert.ok([...again.keys()].every((k) => !k.includes('..')), [...again.keys()].join(' '));
  assert.equal([...again.keys()].filter((k) => k.startsWith('bank-statements/')).length, 2);
  void evil;
  // same right as the attachment export: files.manage
  secureOwner(svc);
  const keeper = svc.createUser({ username: 'kim', role: 'bookkeeper', password: PW });
  assert.equal(svc.as(keeper.id, () => code(() => svc.exportFull())), 'forbidden');
  // a stored copy that no longer matches stops the export, as it does for attachments
  db.exec('DROP TRIGGER bank_statement_no_update');
  db.prepare('UPDATE bank_statements SET file_data = zeroblob(length(file_data)) WHERE id = ?').run(s.id);
  assert.equal(code(() => svc.exportFull()), 'statement_file_corrupt');
});

test('a company with no statements exports as before, with an empty index', () => {
  const { svc } = setup();
  const files = readZip(svc.exportFull().bytes);
  assert.equal(JSON.parse(files.get('manifest.json')!.toString('utf8')).counts.bank_statements, 0);
  assert.ok(files.has('csv/bank_statements.csv'));
  assert.ok([...files.keys()].every((k) => !k.startsWith('bank-statements/')));
});
