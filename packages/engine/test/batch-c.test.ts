// Batch C of the audit: bounded helper programs (V12), the optional export password (V08).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sealExport, openSealedExport } from '../src/seal.ts';
import { inSlot, runHelper, slotsInUse } from '../src/helpers.ts';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { removeDir } from './remove-dir.ts';
const openMemoryService = () => createService(openDb(':memory:'), { today: () => '2026-06-30' });

const env = { PATH: process.env.PATH ?? '' };

test('V08: a sealed export opens only with its password and any change is noticed', () => {
  const zip = Buffer.from('PK pretend this is a zip '.repeat(50));
  const sealed = sealExport(zip, 'a long passphrase here');
  assert.ok(!sealed.includes(Buffer.from('pretend')), 'the content is not readable in the sealed file');
  assert.deepEqual(openSealedExport(sealed, 'a long passphrase here'), zip);
  assert.equal(openSealedExport(sealed, 'another long passphrase'), null);
  const tampered = Buffer.from(sealed); tampered[tampered.length - 20] ^= 1;
  assert.equal(openSealedExport(tampered, 'a long passphrase here'), null);
  assert.equal(openSealedExport(Buffer.from('nonsense'), 'a long passphrase here'), null);
  assert.notDeepEqual(sealExport(zip, 'a long passphrase here'), sealed, 'a new salt every time');
});

test('V08: the engine seals the full export only when asked, and refuses a weak password', () => {
  const svc = openMemoryService();
  const plain = svc.exportFull();
  assert.equal(plain.sealed, false);
  assert.match(plain.filename, /\.zip$/);
  assert.equal(svc.exportFull({ password: '' }).sealed, false, 'an empty password means no password');
  const sealed = svc.exportFull({ password: 'the export passphrase' });
  assert.equal(sealed.sealed, true);
  assert.match(sealed.filename, /\.zip\.obx$/);
  assert.ok(openSealedExport(sealed.bytes, 'the export passphrase')!.subarray(0, 2).equals(Buffer.from('PK')), 'it opens to a zip');
  assert.equal(openSealedExport(sealed.bytes, 'not the export passphrase'), null);
  assert.throws(() => svc.exportFull({ password: 'short' }), (e: { code?: string }) => e.code === 'validation_failed');
});

test('V12: a helper that runs too long, says too much or is missing is stopped without throwing', async () => {
  const late = await runHelper(process.execPath, ['-e', 'setTimeout(()=>{}, 5000)'], { timeoutMs: 150, maxBuffer: 1000, env });
  assert.equal(late.timedOut, true);
  const loud = await runHelper(process.execPath, ['-e', 'process.stdout.write("x".repeat(100000))'], { timeoutMs: 5000, maxBuffer: 1000, env });
  assert.equal(loud.overflow, true);
  const gone = await runHelper('/no/such/program', [], { timeoutMs: 1000, maxBuffer: 1000, env });
  assert.equal(gone.failed, true);
  const ok = await runHelper(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { input: 'hello', timeoutMs: 5000, maxBuffer: 1000, env });
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout.toString(), 'hello');
});

test('V12: only a few helper runs go at once, a few more wait, and the rest are told the engine is busy', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const runs = Array.from({ length: 8 }, () => inSlot(() => gate));
  assert.deepEqual(slotsInUse(), { running: 2, waiting: 6 });
  await assert.rejects(inSlot(async () => 1), (e: { status?: number; code?: string }) => e.status === 429 && e.code === 'busy');
  release();
  await Promise.all(runs);
  assert.deepEqual(slotsInUse(), { running: 0, waiting: 0 });
  assert.equal(await inSlot(async () => 7), 7, 'free again afterwards');
});

// ---------------------------------------------------------------- V11
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCheckpointStore } from '../src/checkpoints.ts';
import { secureOwner } from './support.ts';

function anchored(t: { after: (f: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'books-anchor-'));
  t.after(() => removeDir(dir));
  const store = createCheckpointStore(dir, 'co.books');
  const db = openDb(':memory:');
  const svc = createService(db, { checkpoints: store, today: () => '2026-06-30' });
  secureOwner(svc);
  for (const n of ['ann', 'bob', 'cyrus']) svc.createUser({ username: n, role: 'viewer', password: 'a fine long passphrase' });
  svc.anchorAudit();
  db.exec('DROP TRIGGER change_log_no_update; DROP TRIGGER change_log_no_delete;');
  const check = () => svc.checkBooks().checks.find((c) => c.id === 'audit_anchor')!;
  return { dir, store, db, svc, check };
}

test('V11: a trail that matches its outside checkpoints is healthy', (t) => {
  const { store, check, svc } = anchored(t);
  assert.ok(store.load().length >= 1);
  assert.equal(check().ok, true, check().detail);
  assert.match(check().detail, /checkpoints? agree/);
  svc.createUser({ username: 'deedee', role: 'viewer', password: 'a fine long passphrase' });
  assert.equal(check().ok, true, 'new records after the checkpoint are fine');
});

test('V11: cutting the end off the trail is caught, though the chain itself still adds up', (t) => {
  const { db, svc, check } = anchored(t);
  db.exec('DELETE FROM change_log WHERE id > (SELECT MAX(id) - 2 FROM change_log)');
  assert.equal(svc.checkBooks().checks.find((c) => c.id === 'audit_chain')!.ok, true, 'the old check cannot see this');
  assert.equal(check().ok, false);
  assert.match(check().detail, /cut short/);
});

test('V11: rebuilding the chain with different history is caught', (t) => {
  const { db, check, svc } = anchored(t);
  const rows = db.prepare('SELECT * FROM change_log WHERE hash IS NOT NULL ORDER BY id').all() as Record<string, string>[];
  let prev = '';
  rows.forEach((r, i) => {
    const detail = i === 1 ? '{"rewritten":true}' : r.detail;
    const h = createHash('sha256').update(JSON.stringify([prev, r.at, r.user_id, r.device_id, r.table_name, r.record_id, r.action, detail])).digest('hex');
    db.prepare('UPDATE change_log SET detail = ?, hash = ? WHERE id = ?').run(detail, h, r.id);
    prev = h;
  });
  assert.equal(svc.checkBooks().checks.find((c) => c.id === 'audit_chain')!.ok, true, 'a recomputed chain looks perfect from inside');
  assert.equal(check().ok, false);
  assert.match(check().detail, /rewritten/);
});

test('V11: the checkpoints cannot be forged without the key, and a damaged trail is never written down', (t) => {
  const { dir, db, store, check, svc } = anchored(t);
  const list = join(dir, 'checkpoints', 'co.books.json');
  const saved = readFileSync(list, 'utf8');
  const edited = JSON.parse(saved); edited[0].head = 'f'.repeat(64);
  writeFileSync(list, JSON.stringify(edited));
  assert.equal(check().ok, false);
  assert.match(check().detail, /was changed/);
  writeFileSync(list, saved);
  assert.equal(check().ok, true);
  // truncated, then more work and another checkpoint attempt: the newest checkpoint no longer holds, so nothing new is trusted
  const before = store.load().length;
  db.exec('DELETE FROM change_log WHERE id > (SELECT MAX(id) - 2 FROM change_log)');
  svc.createUser({ username: 'evelyn', role: 'viewer', password: 'a fine long passphrase' });
  svc.anchorAudit();
  assert.equal(store.load().length, before);
  assert.equal(check().ok, false);
});

test('V11: setups without a checkpoint store stay healthy and say so', () => {
  const svc = openMemoryService();
  const c = svc.checkBooks().checks.find((x) => x.id === 'audit_anchor')!;
  assert.equal(c.ok, true);
  assert.match(c.detail, /No outside checkpoints/);
});
