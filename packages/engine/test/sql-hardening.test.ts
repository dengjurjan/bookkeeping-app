// Plan addendum D5: the few places that must put a value into SQL text, and the ones that used to. A file password or a path with quotes in it
// must neither break the statement nor change what it does, and files protected the old way must still open.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3-multiple-ciphers';
import { createService } from '../src/service.ts';
import { changeKey, copyDatabase, isEncryptedFile, openDb, peekCompanyName, verifyFile, WrongPasswordError } from '../src/db.ts';

const TRICKY = [`a'b"c;--`, `x'; DROP TABLE accounts; --`, `p\\a'''ss`, 'ünï©ode 日本語 🔑', `'`, `a b`];
const tmp = () => mkdtempSync(join(tmpdir(), 'sqlh-'));

/** A file protected exactly the way the program did it before: the key as quoted text in a PRAGMA. */
function makeOldWay(path: string, key: string) {
  const raw = new Database(path);
  raw.pragma("cipher = 'sqlcipher'"); raw.pragma('legacy = 4');
  raw.pragma(`key = '${key.replace(/'/g, "''")}'`);
  raw.exec('CREATE TABLE t (x INTEGER)'); raw.exec('INSERT INTO t VALUES (42)');
  raw.close();
}

test('D5: a file protected the old way opens with the new key call, for every awkward password', () => {
  const dir = tmp();
  TRICKY.forEach((pw, i) => {
    const p = join(dir, `old${i}.db`);
    makeOldWay(p, pw);
    assert.equal(isEncryptedFile(p), true);
    const raw = new Database(p, { readonly: true });
    raw.pragma("cipher = 'sqlcipher'"); raw.pragma('legacy = 4'); raw.key(Buffer.from(pw, 'utf8'));
    assert.equal((raw.prepare('SELECT x FROM t').get() as { x: number }).x, 42, `password ${JSON.stringify(pw)}`);
    raw.close();
  });
});

test('D5: a company file is encrypted, reopened and re-keyed with an awkward password, and a wrong one is refused', () => {
  const dir = tmp();
  const p = join(dir, `it's "mine"; --.books`);
  const first = openDb(p); // a new plain company file
  assert.equal(isEncryptedFile(p), false);
  changeKey(first, TRICKY[0]);
  first.close();
  assert.equal(isEncryptedFile(p), true);
  assert.throws(() => openDb(p, { key: 'wrong' }), WrongPasswordError);
  assert.throws(() => openDb(p, { key: TRICKY[0] + ' ' }), WrongPasswordError);
  assert.equal(verifyFile(p, TRICKY[0]), null);
  assert.notEqual(verifyFile(p, 'wrong'), null);
  const name = peekCompanyName(p, TRICKY[0]);
  assert.equal(typeof name === 'string' || name === null, true);
  const db = openDb(p, { key: TRICKY[0] });
  changeKey(db, TRICKY[3]); // change
  db.close();
  assert.throws(() => openDb(p, { key: TRICKY[0] }), WrongPasswordError);
  const again = openDb(p, { key: TRICKY[3] });
  changeKey(again, null); // remove
  again.close();
  assert.equal(isEncryptedFile(p), false);
  openDb(p).close();
});

test('D5: a password that tries to run SQL is only ever a password', () => {
  const dir = tmp();
  const p = join(dir, 'inj.books');
  const db = openDb(p);
  changeKey(db, TRICKY[1]);
  db.close();
  const open = openDb(p, { key: TRICKY[1] });
  assert.ok((open.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'accounts'").get() as { n: number }).n === 1, 'the table is still there');
  open.close();
});

test('D5: copying a database to a path with quotes in it', () => {
  const dir = tmp();
  const mem = openDb(':memory:');
  const target = join(dir, `copy 'of' "it"; DROP.db`);
  copyDatabase(mem, ':memory:', target);
  assert.ok(existsSync(target));
  assert.ok(readdirSync(dir).length === 1);
  assert.equal(verifyFile(target), null);
  mem.close();
});

test('D5: a kind that is really an object property name is refused with a clear 422, never turned into SQL', () => {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => '2026-06-30' });
  const PDF = Buffer.from('%PDF-1.4\n%%EOF\n').toString('base64');
  for (const kind of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
    for (const call of [
      () => svc.addAttachment({ parentKind: kind, parentId: 'x', filename: 'a.pdf', contentBase64: PDF } as never),
      () => svc.listAttachments(kind, 'x'),
    ]) {
      assert.throws(call, (e: any) => e.status === 422 && e.code === 'validation_failed', `kind ${kind}`);
    }
  }
  assert.throws(() => svc.voidDocument('constructor' as never, 'x', {}), (e: any) => e.status === 422);
  assert.throws(() => svc.checkVoid('__proto__' as never, 'x', {}), (e: any) => e.status === 422);
  db.close();
});

// ---- the scan: no value reaches SQL text unless it is on the reviewed list
const src = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
/** Every `${...}` inside a prepare(...) or exec(...) call, with its file, so each can be reviewed once. */
function interpolations() {
  const found: string[] = [];
  for (const f of readdirSync(src).filter((n) => n.endsWith('.ts'))) {
    const text = readFileSync(join(src, f), 'utf8');
    for (const m of text.matchAll(/\b(?:prepare|exec)\(\s*`((?:[^`\\]|\\.)*)`/g)) {
      for (const e of m[1].matchAll(/\$\{([^}]*)\}/g)) found.push(`${f}: ${e[1].trim()}`);
    }
  }
  return found;
}

test('D5: the scan finds SQL interpolation and nothing outside the reviewed list', () => {
  const found = interpolations();
  assert.ok(found.length > 0, 'the scan itself must be able to find something');
  const reviewed = new Set(REVIEWED);
  const unreviewed = found.filter((x) => !reviewed.has(x));
  assert.deepEqual(unreviewed, [], 'new SQL built from a variable: bind a parameter instead, or review it and add it to the list (see the plan addendum, section 4)');
  const stale = REVIEWED.filter((x) => !found.includes(x));
  assert.deepEqual(stale, [], 'these reviewed entries no longer exist; remove them from the list');
});

/**
 * Reviewed 2026-12-15, one by one. Each is one of: a constant SQL fragment kept in the code (UPPER_CASE names, COLS, SQL); a table or column name taken
 * from a fixed in-code table after an own-key check (docOf, voidableOf, parentTable, typed unions); a loop over a literal list of table names;
 * a built string of "?" marks or of fixed conditions whose values are bound; or the schema version number. No value typed by a person is on it.
 * A new entry needs the same review.
 */
const REVIEWED: string[] = [
  "bank.ts: LINE_SQL",
  "bank.ts: RULE_SQL",
  "bank.ts: STATEMENT_SQL",
  "bank.ts: chunk.map(() => '?').join(',')",
  "bank.ts: net",
  "bank.ts: q.statementId ? ' AND l.statement_id = ?' : ''",
  "bank.ts: w",
  "dashboard.ts: t",
  "dataio.ts: dateCol",
  "dataio.ts: hasDue ? 'h.due_date' : \"''\"",
  "dataio.ts: micro('h.amount')",
  "dataio.ts: micro('l.credit')",
  "dataio.ts: micro('l.debit')",
  "dataio.ts: micro('l.net')",
  "dataio.ts: micro('l.quantity')",
  "dataio.ts: micro('l.unit_price')",
  "dataio.ts: refCol",
  "dataio.ts: table",
  "db.ts: v + 1",
  "mail.ts: ACTION_COLUMNS",
  "mail.ts: CAPTURE_SELECT",
  "payables.ts: DOC_COLS[kind]",
  "payables.ts: PAYMENT_COLS",
  "payables.ts: VENDOR_SQL",
  "payables.ts: c.dateCol",
  "payables.ts: c.fk",
  "payables.ts: c.lines",
  "payables.ts: c.table",
  "payables.ts: live('a')",
  "payables.ts: live('b')",
  "payables.ts: live('c')",
  "payables.ts: live('p')",
  "payables.ts: live('r')",
  "payables.ts: live('w')",
  "payables.ts: q.vendorId ? 'WHERE vendor_id = ?' : ''",
  "payables.ts: t",
  "payables.ts: table",
  "payables.ts: v.table",
  "productivity.ts: ATT_COLS",
  "productivity.ts: parentTable(a.parent_kind)",
  "productivity.ts: parentTable(r.doc_kind)",
  "productivity.ts: table",
  "reports.ts: CASH_BASE_FILTER", // a fixed string of SQL with bound ? marks only (the cash-basis filter shared by the statement and its drill-down)
  "reports.ts: CONTROL_SQL",
  "reports.ts: cond",
  "reports.ts: dateCol",
  "reports.ts: fk",
  "reports.ts: head",
  "reports.ts: lines",
  "reports.ts: table", // one of two literal table names in a typed union (taxSplitOf)
  "sales.ts: CUSTOMER_SQL",
  "sales.ts: DOC_COLS[kind]",
  "sales.ts: PAYMENT_COLS",
  "sales.ts: TAX_SQL",
  "sales.ts: c.dateCol",
  "sales.ts: c.fk",
  "sales.ts: c.lines",
  "sales.ts: c.table",
  "sales.ts: live('a')",
  "sales.ts: live('c')",
  "sales.ts: live('i')",
  "sales.ts: live('p')",
  "sales.ts: live('r')",
  "sales.ts: live('w')",
  "sales.ts: q.customerId ? 'WHERE customer_id = ?' : ''",
  "sales.ts: t",
  "sales.ts: table",
  "sales.ts: v.table",
  "service.ts: ACCOUNT_SQL",
  "service.ts: base",
  "service.ts: conds.join(' AND ')",
  "service.ts: noClosing ? \" AND e.source <> 'year_end_close'\" : ''"
];
