// Bank and card statements (M10a). The tests try to get a wrong statement saved, a line decided twice, a link left stale, and the
// books made untrue, through the engine and then straight through the database, and require every attempt to be refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, type Db } from '../src/db.ts';
import { createWorkspace } from '../src/workspace.ts';
import { createApp } from '../src/server.ts';
import { createService, type Service } from '../src/service.ts';
import { detectDelimiter, orderAndCheck, parseDate, parseMoney, readTable, type ReadLine } from '../src/bank-read.ts';
import { parseAmount, type BankMapping } from '../../shared/src/index.ts';
import { secureOwner } from './support.ts';
import { removeDir } from './remove-dir.ts';
import { createServer, fetch } from './secure.ts';

const PW = 'a long enough passphrase';
const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const healthy = (svc: Service) => { const r = svc.checkBooks(); assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => !c.ok))); };
const M = (s: string) => parseAmount(s);

function setup(today = '2026-06-30') {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => today });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const bank = acct('1000');
  const card = acct('2300');
  const cust = svc.createCustomer({ name: 'Acme Ltd', termsDays: 30 });
  const vendor = svc.createVendor({ name: 'Parts Co', termsDays: 30 });
  return { db, svc, acct, bank, card, cust, vendor };
}

/** A typical bank file: date, description, amount, running balance. Newest last. */
const FILE = [
  'Date,Description,Amount,Balance',
  '2026-05-02,Opening deposit,1000.00,1000.00',
  '2026-05-05,ACME LTD PAYMENT,250.00,1250.00',
  '2026-05-09,PARTS CO,-80.50,1169.50',
  '2026-05-20,BANK FEE,-12.00,1157.50',
].join('\n');
const MAP = { skipRows: 1, dateColumn: 0, dateFormat: 'ymd', descriptionColumns: [1], amount: { kind: 'signed', column: 2, positiveIs: 'in' }, balanceColumn: 3, numberStyle: 'us' } as const;
const stmt = (bank: string, csv = FILE, extra: object = {}, mapping: object = MAP) => ({ accountId: bank, filename: 'may.csv', csv, mapping, openingBalance: '0.00', ...extra });

// ================================================================= the reader on its own

test('amounts: styles, brackets, trailing minus, currency symbols; nonsense is refused', () => {
  assert.equal(parseMoney('1,234.56', 'us'), M('1234.56'));
  assert.equal(parseMoney('1.234,56', 'eu'), M('1234.56'));
  assert.equal(parseMoney('12,50', 'eu'), M('12.50'));
  assert.equal(parseMoney('(45.00)', 'us'), M('-45'));
  assert.equal(parseMoney('45.00-', 'us'), M('-45'));
  assert.equal(parseMoney('-$3.10', 'us'), M('-3.10'));
  assert.equal(parseMoney('$ 1 000.00', 'us'), M('1000'));
  assert.equal(parseMoney('.5', 'us'), M('0.5'));
  for (const bad of ['', 'abc', '1.2.3', '12 EUR x', '1e5']) assert.throws(() => parseMoney(bad, 'us'), Error, bad);
  assert.throws(() => parseMoney('1,5', 'plain'), /comma/);
});

test('dates: only the chosen order is read, real dates only', () => {
  assert.equal(parseDate('2026-05-09', 'ymd'), '2026-05-09');
  assert.equal(parseDate('09/05/2026', 'dmy'), '2026-05-09');
  assert.equal(parseDate('05/09/2026', 'mdy'), '2026-05-09');
  assert.equal(parseDate('9.5.26', 'dmy'), '2026-05-09');
  assert.equal(parseDate('2026-05-09 14:30:00', 'ymd'), '2026-05-09');
  assert.equal(parseDate('29/02/2028', 'dmy'), '2028-02-29');
  for (const [s, f] of [['29/02/2026', 'dmy'], ['13/13/2026', 'mdy'], ['2026-02-30', 'ymd'], ['May 9', 'ymd'], ['31/04/2026', 'dmy']] as const)
    assert.throws(() => parseDate(s, f), Error, s);
  // the same text is two different days in two orders: it is never guessed
  assert.notEqual(parseDate('03/04/2026', 'dmy'), parseDate('03/04/2026', 'mdy'));
});

test('delimiter: comma, semicolon or tab, ignoring commas inside quotes', () => {
  assert.equal(detectDelimiter('a,b,c\n1,2,3\n'), ',');
  assert.equal(detectDelimiter('a;b;c\n1;2,5;3\n'), ';');
  assert.equal(detectDelimiter('a\tb\tc\n1\t2\t3\n'), '\t');
  assert.equal(detectDelimiter('"x, y",z\n"1,2",3\n'), ',');
});

test('a row that cannot be read is named with its text; rows without a date and amount are ignored', () => {
  const rows = [['Date', 'Desc', 'Amt'], ['', 'Statement for May', ''], ['2026-05-02', 'ok', '5.00'], ['2026-13-40', 'bad date', '1.00'], ['2026-05-03', 'bad amount', 'twelve'], ['', 'Closing balance', ''], ['2026-05-04', 'zero', '0.00']];
  const r = readTable(rows, { skipRows: 1, dateColumn: 0, dateFormat: 'ymd', descriptionColumns: [1], amount: { kind: 'signed', column: 2, positiveIs: 'in' }, numberStyle: 'us' });
  assert.equal(r.lines.length, 1);
  assert.equal(r.ignoredRows, 3, 'the title row, the footer and the zero line');
  assert.equal(r.issues.length, 2);
  assert.match(r.issues[0]!.message, /Row 4 \(2026-13-40 \| bad date \| 1\.00\)/);
  assert.match(r.issues[1]!.message, /twelve/);
});

test('split columns: both filled, or a negative in a money column, is refused', () => {
  const m: BankMapping = { skipRows: 0, dateColumn: 0, dateFormat: 'ymd', descriptionColumns: [1], amount: { kind: 'split', outColumn: 2, inColumn: 3 }, numberStyle: 'us' };
  const r = readTable([['2026-05-01', 'a', '5.00', ''], ['2026-05-02', 'b', '', '7.00'], ['2026-05-03', 'both', '1.00', '2.00'], ['2026-05-04', 'neg', '-1.00', '']], m);
  assert.deepEqual(r.lines.map((l) => l.amount), [M('-5'), M('7')]);
  assert.equal(r.issues.length, 2);
});

test('order and running balance: newest-first is turned around; a balance that does not follow is found; a card may print owed as plus or minus', () => {
  const L = (date: string, amount: string, balance: string): ReadLine => ({ seq: 0, date, description: 'x', amount: M(amount), balance: M(balance), raw: '' });
  const asc = [L('2026-01-01', '100', '100'), L('2026-01-02', '-30', '70'), L('2026-01-03', '5', '75')];
  assert.equal(orderAndCheck(asc, 1).breaks.length, 0);
  const desc = [...asc].reverse();
  const turned = orderAndCheck(desc, 1);
  assert.equal(turned.breaks.length, 0);
  assert.deepEqual(turned.lines.map((l) => l.date), ['2026-01-01', '2026-01-02', '2026-01-03']);
  assert.match(turned.note ?? '', /newest first/);
  const broken = [L('2026-01-01', '100', '100'), L('2026-01-02', '-30', '71'), L('2026-01-03', '5', '76')];
  const b = orderAndCheck(broken, 1);
  assert.equal(b.breaks[0]!.index, 1);
  assert.equal(b.breaks[0]!.expected, M('70'));
  // a card (a liability) printing the amount owed as a plus: charges (-) raise it
  const cardOwedPlus = [L('2026-01-01', '-40', '40'), L('2026-01-02', '-10', '50'), L('2026-01-03', '25', '25')];
  const c = orderAndCheck(cardOwedPlus, -1);
  assert.equal(c.breaks.length, 0);
  assert.equal(c.lines[2]!.balance, M('-25'), 'stored as the effect on the account: owing 25 is minus 25');
  assert.equal(c.note, null);
  // and printing it as a minus is also understood, and said so
  const cardOwedMinus = [L('2026-01-01', '-40', '-40'), L('2026-01-02', '-10', '-50'), L('2026-01-03', '25', '-25')];
  assert.match(orderAndCheck(cardOwedMinus, -1).note ?? '', /opposite/);
});

// ================================================================= importing

test('a statement is read, checked and saved; balances come from the file; the books stay healthy', () => {
  const { svc, bank } = setup();
  const pre = svc.previewStatement(stmt(bank));
  assert.equal(pre.ok, true, JSON.stringify(pre.issues));
  assert.deepEqual([pre.lineCount, pre.opening, pre.closing, pre.periodFrom, pre.periodTo], [4, '0', '1157.5', '2026-05-02', '2026-05-20']);
  assert.equal(svc.listStatements().length, 0, 'a preview saves nothing');

  const s = svc.importStatement(stmt(bank));
  assert.deepEqual([s.lineCount, s.opening, s.closing, s.counts.new, s.removable], [4, '0', '1157.5', 4, true]);
  const lines = svc.listLines({ statementId: s.id }).lines;
  assert.equal(lines.length, 4);
  assert.deepEqual(lines.map((l) => l.amount).sort(), ['-12', '-80.5', '1000', '250'].sort());
  assert.ok(lines.every((l) => l.state === 'new'));
  healthy(svc);
  assert.equal(svc.statementFile(s.id).bytes.toString('utf8'), FILE, 'the original file is kept, byte for byte');
});

test('the statement must add up: a wrong closing balance is refused with the difference, and nothing is saved', () => {
  const { svc, bank, db } = setup();
  const r = svc.previewStatement(stmt(bank, FILE, { closingBalance: '1157.51' }));
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => /closing balance you entered/.test(i.message)), 'disagrees with the running balance');
  const noBalanceFile = 'Date,Description,Amount\n2026-05-02,a,100.00\n2026-05-03,b,-40.00\n';
  const map = { ...MAP, balanceColumn: null };
  const bad = svc.previewStatement(stmt(bank, noBalanceFile, { openingBalance: '0', closingBalance: '61.00' }, map));
  assert.equal(bad.ok, false);
  assert.match(bad.issues.map((i) => i.message).join(' '), /does not add up.*1 is (missing from|too much in) the lines/);
  assert.equal(code(() => svc.importStatement(stmt(bank, noBalanceFile, { openingBalance: '0', closingBalance: '61.00' }, map))), 'statement_refused');
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM bank_statements').get() as any).n, 0);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM bank_lines').get() as any).n, 0);
  // right numbers go through
  assert.equal(svc.importStatement(stmt(bank, noBalanceFile, { openingBalance: '0', closingBalance: '60.00' }, map)).closing, '60');
});

test('without a running balance the person must give both balances', () => {
  const { svc, bank } = setup();
  const csv = 'Date,Description,Amount\n2026-05-02,a,100.00\n';
  const r = svc.previewStatement({ accountId: bank, filename: 'x.csv', csv, mapping: { ...MAP, balanceColumn: null } });
  assert.equal(r.ok, false);
  assert.match(r.issues.map((i) => i.message).join(' '), /Enter the opening and the closing balance/);
});

test('a running balance that does not follow names the first bad row', () => {
  const { svc, bank } = setup();
  const csv = FILE.replace('1169.50', '1196.50'); // one digit swapped
  const r = svc.previewStatement(stmt(bank, csv));
  assert.equal(r.ok, false);
  assert.match(r.issues[0]!.message, /PARTS CO.*should be 1169\.5 but the file says 1196\.5/);
});

test('a misread sign or amount cannot hide: flipping the sign setting breaks the totals', () => {
  const { svc, bank } = setup();
  const r = svc.previewStatement(stmt(bank, FILE, {}, { ...MAP, amount: { kind: 'signed', column: 2, positiveIs: 'out' } }));
  assert.equal(r.ok, false, 'a mirror-image reading is consistent, so it must be confirmed by the person');
  assert.match(r.issues.map((i) => i.message).join(' '), /opposite way/);
  // typing the closing balance as printed settles it: the mirror reading then disagrees with the file
  assert.equal(svc.previewStatement(stmt(bank, FILE, { closingBalance: '1157.50' }, { ...MAP, amount: { kind: 'signed', column: 2, positiveIs: 'out' } })).ok, false);
});

test('semicolons and European numbers, split money columns, newest first', () => {
  const { svc, bank } = setup();
  const csv = ['Datum;Text;Ausgang;Eingang;Saldo', '20.05.2026;Gebühr;12,00;;1.157,50', '09.05.2026;Parts;80,50;;1.169,50', '05.05.2026;Acme;;250,00;1.250,00', '02.05.2026;Einzahlung;;1.000,00;1.000,00'].join('\n');
  const map = { skipRows: 1, dateColumn: 0, dateFormat: 'dmy', descriptionColumns: [1], amount: { kind: 'split', outColumn: 2, inColumn: 3 }, balanceColumn: 4, numberStyle: 'eu' };
  const r = svc.previewStatement(stmt(bank, csv, {}, map));
  assert.equal(r.ok, true, JSON.stringify(r.issues));
  assert.equal(r.delimiter, ';');
  assert.deepEqual([r.opening, r.closing, r.lines[0]!.date, r.lines[3]!.date], ['0', '1157.5', '2026-05-02', '2026-05-20']);
  assert.match(r.notes.join(' '), /newest first/);
});

test('the same file twice is refused; an overlapping statement needs its repeated lines skipped, and then still adds up', () => {
  const { svc, bank } = setup();
  const first = svc.importStatement(stmt(bank));
  assert.equal(svc.previewStatement(stmt(bank)).ok, false);
  assert.match(svc.previewStatement(stmt(bank)).issues[0]!.message, /already imported/);
  // a second statement that repeats the last two lines and adds one
  const second = ['Date,Description,Amount,Balance', '2026-05-09,PARTS CO,-80.50,1169.50', '2026-05-20,BANK FEE,-12.00,1157.50', '2026-05-28,ACME LTD PAYMENT,100.00,1257.50'].join('\n');
  const p = svc.previewStatement(stmt(bank, second, { openingBalance: undefined }));
  assert.equal(p.ok, false);
  assert.match(p.issues.map((i) => i.message).join(' '), /2 of these lines are already in the books/);
  const s = svc.importStatement(stmt(bank, second, { openingBalance: undefined, skipDuplicates: true }));
  assert.deepEqual([s.lineCount, s.skippedCount, s.opening, s.closing], [1, 2, '1250', '1257.5']);
  assert.equal(svc.listLines({ accountId: bank }).total, 5, 'four from the first, one new');
  healthy(svc);
  assert.equal(first.counts.new, 4);
});

test('identical lines on the same day inside one file are both kept', () => {
  const { svc, bank } = setup();
  const csv = 'Date,Description,Amount,Balance\n2026-05-02,COFFEE,-4.00,96.00\n2026-05-02,COFFEE,-4.00,92.00\n';
  const s = svc.importStatement(stmt(bank, csv, { openingBalance: '100.00' }));
  assert.equal(s.lineCount, 2);
  // and a later statement that repeats them both skips both, and only both
  const again = 'Date,Description,Amount,Balance\n2026-05-02,COFFEE,-4.00,96.00\n2026-05-02,COFFEE,-4.00,92.00\n2026-05-03,COFFEE,-4.00,88.00\n';
  const p = svc.previewStatement(stmt(bank, again, { openingBalance: '100.00', skipDuplicates: true }));
  assert.deepEqual([p.ok, p.lineCount, p.duplicateCount], [true, 3, 2]);
});

test('a statement must continue from the previous one, or say why not', () => {
  const { svc, bank } = setup();
  svc.importStatement(stmt(bank));
  const june = ['Date,Description,Amount,Balance', '2026-06-03,DEPOSIT,500.00,1700.00'].join('\n');
  const p = svc.previewStatement(stmt(bank, june, { openingBalance: undefined }));
  assert.equal(p.ok, false);
  assert.match(p.issues.map((i) => i.message).join(' '), /not the closing balance of the previous statement \(1157\.5/);
  const ok = svc.importStatement(stmt(bank, june, { openingBalance: undefined, gapReason: 'May 21 to June 2 statement was lost; will import later' }));
  assert.match(ok.gapReason ?? '', /lost/);
  // one that does continue needs no reason
  const july = ['Date,Description,Amount,Balance', '2026-07-03,DEPOSIT,10.00,1710.00'].join('\n');
  assert.equal(svc.previewStatement(stmt(bank, july, { openingBalance: undefined })).ok, true);
});

test('a card statement: purchases raise what is owed; balances as printed (owed is a plus)', () => {
  const { svc, card, acct } = setup();
  const csv = ['Date,Merchant,Charge,Owed', '2026-05-03,HARDWARE STORE,40.00,40.00', '2026-05-07,CAFE,10.00,50.00', '2026-05-15,PAYMENT THANK YOU,-25.00,25.00'].join('\n');
  const map = { skipRows: 1, dateColumn: 0, dateFormat: 'ymd', descriptionColumns: [1], amount: { kind: 'signed', column: 2, positiveIs: 'out' }, balanceColumn: 3, numberStyle: 'us' };
  const s = svc.importStatement({ accountId: card, filename: 'card.csv', csv, mapping: map, openingBalance: '0' });
  assert.deepEqual([s.opening, s.closing, s.accountType], ['0', '25', 'liability']);
  const lines = svc.listLines({ statementId: s.id }).lines.sort((a, b) => a.seq - b.seq);
  assert.deepEqual(lines.map((l) => l.amount), ['-40', '-10', '25'], 'a purchase is minus on the account, the payment plus');
  // a purchase becomes: expense debited, the card credited
  const coded = svc.codeBankLine(lines[0]!.id, { accountId: acct('6100') });
  const e = svc.loadEntry(coded.entry!.id);
  assert.deepEqual(e.lines.map((l: any) => [l.accountId === card ? 'card' : 'expense', l.debit, l.credit]).sort(), [['card', '0', '40'], ['expense', '40', '0']].sort());
  healthy(svc);
});

test('refused up front: the wrong kind of account, amounts finer than the company uses, an empty or unreadable file', () => {
  const { svc, acct, bank } = setup();
  assert.equal(code(() => svc.previewStatement(stmt(acct('4000')))), 'validation_failed', 'revenue');
  assert.equal(code(() => svc.previewStatement(stmt(acct('1100')))), 'validation_failed', 'receivables belongs to sales documents');
  assert.equal(code(() => svc.previewStatement(stmt('nope'))), 'validation_failed');
  const fine = 'Date,Description,Amount,Balance\n2026-05-02,x,1.005,1.005\n';
  assert.match(svc.previewStatement(stmt(bank, fine)).issues.map((i) => i.message).join(' '), /more decimal places/);
  assert.equal(code(() => svc.previewStatement({ accountId: bank, filename: 'x.csv', csv: '', mapping: MAP })), 'validation_failed');
  assert.equal(code(() => svc.previewStatement(stmt(bank, 'Date,Description\n"unclosed,2'))), 'bad_csv');
  assert.match(svc.previewStatement(stmt(bank, 'Date,Description,Amount,Balance\n')).issues[0]!.message, /No transactions were found/);
});

// ================================================================= deciding about lines

test('matching: only a posted payment into that account for exactly that amount; once only', () => {
  const { svc, bank, acct, cust } = setup();
  const p1 = svc.recordPayment({ customerId: cust.id, date: '2026-05-04', method: 'check', accountId: bank, amount: '250', allocations: [] });
  const wrong = svc.recordPayment({ customerId: cust.id, date: '2026-05-04', method: 'check', accountId: bank, amount: '251', allocations: [] });
  // a payment into a different bank account (payments go through bank or cash accounts only, KP-7)
  const savings = svc.createAccount({ code: '1010', name: 'Business Savings', type: 'asset', cashFlow: 'cash' }).id as string;
  const other = svc.recordPayment({ customerId: cust.id, date: '2026-05-04', method: 'check', accountId: savings, amount: '250', allocations: [] });
  const s = svc.importStatement(stmt(bank));
  const line = svc.listLines({ statementId: s.id }).lines.find((l) => l.amount === '250')!;
  const sug = svc.bankLineSuggestions(line.id);
  assert.deepEqual(sug.map((x) => [x.kind, x.id]), [['payment', p1.id]], 'same account, same amount, near the date');
  assert.equal(sug[0]!.daysApart, 1);
  assert.equal(code(() => svc.matchBankLine(line.id, { paymentId: wrong.id })), 'cannot_match');
  assert.equal(code(() => svc.matchBankLine(line.id, { paymentId: other.id })), 'cannot_match');
  assert.equal(code(() => svc.matchBankLine(line.id, { paymentId: 'nope' })), 'cannot_match');
  assert.equal(code(() => svc.matchBankLine(line.id, {})), 'validation_failed');
  const m = svc.matchBankLine(line.id, { paymentId: p1.id });
  assert.deepEqual([m.state, m.match?.kind, m.match?.party], ['matched', 'payment', 'Acme Ltd']);
  assert.equal(code(() => svc.matchBankLine(line.id, { paymentId: p1.id })), 'already_decided');
  assert.deepEqual(svc.bankLineSuggestions(line.id), [], 'a decided line has no suggestions');
  // the same payment cannot serve a second line
  const csv2 = 'Date,Description,Amount,Balance\n2026-06-02,AGAIN,250.00,1407.50\n';
  const s2 = svc.importStatement(stmt(bank, csv2, { openingBalance: undefined }));
  const l2 = svc.listLines({ statementId: s2.id }).lines[0]!;
  assert.equal(code(() => svc.matchBankLine(l2.id, { paymentId: p1.id })), 'cannot_match');
  assert.equal(svc.bankLineSuggestions(l2.id).length, 0, 'the payment is no longer on offer');
  assert.equal(svc.getStatement(s.id).removable, false);
  healthy(svc);
  // undo sets it free
  assert.equal(svc.undoBankLine(line.id).state, 'new');
  assert.equal(svc.bankLineSuggestions(line.id).length, 1);
});

test('matching a withdrawal to a bill payment, and the directions are not mixed up', () => {
  const { svc, bank, vendor, cust } = setup();
  const bp = svc.recordBillPayment({ vendorId: vendor.id, date: '2026-05-09', method: 'check', accountId: bank, amount: '80.50', allocations: [] });
  const cp = svc.recordPayment({ customerId: cust.id, date: '2026-05-09', method: 'check', accountId: bank, amount: '80.50', allocations: [] });
  const s = svc.importStatement(stmt(bank));
  const line = svc.listLines({ statementId: s.id }).lines.find((l) => l.amount === '-80.5')!;
  assert.deepEqual(svc.bankLineSuggestions(line.id).map((x) => x.kind), ['bill_payment']);
  assert.equal(code(() => svc.matchBankLine(line.id, { paymentId: cp.id })), 'cannot_match', 'a withdrawal is not a customer payment');
  assert.equal(svc.matchBankLine(line.id, { billPaymentId: bp.id }).match?.party, 'Parts Co');
  const dep = svc.listLines({ statementId: s.id }).lines.find((l) => l.amount === '250')!;
  assert.equal(code(() => svc.matchBankLine(dep.id, { billPaymentId: bp.id })), 'cannot_match', 'a deposit is not a bill payment');
  healthy(svc);
});

test('turning a line into a draft entry: both sides right, a draft only, undo removes the draft', () => {
  const { svc, bank, acct } = setup();
  const s = svc.importStatement(stmt(bank));
  const fee = svc.listLines({ statementId: s.id }).lines.find((l) => l.amount === '-12')!;
  assert.equal(code(() => svc.codeBankLine(fee.id, { accountId: bank })), 'validation_failed', 'not the bank account itself');
  assert.equal(code(() => svc.codeBankLine(fee.id, { accountId: acct('1100') })), 'control_account', 'receivables is kept by sales documents');
  const done = svc.codeBankLine(fee.id, { accountId: acct('6700'), memo: 'Monthly fee' });
  assert.equal(done.state, 'drafted');
  assert.equal(done.entry!.status, 'draft');
  const e = svc.loadEntry(done.entry!.id);
  assert.equal(e.date, '2026-05-20');
  assert.equal(e.memo, 'Monthly fee');
  assert.deepEqual(e.lines.map((l: any) => [l.accountId, l.debit, l.credit]).sort(), [[acct('6700'), '12', '0'], [bank, '0', '12']].sort());
  assert.equal(code(() => svc.codeBankLine(fee.id, { accountId: acct('6700') })), 'already_decided');
  assert.equal(code(() => svc.ignoreBankLine(fee.id, { reason: 'no' })), 'already_decided');
  // a deposit is the other way round
  const dep = svc.listLines({ statementId: s.id }).lines.find((l) => l.amount === '1000')!;
  const d = svc.codeBankLine(dep.id, { accountId: acct('3000') });
  assert.deepEqual(svc.loadEntry(d.entry!.id).lines.map((l: any) => [l.accountId === bank ? 'bank' : 'other', l.debit, l.credit]).sort(), [['bank', '1000', '0'], ['other', '0', '1000']].sort());
  // undo removes the draft entry and frees the line
  assert.equal(svc.undoBankLine(fee.id).state, 'new');
  assert.equal(code(() => svc.loadEntry(done.entry!.id)), 'not_found');
  healthy(svc);
});

test('a drafted entry cannot be posted once its amount on the bank account stops equalling the bank line; posted, it cannot be undone from here', () => {
  const { svc, bank, acct, db } = setup();
  const s = svc.importStatement(stmt(bank));
  const fee = svc.listLines({ statementId: s.id }).lines.find((l) => l.amount === '-12')!;
  const d = svc.codeBankLine(fee.id, { accountId: acct('6700') });
  const entry = svc.loadEntry(d.entry!.id);
  // the person edits the draft so the bank side is 13: the engine posts through the same rules, and the database refuses
  svc.updateDraft(entry.id, { date: entry.date, memo: entry.memo, lines: [{ accountId: acct('6700'), debit: '13', credit: '0' }, { accountId: bank, debit: '0', credit: '13' }] });
  assert.match((() => { try { svc.postEntry(entry.id); return 'posted'; } catch (e: any) { return String(e.message); } })(), /no longer equals the bank line/);
  assert.equal(svc.loadEntry(entry.id).status, 'draft');
  svc.updateDraft(entry.id, { date: entry.date, memo: entry.memo, lines: [{ accountId: acct('6700'), debit: '12', credit: '0' }, { accountId: bank, debit: '0', credit: '12' }] });
  svc.postEntry(entry.id);
  assert.equal(svc.listLines({ statementId: s.id }).lines.find((l) => l.id === fee.id)!.entry!.status, 'posted');
  assert.equal(code(() => svc.undoBankLine(fee.id)), 'entry_posted');
  healthy(svc);
  assert.equal(svc.getStatement(s.id).counts.drafted, 1);
  void db;
});

test('ignoring needs a reason; undo frees it; a statement can be removed only while every line is undecided', () => {
  const { svc, bank } = setup();
  const s = svc.importStatement(stmt(bank));
  const l = svc.listLines({ statementId: s.id }).lines[0]!;
  assert.equal(code(() => svc.ignoreBankLine(l.id, { reason: '  ' })), 'validation_failed');
  const ig = svc.ignoreBankLine(l.id, { reason: 'Personal, not for the books' });
  assert.deepEqual([ig.state, ig.note], ['ignored', 'Personal, not for the books']);
  assert.equal(code(() => svc.removeStatement(s.id)), 'statement_in_use');
  svc.undoBankLine(l.id);
  assert.deepEqual(svc.removeStatement(s.id), { removed: true });
  assert.equal(svc.listStatements().length, 0);
  assert.equal(svc.listLines().total, 0);
  // and it can be imported again afterwards
  assert.equal(svc.importStatement(stmt(bank)).lineCount, 4);
  healthy(svc);
});

test('the books stay true: voiding a matched payment, or deleting the draft, sets the bank line free', () => {
  const { svc, bank, acct, cust } = setup();
  const p = svc.recordPayment({ customerId: cust.id, date: '2026-05-05', method: 'check', accountId: bank, amount: '250', allocations: [] });
  const s = svc.importStatement(stmt(bank));
  const lines = svc.listLines({ statementId: s.id }).lines;
  const dep = lines.find((l) => l.amount === '250')!;
  svc.matchBankLine(dep.id, { paymentId: p.id });
  svc.voidDocument('payment', p.id, { reason: 'bounced' });
  const freed = svc.listLines({ statementId: s.id }).lines.find((l) => l.id === dep.id)!;
  assert.deepEqual([freed.state, freed.match], ['new', null], 'the bank still shows the money, so the line waits for a decision again');
  const fee = lines.find((l) => l.amount === '-12')!;
  const d = svc.codeBankLine(fee.id, { accountId: acct('6700') });
  svc.deleteDraft(d.entry!.id);
  assert.equal(svc.listLines({ statementId: s.id }).lines.find((l) => l.id === fee.id)!.state, 'new');
  healthy(svc);
});

// ================================================================= the database, directly

test('the database alone refuses to change, move or drop what the bank reported', () => {
  const { svc, db, bank } = setup();
  const s = svc.importStatement(stmt(bank));
  const id = svc.listLines({ statementId: s.id }).lines[0]!.id;
  const run = (sql: string, ...p: unknown[]) => () => db.prepare(sql).run(...p);
  assert.throws(run('UPDATE bank_lines SET amount = 999000000 WHERE id = ?', id), /never changed/);
  assert.throws(run("UPDATE bank_lines SET description = 'x' WHERE id = ?", id), /never changed/);
  assert.throws(run("UPDATE bank_lines SET date = '2020-01-01' WHERE id = ?", id), /never changed/);
  assert.throws(run('UPDATE bank_lines SET balance_after = 1 WHERE id = ?', id), /never changed/);
  assert.throws(run("UPDATE bank_lines SET fingerprint = ? WHERE id = ?", 'f'.repeat(64), id), /never changed/);
  assert.throws(run('UPDATE bank_statements SET closing_balance = 1 WHERE id = ?', s.id), /never changed/);
  assert.throws(run('UPDATE bank_statements SET filename = ? WHERE id = ?', 'x', s.id), /never changed/);
  // state and links must agree
  assert.throws(run("UPDATE bank_lines SET state = 'matched' WHERE id = ?", id));
  assert.throws(run("UPDATE bank_lines SET state = 'ignored' WHERE id = ?", id), /CHECK/);
  assert.throws(run("UPDATE bank_lines SET state = 'ignored', note = '   ' WHERE id = ?", id), /CHECK/);
  assert.throws(run("UPDATE bank_lines SET state = 'banana' WHERE id = ?", id), /CHECK/);
  // a decided line cannot be deleted
  svc.ignoreBankLine(id, { reason: 'test' });
  assert.throws(run('DELETE FROM bank_lines WHERE id = ?', id), /stays until it is undone/);
  assert.throws(run('DELETE FROM bank_statements WHERE id = ?', s.id), /already matched, drafted or ignored/);
  healthy(svc);
});

test('the database alone refuses a statement that does not add up, too many lines, the wrong account, and a duplicate transaction', () => {
  const { svc, db, bank, acct } = setup();
  const user = 'user-owner';
  const stmtSql = 'INSERT INTO bank_statements(id, account_id, source, filename, sha256, file_data, period_from, period_to, opening_balance, closing_balance, line_count, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)';
  const lineSql = 'INSERT INTO bank_lines(id, statement_id, account_id, seq, date, description, amount, fingerprint) VALUES (?,?,?,?,?,?,?,?)';
  const sha = (c: string) => c.repeat(64);
  // a revenue account is not a bank account
  assert.throws(() => db.prepare(stmtSql).run('s0', acct('4000'), 'csv', 'x', sha('0'), Buffer.from('x'), '2026-01-01', '2026-01-31', 0, 0, 0, user, 'now'), /bank, cash or card/);
  // zero lines must already add up
  assert.throws(() => db.prepare(stmtSql).run('s1', bank, 'csv', 'x', sha('1'), Buffer.from('x'), '2026-01-01', '2026-01-31', 0, 5000000, 0, user, 'now'), /does not add up/);
  // one declared line, but the amount does not reach the closing balance: the last line triggers the check
  db.prepare(stmtSql).run('s2', bank, 'csv', 'x', sha('2'), Buffer.from('x'), '2026-01-01', '2026-01-31', 0, 5000000, 1, user, 'now');
  assert.throws(() => db.prepare(lineSql).run('l1', 's2', bank, 1, '2026-01-02', 'a', 4000000, 'a'.repeat(64)), /does not add up/);
  db.prepare(lineSql).run('l1', 's2', bank, 1, '2026-01-02', 'a', 5000000, 'a'.repeat(64));
  // no more lines than declared
  assert.throws(() => db.prepare(lineSql).run('l2', 's2', bank, 2, '2026-01-03', 'b', 1000000, 'b'.repeat(64)), /already has all the lines/);
  // a line belongs to its statement's account
  db.prepare(stmtSql).run('s3', bank, 'csv', 'y', sha('3'), Buffer.from('y'), '2026-02-01', '2026-02-28', 0, 1000000, 1, user, 'now');
  assert.throws(() => db.prepare(lineSql).run('l3', 's3', acct('1300'), 1, '2026-02-02', 'c', 1000000, 'c'.repeat(64)), /belongs to the account/);
  // the same transaction fingerprint twice for one account
  assert.throws(() => db.prepare(lineSql).run('l4', 's3', bank, 1, '2026-02-02', 'd', 1000000, 'a'.repeat(64)), /UNIQUE|already/);
  // the same file twice for one account
  assert.throws(() => db.prepare(stmtSql).run('s4', bank, 'csv', 'z', sha('3'), Buffer.from('z'), '2026-03-01', '2026-03-31', 0, 0, 0, user, 'now'), /UNIQUE/);
  // a zero amount, a bad date, a decided state at birth
  db.prepare(stmtSql).run('s5', bank, 'csv', 'w', sha('5'), Buffer.from('w'), '2026-04-01', '2026-04-30', 0, 1000000, 1, user, 'now');
  assert.throws(() => db.prepare(lineSql).run('l5', 's5', bank, 1, '2026-04-02', 'e', 0, 'e'.repeat(64)), /CHECK/);
  assert.throws(() => db.prepare(lineSql).run('l5', 's5', bank, 1, 'yesterday', 'e', 1000000, 'e'.repeat(64)), /CHECK/);
  assert.throws(() => db.prepare("INSERT INTO bank_lines(id, statement_id, account_id, seq, date, description, amount, fingerprint, state, note) VALUES ('l6','s5',?,1,'2026-04-02','e',1000000,?, 'ignored','x')").run(bank, 'e'.repeat(64)), /starts undecided/);
  void svc;
});

test('the database alone refuses a link to the wrong payment, and one payment serving two lines', () => {
  const { svc, db, bank, acct, cust, vendor } = setup();
  const p = svc.recordPayment({ customerId: cust.id, date: '2026-05-05', method: 'check', accountId: bank, amount: '250', allocations: [] });
  const p2 = svc.recordPayment({ customerId: cust.id, date: '2026-05-05', method: 'check', accountId: bank, amount: '999', allocations: [] });
  const bp = svc.recordBillPayment({ vendorId: vendor.id, date: '2026-05-09', method: 'check', accountId: bank, amount: '80.50', allocations: [] });
  const s = svc.importStatement(stmt(bank));
  const lines = svc.listLines({ statementId: s.id }).lines;
  const dep = lines.find((l) => l.amount === '250')!;
  const wd = lines.find((l) => l.amount === '-80.5')!;
  const set = (id: string, col: string, v: string) => () => db.prepare(`UPDATE bank_lines SET state = 'matched', ${col} = ? WHERE id = ?`).run(v, id);
  assert.throws(set(dep.id, 'payment_id', p2.id), /same amount/);
  assert.throws(set(wd.id, 'payment_id', p.id), /same amount/, 'a withdrawal against a customer payment');
  assert.throws(set(dep.id, 'bill_payment_id', bp.id), /same amount/, 'a deposit against a bill payment');
  db.prepare("UPDATE bank_lines SET state = 'matched', payment_id = ? WHERE id = ?").run(p.id, dep.id);
  const other = svc.importStatement(stmt(bank, 'Date,Description,Amount,Balance\n2026-06-02,AGAIN,250.00,1407.50\n', { openingBalance: undefined }));
  const l2 = svc.listLines({ statementId: other.id }).lines[0]!;
  assert.throws(set(l2.id, 'payment_id', p.id), /UNIQUE/);
  // a draft entry that does not touch the bank account
  const d = svc.createDraft({ date: '2026-05-20', memo: 'x', lines: [{ accountId: acct('6100'), debit: '12', credit: '0' }, { accountId: acct('6200'), debit: '0', credit: '12' }] });
  const fee = lines.find((l) => l.amount === '-12')!;
  assert.throws(() => db.prepare("UPDATE bank_lines SET state = 'drafted', entry_id = ? WHERE id = ?").run(d.id, fee.id), /must touch the bank account/);
});

test('the health check notices a tampered statement even if the safeguards were switched off', () => {
  const { svc, db, bank } = setup();
  const s = svc.importStatement(stmt(bank));
  healthy(svc);
  db.exec('DROP TRIGGER bank_line_immutable');
  db.prepare("UPDATE bank_lines SET amount = amount + 1000000 WHERE statement_id = ? AND seq = 1").run(s.id);
  const r = svc.checkBooks();
  assert.equal(r.ok, false);
  assert.equal(r.checks.find((c) => c.id === 'bank_totals')!.ok, false);
  assert.match(r.checks.find((c) => c.id === 'bank_totals')!.detail, /away from the closing balance/);
});

// ================================================================= who may do it

test('only people who can write to the books may read a statement in; anyone who can read may look', () => {
  const { svc, bank } = setup();
  const s = svc.importStatement(stmt(bank));
  secureOwner(svc);
  const viewer = svc.createUser({ username: 'vic', role: 'viewer', password: PW });
  secureOwner(svc);
  const keeper = svc.createUser({ username: 'kim', role: 'bookkeeper', password: PW });
  svc.as(viewer.id, () => {
    assert.equal(code(() => svc.previewStatement(stmt(bank))), 'forbidden');
    assert.equal(code(() => svc.importStatement(stmt(bank))), 'forbidden');
    assert.equal(code(() => svc.removeStatement(s.id)), 'forbidden');
    const l = svc.listLines({ statementId: s.id }).lines[0]!;
    assert.equal(code(() => svc.ignoreBankLine(l.id, { reason: 'x' })), 'forbidden');
    assert.equal(code(() => svc.codeBankLine(l.id, { accountId: svc.listAccounts()[0]!.id })), 'forbidden');
    assert.equal(code(() => svc.undoBankLine(l.id)), 'forbidden');
    assert.equal(svc.listStatements().length, 1, 'a viewer can look');
    assert.equal(svc.statementFile(s.id).bytes.length > 0, true);
  });
  svc.as(keeper.id, () => assert.equal(svc.previewStatement(stmt(bank, FILE.replace('1000.00,1000.00', '1000.00,1000.00'), { filename: 'other.csv' })).ok, false, 'a bookkeeper may preview (it is a duplicate here)'));
});

test('imports, decisions and removals are in the audit trail, without the file itself', () => {
  const { svc, bank, db } = setup();
  const s = svc.importStatement(stmt(bank));
  const l = svc.listLines({ statementId: s.id }).lines[0]!;
  svc.ignoreBankLine(l.id, { reason: 'test' });
  svc.undoBankLine(l.id);
  svc.removeStatement(s.id);
  const rows = db.prepare("SELECT table_name, action, detail FROM change_log WHERE table_name IN ('bank_statements','bank_lines') ORDER BY rowid").all() as any[];
  assert.deepEqual(rows.map((r) => `${r.table_name}:${r.action}`), ['bank_statements:import', 'bank_lines:ignore', 'bank_lines:undo', 'bank_statements:remove']);
  assert.ok(rows.every((r) => !String(r.detail).includes('Opening deposit')), 'the file text is not copied into the log');
  assert.match(String(rows[0].detail), /may\.csv/);
  void (null as unknown as Db);
});

// ================================================================= over HTTP, as the screen calls it

test('the routes: preview, import, list, decide, original file, remove; errors carry the engine\'s words', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-bank-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Http Bank Co' });
  const server = createServer(createApp(ws, { withoutSecret: true, devLog: true }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); });
  const port = (server.address() as AddressInfo).port;
  const raw = (method: string, path: string, body?: unknown) =>
    fetch(`https://127.0.0.1:${port}${path}`, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body === undefined ? undefined : JSON.stringify(body) });
  const call = async (method: string, path: string, body?: unknown) => { const r = await raw(method, path, body); return { status: r.status, json: (await r.json()) as any }; };
  const accounts = (await call('GET', '/api/accounts')).json as any[];
  const bank = accounts.find((a) => a.code === '1000').id;
  const pv = await call('POST', '/api/bank/statements/preview', stmt(bank));
  assert.deepEqual([pv.status, pv.json.ok, pv.json.lineCount], [200, true, 4]);
  const bad = await call('POST', '/api/bank/statements', stmt(bank, FILE, { closingBalance: '1.00' }));
  assert.equal(bad.status, 422, JSON.stringify(bad.json));
  assert.match(JSON.stringify(bad.json), /closing balance you entered/);
  const imp = await call('POST', '/api/bank/statements', stmt(bank));
  assert.equal(imp.status, 200, JSON.stringify(imp.json));
  assert.equal((await call('GET', '/api/bank/statements')).json.length, 1);
  const lines = (await call('GET', `/api/bank/lines?statementId=${imp.json.id}`)).json;
  assert.equal(lines.total, 4);
  const fee = lines.lines.find((l: any) => l.amount === '-12');
  assert.equal((await call('POST', `/api/bank/lines/${fee.id}/ignore`, { reason: '' })).status, 422);
  assert.equal((await call('POST', `/api/bank/lines/${fee.id}/ignore`, { reason: 'test' })).json.state, 'ignored');
  assert.equal((await call('GET', '/api/bank/lines?state=new')).json.total, 3);
  assert.equal((await call('DELETE', `/api/bank/statements/${imp.json.id}`)).status, 409);
  assert.equal((await call('POST', `/api/bank/lines/${fee.id}/undo`)).json.state, 'new');
  const file = await raw('GET', `/api/bank/statements/${imp.json.id}/file`);
  assert.equal(file.status, 200);
  assert.equal(await file.text(), FILE);
  assert.equal((await call('DELETE', `/api/bank/statements/${imp.json.id}`)).status, 200);
  assert.equal((await call('GET', '/api/bank/nonsense')).status, 404);
});
