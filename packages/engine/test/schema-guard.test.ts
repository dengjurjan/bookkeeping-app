// B1 of docs/PLAN-ADDENDUM.md (SEC-7): a company file whose own rules differ from this program's is refused on open and on inspection.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { openDb, inspectCompanyFile, TamperedFileError, schemaProblems } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { removeDir } from './remove-dir.ts';

function made(t: { after: (f: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'books-schema-')); t.after(() => removeDir(dir));
  const path = join(dir, 'c.books');
  const db = openDb(path); createService(db); db.close();
  return path;
}
const edit = (path: string, sql: string) => { const raw = new Database(path); raw.exec(sql); raw.close(); };
const tamper = (sql: string) => (t: { after: (f: () => void) => void }) => { const p = made(t); edit(p, sql); return p; };

test('a file made by this program opens, and inspects clean', (t) => {
  const p = made(t);
  assert.equal(inspectCompanyFile(p), null);
  openDb(p).close();
});

test('a trigger weakened under the same name is refused', (t) => {
  const p = tamper("DROP TRIGGER users_no_delete; CREATE TRIGGER users_no_delete BEFORE DELETE ON users WHEN 0 BEGIN SELECT 1; END;")(t);
  assert.throws(() => openDb(p), (e: unknown) => e instanceof TamperedFileError && /users_no_delete was changed/.test(e.message));
  assert.match(inspectCompanyFile(p) ?? '', /users_no_delete was changed/);
});

test('an extra trigger or an extra view is refused', (t) => {
  const p = tamper("CREATE TRIGGER sneaky AFTER INSERT ON accounts BEGIN SELECT 1; END;")(t);
  assert.throws(() => openDb(p), (e: unknown) => e instanceof TamperedFileError && /extra safeguard named sneaky/.test(e.message));
  const v = tamper("CREATE VIEW peek AS SELECT * FROM users;")(t);
  assert.throws(() => openDb(v), (e: unknown) => e instanceof TamperedFileError && /extra view named peek/.test(e.message));
});

test('a missing trigger and a changed table rule are refused', (t) => {
  const p = tamper("DROP TRIGGER users_no_delete;")(t);
  assert.match(inspectCompanyFile(p) ?? '', /missing/);
  const q = tamper('ALTER TABLE accounts ADD COLUMN extra TEXT')(t);
  assert.match(inspectCompanyFile(q) ?? '', /table accounts was changed/);
});

test('the open connection does not trust the file\'s schema functions, and the live health compare agrees', (t) => {
  const p = made(t); const db = openDb(p);
  assert.equal(Number((db.prepare('PRAGMA trusted_schema').get() as { trusted_schema: number }).trusted_schema), 0);
  assert.deepEqual(schemaProblems(db, (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), []);
  db.close();
});
