// OFX bank files (E1): read by content, never guessed. A statement still has to add up, so an OFX file is stored only when its lines and
// its balances agree, and the opening balance comes from the person or the previous statement, never worked backwards from the file's own closing balance.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { MIGRATIONS, openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { readOfx, OfxProblem } from '../src/bank-ofx.ts';
import { toCanonical } from '../../shared/src/index.ts';
import { removeDir } from './remove-dir.ts';

const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };

/** A bank file in the old SGML style (no closing tags), as most banks still send. */
const SGML = (o: { trn?: string; bal?: string; asOf?: string; cur?: string; kind?: 'bank' | 'card' } = {}) => `OFXHEADER:100
DATA:OFXSGML
VERSION:102
SECURITY:NONE
ENCODING:USASCII
CHARSET:1252
COMPRESSION:NONE
OLDFILEUID:NONE
NEWFILEUID:NONE

<OFX>
<SIGNONMSGSRSV1><SONRS><STATUS><CODE>0<SEVERITY>INFO</STATUS><DTSERVER>20260610120000<LANGUAGE>ENG</SONRS></SIGNONMSGSRSV1>
<${o.kind === 'card' ? 'CREDITCARDMSGSRSV1><CCSTMTTRNRS><TRNUID>1<STATUS><CODE>0<SEVERITY>INFO</STATUS><CCSTMTRS' : 'BANKMSGSRSV1><STMTTRNRS><TRNUID>1<STATUS><CODE>0<SEVERITY>INFO</STATUS><STMTRS'}>
<CURDEF>${o.cur ?? 'USD'}
<${o.kind === 'card' ? 'CCACCTFROM><ACCTID>4111111111111234</CCACCTFROM' : 'BANKACCTFROM><BANKID>021000021<ACCTID>123456789<ACCTTYPE>CHECKING</BANKACCTFROM'}>
<BANKTRANLIST>
<DTSTART>20260501000000
<DTEND>20260531000000
${o.trn ?? `<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20260502120000[0:GMT]<TRNAMT>1000.00<FITID>A1<NAME>Opening deposit</STMTTRN>
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20260505<TRNAMT>250.00<FITID>A2<NAME>ACME LTD PAYMENT<MEMO>INV 1</STMTTRN>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260509<TRNAMT>-80.50<FITID>A3<NAME>PARTS CO</STMTTRN>`}
</BANKTRANLIST>
<LEDGERBAL><BALAMT>${o.bal ?? '1169.50'}<DTASOF>${o.asOf ?? '20260531000000'}</LEDGERBAL>
</${o.kind === 'card' ? 'CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1' : 'STMTRS></STMTTRNRS></BANKMSGSRSV1'}>
</OFX>
`;

test('the reader takes the lines, dates, signs, period, currency and ledger balance from an SGML file, and tells a card from a bank', () => {
  const r = readOfx(SGML());
  assert.equal(r.kind, 'bank');
  assert.equal(r.currency, 'USD');
  assert.deepEqual(r.lines.map((l) => [l.date, l.description, toCanonical(l.amount)]), [
    ['2026-05-02', 'Opening deposit', '1000'],
    ['2026-05-05', 'ACME LTD PAYMENT INV 1', '250'],
    ['2026-05-09', 'PARTS CO', '-80.5'],
  ]);
  assert.deepEqual([r.periodFrom, r.periodTo, toCanonical(r.closing!.amount), r.closing!.asOf], ['2026-05-01', '2026-05-31', '1169.5', '2026-05-31']);
  assert.equal(readOfx(SGML({ kind: 'card', bal: '-250.00' })).kind, 'card');
});

test('the reader reads XML files and a comma as the decimal mark, and refuses what it cannot read in plain words', () => {
  const xml = `<?xml version="1.0"?><OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>EUR</CURDEF><BANKTRANLIST><DTSTART>20260501</DTSTART><DTEND>20260531</DTEND>
    <STMTTRN><TRNTYPE>DEBIT</TRNTYPE><DTPOSTED>20260503</DTPOSTED><TRNAMT>-12,34</TRNAMT><FITID>1</FITID><NAME>Shop &amp; Co</NAME></STMTTRN></BANKTRANLIST>
    <LEDGERBAL><BALAMT>87,66</BALAMT><DTASOF>20260531</DTASOF></LEDGERBAL></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
  const r = readOfx(xml);
  assert.equal(r.currency, 'EUR');
  assert.equal(r.lines[0]!.description, 'Shop & Co');
  assert.equal(toCanonical(r.lines[0]!.amount), '-12.34');
  const fails = (text: string) => { try { readOfx(text); return 'no error'; } catch (e) { return e instanceof OfxProblem ? e.message : 'other: ' + String(e); } };
  assert.match(fails('Date,Amount\n2026-01-01,5'), /not an OFX file/i);
  assert.match(fails('<OFX><INVSTMTMSGSRSV1><INVSTMTTRNRS><INVSTMTRS></INVSTMTRS></INVSTMTTRNRS></INVSTMTMSGSRSV1></OFX>'), /investment/i);
  assert.match(fails(SGML({ trn: '<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261345<TRNAMT>5.00<FITID>1<NAME>x</STMTTRN>' })), /date/i);
  assert.match(fails(SGML({ trn: '<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20260502<TRNAMT>five<FITID>1<NAME>x</STMTTRN>' })), /amount/i);
  assert.match(fails(SGML().replace('</OFX>', '') + SGML()), /more than one/i);
});

function setup() {
  const svc = createService(openDb(':memory:'), { today: () => '2026-06-30' });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  return { svc, bank: acct('1000'), card: acct('2300') };
}
const req = (accountId: string, ofx: string, extra: object = {}) => ({ accountId, filename: 'may.ofx', ofx, ...extra });
const text = (r: { issues: { message: string }[] }) => r.issues.map((i) => i.message).join(' | ');

test('an OFX statement must add up; the opening balance is the person\'s own, never worked backwards from the file\'s closing balance', () => {
  const { svc, bank } = setup();
  const noOpening = svc.previewStatement(req(bank, SGML()));
  assert.equal(noOpening.ok, false);
  assert.match(text(noOpening), /opening balance/i);
  const wrong = svc.previewStatement(req(bank, SGML(), { openingBalance: '5.00' }));
  assert.equal(wrong.ok, false);
  assert.match(text(wrong), /does not add up/);
  const good = svc.previewStatement(req(bank, SGML(), { openingBalance: '0' }));
  assert.equal(good.ok, true, text(good));
  assert.equal(good.lineCount, 3);
  assert.deepEqual([good.periodFrom, good.periodTo], ['2026-05-01', '2026-05-31'], 'the period the bank states, not just the first and last transaction');
  assert.equal(good.closing, '1169.5');
});

test('importing keeps the file as source ofx, serves it back, refuses it twice, and the next statement continues from its closing balance', () => {
  const { svc, bank } = setup();
  const st = svc.importStatement(req(bank, SGML(), { openingBalance: '0' })) as any;
  assert.equal(st.source, 'ofx');
  assert.equal(st.lineCount, 3);
  const file = svc.statementFile(st.id);
  assert.equal(file.source, 'ofx');
  assert.equal(file.bytes.toString('utf8'), SGML());
  assert.match(text(svc.previewStatement(req(bank, SGML(), { openingBalance: '0' }))), /already imported/);
  // June: no opening balance typed; it is the previous statement's closing balance, which the lines must then reproduce
  const june = SGML({ trn: '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260610<TRNAMT>-69.50<FITID>B1<NAME>RENT</STMTTRN>', bal: '1100.00', asOf: '20260630' }).replace('20260501000000', '20260601000000').replace('20260531000000\n<STMTTRN>', '20260630000000\n<STMTTRN>');
  const next = svc.previewStatement(req(bank, june));
  assert.equal(next.ok, true, text(next));
  const dropped = svc.previewStatement(req(bank, june.replace('-69.50', '-60.00')));
  assert.equal(dropped.ok, false, 'a missing or altered line is caught because the opening came from the previous statement');
  assert.match(text(dropped), /does not add up/);
  const h = svc.checkBooks();
  assert.equal(h.ok, true, JSON.stringify(h.checks.filter((c) => !c.ok)));
});

test('a file for another kind of account or another currency is refused, and the closing balance must be the end of the period', () => {
  const { svc, bank, card } = setup();
  assert.match(text(svc.previewStatement(req(card, SGML(), { openingBalance: '0' }))), /bank account.*card|card.*bank account/i);
  assert.match(text(svc.previewStatement(req(bank, SGML({ kind: 'card', bal: '-250.00' }), { openingBalance: '0' }))), /credit card/i);
  assert.match(text(svc.previewStatement(req(bank, SGML({ cur: 'EUR' }), { openingBalance: '0' }))), /EUR/);
  // a balance dated after the period cannot be the closing balance of its lines
  const later = svc.previewStatement(req(bank, SGML({ asOf: '20260615000000' }), { openingBalance: '0' }));
  assert.equal(later.ok, false);
  assert.match(text(later), /closing balance/i);
  const typed = svc.previewStatement(req(bank, SGML({ asOf: '20260615000000' }), { openingBalance: '0', closingBalance: '1169.50' }));
  assert.equal(typed.ok, true, text(typed));
});

test('a card statement in OFX (purchases negative, balance negative) adds up on a card account', () => {
  const { svc, card } = setup();
  const file = SGML({ kind: 'card', trn: '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260503<TRNAMT>-40.00<FITID>1<NAME>SHOP</STMTTRN><STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20260520<TRNAMT>15.00<FITID>2<NAME>PAYMENT</STMTTRN>', bal: '-25.00' });
  const r = svc.previewStatement(req(card, file, { openingBalance: '0' }));
  assert.equal(r.ok, true, text(r));
  assert.equal(r.closing, '25', 'shown the way the card statement prints it: what is owed');
});

test('a company file made before OFX keeps its statements, lines and links when it is upgraded, and then accepts OFX', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-ofx-'));
  t.after(() => removeDir(dir));
  const path = join(dir, 'old.books');
  // build the file as it was before this migration: the OFX migration and the ones after it are taken off the list for a moment
  const at = MIGRATIONS.findIndex((m) => m.includes("'ofx'") && m.includes('bank_statements'));
  const later = MIGRATIONS.splice(at);
  let stmtId = '';
  try {
    const db = openDb(path);
    const svc = createService(db, { today: () => '2026-06-30' });
    const bank = svc.listAccounts().find((a) => a.code === '1000')!.id;
    const csv = 'Date,Description,Amount,Balance\n2026-05-02,Deposit,100.00,100.00\n2026-05-03,Fee,-5.00,95.00\n';
    const mapping = { skipRows: 1, dateColumn: 0, dateFormat: 'ymd', descriptionColumns: [1], amount: { kind: 'signed', column: 2, positiveIs: 'in' }, balanceColumn: 3, numberStyle: 'plain' };
    stmtId = (svc.importStatement({ accountId: bank, filename: 'old.csv', csv, mapping, openingBalance: '0' }) as any).id;
    assert.equal((db.prepare("SELECT sql FROM sqlite_master WHERE name = 'bank_statements'").get() as any).sql.includes("'ofx'"), false, 'this file really is from before');
    db.close();
  } finally { MIGRATIONS.push(...later); }
  const db = openDb(path); // upgrades
  assert.equal((db.prepare('PRAGMA foreign_key_check').all() as unknown[]).length, 0);
  assert.equal((db.prepare('PRAGMA integrity_check').get() as any).integrity_check, 'ok');
  assert.equal((db.prepare('SELECT count(*) AS n FROM bank_lines WHERE statement_id = ?').get(stmtId) as any).n, 2);
  assert.equal((db.prepare('SELECT source FROM bank_statements WHERE id = ?').get(stmtId) as any).source, 'csv');
  const svc = createService(db, { today: () => '2026-06-30' });
  assert.equal(svc.checkBooks().ok, true, JSON.stringify(svc.checkBooks().checks.filter((c) => !c.ok)));
  const bank = svc.listAccounts().find((a) => a.code === '1000')!.id;
  assert.equal((svc.importStatement(req(bank, SGML({ trn: '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260510<TRNAMT>-10.00<FITID>9<NAME>X</STMTTRN>', bal: '85.00' }).replace('20260501000000', '20260504000000')) ) as any).source, 'ofx');
  assert.equal(code(() => db.prepare("UPDATE bank_statements SET filename = 'x'").run()), 'SQLITE_CONSTRAINT_TRIGGER', 'the rebuilt table kept its safeguards');
  db.close();
});
