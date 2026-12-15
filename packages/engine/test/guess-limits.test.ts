// A2 of docs/PLAN-ADDENDUM.md (SEC-4, SEC-10): every route that compares a typed password with a secret counts misses and locks, the locks grow, and they survive a restart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace } from '../src/workspace.ts';
import { createSecretStore } from '../src/secrets.ts';
import { removeDir } from './remove-dir.ts';

const owner = { username: 'admin', firstName: 'Ada', lastName: 'Lovelace', password: 'an unrelated phrase of words 7' };
const FILE_PW = 'a different file phrase 55';
const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const keychain = { available: () => true, encrypt: (s: string) => Buffer.from(s, 'utf8'), decrypt: (b: Buffer) => b.toString('utf8') };

function setup(t: { after: (f: () => void) => void }, clock: () => Date) {
  const dir = mkdtempSync(join(tmpdir(), 'books-guess-'));
  const mk = () => createWorkspace({ dataDir: dir, clock, secrets: createSecretStore(join(dir, 'secrets.json'), keychain) });
  const ws = mk();
  t.after(() => { ws.close(); removeDir(dir); });
  ws.create({ name: 'Locked Co', owner, password: FILE_PW });
  return { dir, ws, mk };
}

for (const [name, run] of [
  ['open at start', (ws: any, pw: string) => ws.autoUnlock({ enabled: true, password: pw })],
  ['change the password', (ws: any, pw: string) => ws.setPassword({ currentPassword: pw, newPassword: 'brand new phrase of words 9' })],
  ['remove the password', (ws: any, pw: string) => ws.removePassword({ currentPassword: pw })],
] as [string, (ws: any, pw: string) => unknown][]) {
  test(`SEC-4: ${name} counts wrong passwords, locks the file after five, and a right one still waits out the lock`, (t) => {
    let now = new Date('2026-12-14T10:00:00Z').getTime();
    const { ws } = setup(t, () => new Date(now));
    for (let i = 0; i < 5; i++) assert.equal(code(() => run(ws, 'wrong wrong wrong wrong ' + i)), 'wrong_password');
    assert.equal(code(() => run(ws, FILE_PW)), 'locked', 'even the right password waits while the file is locked');
    now += 61_000;
    assert.notEqual(code(() => run(ws, 'still wrong wrong wrong')), 'locked', 'the first lock is 60 seconds');
  });
}

test('SEC-4: wrong guesses through the three routes share one count with opening the file', (t) => {
  const now = new Date('2026-12-14T10:00:00Z').getTime();
  const { ws } = setup(t, () => new Date(now));
  assert.equal(code(() => ws.autoUnlock({ enabled: true, password: 'guess one guess one' })), 'wrong_password');
  assert.equal(code(() => ws.setPassword({ currentPassword: 'guess two guess two', newPassword: 'brand new phrase of words 9' })), 'wrong_password');
  assert.equal(code(() => ws.removePassword({ currentPassword: 'guess three guess' })), 'wrong_password');
  assert.equal(code(() => ws.autoUnlock({ enabled: true, password: 'guess four guess' })), 'wrong_password');
  assert.equal(code(() => ws.removePassword({ currentPassword: 'guess five guess' })), 'wrong_password');
  assert.equal(code(() => ws.autoUnlock({ enabled: true, password: FILE_PW })), 'locked');
});

test('SEC-10: the Administrator lock grows (30 s, 5 min, 15 min) and a restart does not clear it', (t) => {
  let now = new Date('2026-12-14T10:00:00Z').getTime();
  const { ws, mk, dir } = setup(t, () => new Date(now));
  const miss = (w: any) => code(() => w.appLogin({ username: 'admin', password: 'not the password at all' }));
  for (let i = 0; i < 5; i++) assert.equal(miss(ws), 'bad_credentials');
  assert.equal(miss(ws), 'locked');
  now += 31_000;
  for (let i = 0; i < 5; i++) assert.equal(miss(ws), 'bad_credentials', 'after the first wait the next five misses are allowed');
  assert.equal(miss(ws), 'locked');
  now += 31_000;
  assert.equal(miss(ws), 'locked', 'the second wait is five minutes, not thirty seconds');
  ws.close();
  const again = mk();
  t.after(() => again.close());
  assert.equal(miss(again), 'locked', 'a restarted program still waits');
  now += 301_000;
  assert.equal(code(() => again.appLogin({ username: 'admin', password: owner.password })), 'no error', 'and a right password works once the wait is over');
  void dir;
});

test('SEC-10: the recovery seed lock also grows and survives a restart', (t) => {
  let now = new Date('2026-12-14T10:00:00Z').getTime();
  const dir = mkdtempSync(join(tmpdir(), 'books-guess-'));
  const ws = createWorkspace({ dataDir: dir, clock: () => new Date(now) });
  t.after(() => { ws.close(); removeDir(dir); });
  ws.startRecovery();
  ws.create({ name: 'Plain Co', owner });
  const bad = (w: any) => code(() => w.recover({ seed: 'AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA', newPassword: 'brand new phrase of words 9' }));
  for (let i = 0; i < 5; i++) assert.equal(bad(ws), 'wrong_seed');
  assert.equal(bad(ws), 'locked');
  ws.close();
  const again = createWorkspace({ dataDir: dir, clock: () => new Date(now) });
  t.after(() => again.close());
  assert.equal(bad(again), 'locked');
  now += 61_000;
  for (let i = 0; i < 5; i++) assert.equal(bad(again), 'wrong_seed');
  now += 61_000;
  assert.equal(bad(again), 'locked', 'the second wait is ten minutes');
});
