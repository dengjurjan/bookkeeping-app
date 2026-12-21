// The owner can accept a company file that was moved to another computer, whose outside checkpoints were signed with the other computer's key.
// Only when nothing contradicts the file; never for a trail that was cut short or rewritten.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCheckpointStore } from '../src/checkpoints.ts';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { OWNER_PW, secureOwner } from './support.ts';
import { removeDir } from './remove-dir.ts';

const PW = 'a fine long passphrase';
function setup(t: { after: (f: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'books-accept-'));
  t.after(() => removeDir(dir));
  const store = createCheckpointStore(dir, 'co.books');
  const db = openDb(':memory:');
  const svc = createService(db, { checkpoints: store, today: () => '2026-06-30' });
  secureOwner(svc);
  for (const n of ['ann', 'bob', 'cyrus']) svc.createUser({ username: n, role: 'viewer', password: PW });
  svc.anchorAudit();
  db.exec('DROP TRIGGER change_log_no_update; DROP TRIGGER change_log_no_delete;');
  const check = () => svc.checkBooks().checks.find((c) => c.id === 'audit_anchor')!;
  /** The file was moved here: the same notes, written down with another computer's key. */
  const move = () => {
    const other = createCheckpointStore(join(dir, 'other-computer'), 'co.books');
    for (const c of store.load()) other.save(c.rows, c.head, c.at);
    writeFileSync(join(dir, 'checkpoints', 'co.books.json'), readFileSync(join(dir, 'other-computer', 'checkpoints', 'co.books.json')));
  };
  return { dir, store, db, svc, check, move };
}
const code = (f: () => unknown) => { try { f(); } catch (e) { return (e as { code?: string }).code; } return undefined; };

test('a moved file fails the check, and the owner can accept it with their password and a reason; the acceptance is in the audit trail', (t) => {
  const { store, svc, check, move } = setup(t);
  move();
  assert.equal(check().ok, false);
  assert.match(check().detail, /was changed/);
  assert.equal(store.load().every((c) => !c.genuine), true);
  assert.equal(code(() => svc.acceptOutsideCheckpoints({ reason: '' }, OWNER_PW)), 'validation_failed', 'a reason is required');
  assert.equal(code(() => svc.acceptOutsideCheckpoints({ reason: 'moved from the other Mac' }, null)), 'step_up_required');
  assert.equal(code(() => svc.acceptOutsideCheckpoints({ reason: 'moved from the other Mac' }, 'not the password')), 'step_up_failed');
  assert.equal(check().ok, false, 'nothing changed yet');
  svc.acceptOutsideCheckpoints({ reason: 'moved from the other Mac' }, OWNER_PW);
  assert.equal(check().ok, true, check().detail);
  assert.equal(store.load().every((c) => c.genuine), true, 'fresh notes signed here');
  const rec = svc.listAudit({}).find((r: { action: string }) => r.action === 'accept_outside_checkpoints') as { detail: { reason: string; notesNotSignedHere: number } };
  assert.ok(rec, 'the acceptance is recorded');
  assert.equal(rec.detail.reason, 'moved from the other Mac');
  assert.ok(rec.detail.notesNotSignedHere >= 1);
  svc.createUser({ username: 'deedee', role: 'viewer', password: PW });
  assert.equal(check().ok, true, 'later work is judged by the new notes in the normal way');
  assert.equal(code(() => svc.acceptOutsideCheckpoints({ reason: 'again' }, OWNER_PW)), 'nothing_to_accept');
});

test('only an owner may accept', (t) => {
  const { svc, move } = setup(t);
  move();
  const viewer = svc.listUsers().find((u: { username: string }) => u.username === 'ann')!;
  assert.equal(code(() => svc.as(viewer.id, () => svc.acceptOutsideCheckpoints({ reason: 'moved it' }, PW))), 'forbidden');
});

test('a trail that was cut short, or rewritten, is never accepted, even when the notes are not signed here', (t) => {
  const a = setup(t);
  a.move();
  a.db.exec('DELETE FROM change_log WHERE id > (SELECT MAX(id) - 2 FROM change_log)');
  assert.equal(code(() => a.svc.acceptOutsideCheckpoints({ reason: 'moved it' }, OWNER_PW)), 'contradicted');
  assert.equal(a.check().ok, false);
  const b = setup(t);
  b.move();
  const list = join(b.dir, 'checkpoints', 'co.books.json');
  const edited = JSON.parse(readFileSync(list, 'utf8')); edited[0].head = 'f'.repeat(64);
  writeFileSync(list, JSON.stringify(edited));
  assert.equal(code(() => b.svc.acceptOutsideCheckpoints({ reason: 'moved it' }, OWNER_PW)), 'contradicted');
  assert.equal(b.check().ok, false);
});

test('a trail whose own chain is broken is not accepted, and a closed month that no longer matches its seal is not accepted', (t) => {
  const a = setup(t);
  a.move();
  a.db.prepare("UPDATE change_log SET detail = '{\"x\":1}' WHERE id = (SELECT MIN(id) FROM change_log WHERE hash IS NOT NULL)").run();
  assert.equal(code(() => a.svc.acceptOutsideCheckpoints({ reason: 'moved it' }, OWNER_PW)), 'audit_chain_broken');
  const b = setup(t);
  b.move();
  b.store.saveSeal('2026-05', 'a'.repeat(64), '2026-06-01T00:00:00.000Z');
  assert.equal(code(() => b.svc.acceptOutsideCheckpoints({ reason: 'moved it' }, OWNER_PW)), 'contradicted');
});

test('with nothing wrong there is nothing to accept, and a setup with no outside checkpoints says so', (t) => {
  const { svc } = setup(t);
  assert.equal(code(() => svc.acceptOutsideCheckpoints({ reason: 'just in case' }, OWNER_PW)), 'nothing_to_accept');
  const plain = createService(openDb(':memory:'), { today: () => '2026-06-30' });
  assert.equal(code(() => plain.acceptOutsideCheckpoints({ reason: 'just in case' }, null)), 'no_checkpoints');
});
