// Second phase: what a crash, a failure halfway or a second program on the same file can do to the books.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, copyFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openDb } from '../src/db.ts';
import { createService, type Service } from '../src/service.ts';
import { removeDir } from './remove-dir.ts';

const here = dirname(fileURLToPath(import.meta.url));
const SRC = pathToFileURL(join(here, '../src')).href; // an import address, not a folder path: a Windows path (D:\...) is not one
const tmp = (t: { after: (f: () => void) => void }) => { const d = mkdtempSync(join(tmpdir(), 'books-crash-')); t.after(() => { try { removeDir(d); } catch { /* Windows keeps a folder locked while a killed process lets go of it; a leftover temp folder is harmless */ } }); return d; };
const entry = (svc: Service, amount: string, memo = 'x') => {
  const a = (c: string) => svc.listAccounts().find((x) => x.code === c)!.id;
  return { date: '2026-03-10', memo, lines: [{ accountId: a('1000'), debit: amount, credit: '0' }, { accountId: a('4000'), debit: '0', credit: amount }] };
};
const healthy = (svc: Service) => { const r = svc.checkBooks(); assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => !c.ok))); };

/** Runs a short program in another process that is killed without warning at the point it names. */
function crashAt(file: string, where: 'mid-transaction' | 'after-commit') {
  const code = `
    import { openDb } from '${SRC}/db.ts'; import { createService } from '${SRC}/service.ts';
    const db = openDb(process.argv[1]); const svc = createService(db);
    const a = (c) => svc.listAccounts().find((x) => x.code === c).id;
    const input = (m) => ({ date: '2026-03-10', memo: m, lines: [{ accountId: a('1000'), debit: '10', credit: '0' }, { accountId: a('4000'), debit: '0', credit: '10' }] });
    const where = process.argv[2];
    const d = svc.createDraft(input('committed before the crash'));
    svc.postEntry(d.id);
    if (where === 'mid-transaction') {
      db.exec('BEGIN'); // a write that is started and never finished
      db.prepare("INSERT INTO accounts(id, code, name, type, normal_balance, created_at) VALUES ('half', '9999', 'never committed', 'asset', 'debit', 'now')").run();
    } else {
      const d2 = svc.createDraft(input('committed just before the kill')); svc.postEntry(d2.id);
    }
    (await import('node:fs')).writeSync(1, 'KILLING'); // proves the program got this far before it was killed
    process.kill(process.pid, 'SIGKILL');
  `;
  return spawnSync(process.execPath, ['--input-type=module', '-e', code, file, where], { encoding: 'utf8' });
}
/** Killed without warning: on Mac and Linux that is the signal itself; Windows has no signals, so the program just ends with a failure code. Either way it reached the kill. */
const wasKilled = (r: ReturnType<typeof crashAt>) => r.stdout.includes('KILLING') && (r.signal === 'SIGKILL' || (process.platform === 'win32' && r.status !== 0 && r.status !== null));

test('a program killed in the middle of a write leaves only what was fully saved, and the books stay healthy', (t) => {
  const file = join(tmp(t), 'co.books');
  openDb(file).close();
  const r = crashAt(file, 'mid-transaction');
  assert.ok(wasKilled(r), `${r.signal} ${r.status} ${r.stderr}`);
  const db = openDb(file);
  const svc = createService(db);
  const memos = svc.listEntries().map((e: { memo: string }) => e.memo);
  assert.ok(memos.includes('committed before the crash'));
  assert.ok(!svc.listAccounts().some((a) => a.code === '9999'), 'half-finished work is gone');
  assert.equal((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok');
  healthy(svc);
  const next = svc.postEntry(svc.createDraft(entry(svc, '5')).id);
  assert.ok(next.number, 'and it keeps working, numbering on from what was saved');
});

test('work that finished is still there after a kill, even with the write-ahead file left behind', (t) => {
  const file = join(tmp(t), 'co.books');
  openDb(file).close();
  assert.ok(wasKilled(crashAt(file, 'after-commit')));
  const svc = createService(openDb(file));
  const memos = svc.listEntries().map((e: { memo: string }) => e.memo);
  assert.ok(memos.includes('committed just before the kill'));
  healthy(svc);
});

test('a backup taken while the company is busy is a whole, healthy company', (t) => {
  const dir = tmp(t);
  const file = join(dir, 'co.books');
  const db = openDb(file);
  const svc = createService(db);
  for (let i = 0; i < 30; i++) svc.postEntry(svc.createDraft(entry(svc, String(i + 1))).id);
  const dest = join(dir, 'copy.books');
  db.exec(`VACUUM INTO '${dest}'`);
  const copy = createService(openDb(dest));
  assert.equal(copy.listEntries().length, 30);
  healthy(copy);
});

test('a failure after the engine has already written undoes everything the action did', () => {
  const db = openDb(':memory:');
  const svc = createService(db);
  const d = svc.createDraft(entry(svc, '9', 'will not survive'));
  const rows = () => (db.prepare('SELECT COUNT(*) AS n FROM change_log').get() as { n: number }).n;
  const before = rows();
  // the last thing a post does is write its audit record; make that fail, as a full disk or a bad write would
  db.exec("CREATE TEMP TRIGGER boom BEFORE INSERT ON change_log WHEN NEW.action = 'post' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  assert.throws(() => svc.postEntry(d.id), /disk full/);
  db.exec('DROP TRIGGER boom');
  assert.equal(svc.loadEntry(d.id).status, 'draft', 'the status change was undone with the rest');
  assert.equal(svc.loadEntry(d.id).number, null, 'and so was the number');
  assert.equal(rows(), before);
  healthy(svc);
  assert.equal(svc.postEntry(d.id).number, 1, 'the number was not used up');
});

test('two programs on the same file take turns: numbers stay unique and in order, and the books stay healthy', (t) => {
  const file = join(tmp(t), 'co.books');
  const a = createService(openDb(file));
  const b = createService(openDb(file));
  const numbers: number[] = [];
  for (let i = 0; i < 20; i++) {
    for (const svc of [a, b]) numbers.push(svc.postEntry(svc.createDraft(entry(svc, String(i + 1))).id).number as number);
  }
  assert.equal(new Set(numbers).size, 40, 'no number was handed out twice');
  assert.deepEqual([...numbers].sort((x, y) => x - y), numbers, 'in the order they were posted');
  healthy(a); healthy(b);
});

test('a second program waiting on a busy file waits, and gives up with an error rather than damaging anything', (t) => {
  const file = join(tmp(t), 'co.books');
  const a = openDb(file);
  const b = openDb(file);
  createService(a);
  b.exec('PRAGMA busy_timeout = 200');
  a.exec('BEGIN IMMEDIATE');
  const started = Date.now();
  assert.throws(() => b.exec("INSERT INTO change_log(at, user_id, device_id, table_name, record_id, action, detail, hash) VALUES ('x','u','d','t','r','a','{}','" + 'a'.repeat(64) + "')"), /busy|locked/i);
  assert.ok(Date.now() - started >= 150, 'it did wait first');
  a.exec('ROLLBACK');
  void existsSync; void copyFileSync;
  healthy(createService(a));
});

test('the same file of entries, open invoices or open bills cannot be imported twice, however its line endings differ', () => {
  const svc = createService(openDb(':memory:'));
  const je = 'entry,date,memo,account,debit,credit\n1,2026-01-05,Opening,1000,5,0\n1,2026-01-05,Opening,4000,0,5\n';
  assert.equal(svc.previewImport('journal_entries', je).committed, false);
  const first = svc.runImport('journal_entries', je);
  assert.deepEqual([first.committed, first.created], [true, 1]);
  for (const again of [je, je.replace(/\n/g, '\r\n'), je + '\n\n', je.replace(/,/g, ' , ')]) {
    const r = svc.runImport('journal_entries', again);
    assert.equal(r.committed, false);
    assert.match(r.errors[0].message, /already imported/);
    assert.equal(svc.previewImport('journal_entries', again).errors[0]?.message.includes('already imported'), true, 'the preview says so too');
  }
  assert.equal(svc.listEntries().length, 1, 'nothing was added the second time');
  // a genuinely different file goes through
  assert.equal(svc.runImport('journal_entries', je.replace(/Opening/g, 'Opening second batch')).committed, true);
  assert.equal(svc.listEntries().length, 2);
  // a failed or previewed file is not remembered
  const bad = 'entry,date,memo,account,debit,credit\n9,2026-01-05,Bad,1000,5,0\n9,2026-01-05,Bad,4000,0,4\n';
  assert.equal(svc.runImport('journal_entries', bad).committed, false);
  assert.doesNotMatch(svc.runImport('journal_entries', bad).errors.map((e) => e.message).join(), /already imported/);
  healthy(svc);
});
