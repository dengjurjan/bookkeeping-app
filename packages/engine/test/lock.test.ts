// One engine per company file: the lock beside the file, who holds it, and when a lock left behind by a crash is taken over.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace } from '../src/workspace.ts';
import { acquireLock, lockHolder, lockPathOf, LOCK_STALE_AFTER_MS } from '../src/lock.ts';
import { removeDir } from './remove-dir.ts';

const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const temp = () => mkdtempSync(join(tmpdir(), 'books-lock-'));
const alive = (...pids: number[]) => (pid: number) => pids.includes(pid);

test('opening a company takes the lock; closing gives it back', () => {
  const dir = temp();
  const ws = createWorkspace({ dataDir: dir });
  const { file } = ws.create({ name: 'Lock Co' });
  const path = join(dir, file as string);
  assert.ok(existsSync(lockPathOf(path)), 'the lock sits beside the file');
  assert.equal(JSON.parse(readFileSync(lockPathOf(path), 'utf8')).pid, process.pid);
  ws.close();
  assert.ok(!existsSync(lockPathOf(path)), 'closing releases it');
  removeDir(dir);
});

test('a second engine cannot open a file that is open: it is told who has it, and nothing changes', () => {
  const dir = temp();
  const first = createWorkspace({ dataDir: dir });
  const { file } = first.create({ name: 'One Engine Co' });
  first.close();
  const a = createWorkspace({ dataDir: dir });
  a.open({ file });
  const b = createWorkspace({ dataDir: dir });
  let message = '';
  try { b.open({ file }); } catch (e: any) { assert.equal(e.code, 'file_in_use'); assert.equal(e.status, 409); message = e.message; }
  assert.match(message, /already open/);
  assert.equal(b.info().open, false, 'the refused engine opened nothing');
  assert.equal(a.info().open, true, 'the holder is undisturbed');
  assert.ok(existsSync(lockPathOf(join(dir, file as string))), 'and still holds its lock');
  a.close();
  b.open({ file }); // once released, the other can have it
  b.close();
  removeDir(dir);
});

test('switching to another company releases the first one', () => {
  const dir = temp();
  const ws = createWorkspace({ dataDir: dir });
  const a = ws.create({ name: 'First Co' }).file as string;
  const b = ws.create({ name: 'Second Co' }).file as string;
  assert.ok(!existsSync(lockPathOf(join(dir, a))), 'the first is free again');
  assert.ok(existsSync(lockPathOf(join(dir, b))));
  const other = createWorkspace({ dataDir: dir });
  other.open({ file: a });
  assert.equal(code(() => ws.open({ file: a })), 'file_in_use', 'and the other engine now has it');
  other.close(); ws.close();
  removeDir(dir);
});

test('a company that is open elsewhere cannot be deleted from here', () => {
  const dir = temp();
  const a = createWorkspace({ dataDir: dir });
  const file = a.create({ name: 'Held Co' }).file as string;
  const b = createWorkspace({ dataDir: dir });
  b.create({ name: 'Other Co' });
  assert.equal(code(() => b.remove({ file, confirm: 'Held Co' })), 'file_in_use');
  assert.ok(existsSync(join(dir, file)), 'the file is still there');
  a.close(); b.close();
  removeDir(dir);
});

test('a failed open gives the lock back', () => {
  const dir = temp();
  const a = createWorkspace({ dataDir: dir });
  const file = a.create({ name: 'Secret Co', password: 'correct horse battery' }).file as string;
  a.close();
  const b = createWorkspace({ dataDir: dir });
  assert.equal(code(() => b.open({ file, password: 'wrong wrong wrong' })), 'wrong_password');
  assert.ok(!existsSync(lockPathOf(join(dir, file))), 'a wrong password does not leave the file locked');
  b.open({ file, password: 'correct horse battery' });
  b.close();
  removeDir(dir);
});

test('a lock left by a crashed process on this computer is taken over; a live one is not', () => {
  const dir = temp();
  const path = join(dir, 'x.books');
  writeFileSync(path, '');
  const dead = acquireLock(path, { machine: 'here', pid: 111, isAlive: alive(), heartbeat: false });
  // The process that made it is gone: a new engine takes the file.
  const taken = acquireLock(path, { machine: 'here', pid: 222, isAlive: alive(222), heartbeat: false });
  assert.equal(JSON.parse(readFileSync(lockPathOf(path), 'utf8')).pid, 222);
  // The old holder (a crashed process that somehow came back) cannot remove the new holder's lock.
  dead.release();
  assert.ok(existsSync(lockPathOf(path)), 'a lock that is no longer yours is never removed');
  assert.equal(code(() => acquireLock(path, { machine: 'here', pid: 333, isAlive: alive(222, 333), heartbeat: false })), 'file_in_use');
  taken.release();
  assert.ok(!existsSync(lockPathOf(path)));
  removeDir(dir);
});

test('a lock from another computer (a shared drive) is judged by its heartbeat, not by process numbers', () => {
  const dir = temp();
  const path = join(dir, 'x.books');
  writeFileSync(path, '');
  const theirs = acquireLock(path, { machine: 'BEA-LAPTOP', pid: 4242, heartbeat: false });
  const mine = { machine: 'ME', isAlive: alive(), heartbeat: false };
  assert.equal(code(() => acquireLock(path, mine)), 'file_in_use', 'a fresh lock is respected even though pid 4242 means nothing here');
  assert.equal(lockHolder(path, mine)?.machine, 'BEA-LAPTOP');
  try { acquireLock(path, mine); } catch (e: any) { assert.match(e.message, /on BEA-LAPTOP/); }
  // The other computer stops refreshing it (it crashed or lost the drive): after the stale time it can be taken.
  const old = new Date(Date.now() - LOCK_STALE_AFTER_MS - 5_000);
  utimesSync(lockPathOf(path), old, old);
  assert.equal(lockHolder(path, mine), null);
  acquireLock(path, mine).release();
  theirs.release(); // not ours any more: leaves nothing and removes nothing
  removeDir(dir);
});

test('a damaged lock file is not taken over at once, only when its heartbeat is old', () => {
  const dir = temp();
  const path = join(dir, 'x.books');
  writeFileSync(path, '');
  writeFileSync(lockPathOf(path), 'not json');
  assert.equal(code(() => acquireLock(path, { heartbeat: false })), 'file_in_use');
  const old = new Date(Date.now() - LOCK_STALE_AFTER_MS - 5_000);
  utimesSync(lockPathOf(path), old, old);
  acquireLock(path, { heartbeat: false }).release();
  removeDir(dir);
});

test('the lock file is not mistaken for a company file', () => {
  const dir = temp();
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Listed Co' });
  assert.deepEqual(ws.listFiles().map((f) => f.file), ['listed-co.books']);
  ws.close();
  removeDir(dir);
});
