// Second phase: what is readable on disk, how passwords are stored, and what the developer log may show.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { scryptSync, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace } from '../src/workspace.ts';
import { createApp } from '../src/server.ts';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { removeDir } from './remove-dir.ts';
import { createServer, fetch } from './secure.ts';

const NAME = 'Zebra Mango Ledger Co';
const PW = 'the file passphrase 123';
const tmp = (t: { after: (f: () => void) => void }) => { const d = mkdtempSync(join(tmpdir(), 'books-enc-')); t.after(() => removeDir(d)); return d; };
/** Every byte of every file in the folder (company files, write-ahead files, backups), so nothing readable can hide in a side file. */
function everything(dir: string): { file: string; bytes: Buffer }[] {
  const out: { file: string; bytes: Buffer }[] = [];
  const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else out.push({ file: p.slice(dir.length), bytes: readFileSync(p) }); } };
  walk(dir);
  return out;
}
const readable = (dir: string, needle = NAME) => everything(dir).filter((f) => f.bytes.includes(Buffer.from(needle)) || f.bytes.includes(Buffer.from(needle, 'utf16le'))).map((f) => f.file);
const hashOf = (db: ReturnType<typeof openDb>) => (db.prepare("SELECT password_hash FROM users WHERE id = 'user-owner'").get() as { password_hash: string }).password_hash;

test('a company created with a password is never readable on disk, not even in its write-ahead file or backups', (t) => {
  const dir = tmp(t);
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: NAME, password: PW });
  const svc = ws.service!;
  svc.as('user-owner', () => { svc.createCustomer({ name: 'Quokka Customer Ltd' }); });
  ws.backupNow();
  assert.deepEqual(readable(dir), [], 'the company name is nowhere in clear');
  assert.deepEqual(readable(dir, 'Quokka Customer'), [], 'nor is anything entered later');
  const file = everything(dir).find((f) => f.file.endsWith('.books') && !f.file.includes('backups'))!;
  assert.notEqual(file.bytes.toString('latin1', 0, 15), 'SQLite format 3', 'the header is not the plain SQLite one');
  ws.close();
});

test('turning encryption on, changing the password and turning it off each leave the file in the state they claim', (t) => {
  const dir = tmp(t);
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: NAME });
  assert.notDeepEqual(readable(dir), [], 'before: plain');
  ws.setPassword({ newPassword: PW });
  assert.deepEqual(readable(dir), [], 'after: nothing in clear in the file or its side files');
  const file = (ws.info() as { file: string }).file;
  ws.setPassword({ newPassword: 'another passphrase 456', currentPassword: PW });
  ws.close();
  const wrong = createWorkspace({ dataDir: dir });
  assert.throws(() => wrong.open({ file, password: PW }), (e: { code?: string }) => /password/.test(String(e.code)), 'the old password no longer opens it');
  wrong.close();
  const again = createWorkspace({ dataDir: dir });
  again.open({ file, password: 'another passphrase 456' });
  again.removePassword({ currentPassword: 'another passphrase 456' });
  assert.notDeepEqual(readable(dir), [], 'removed: plain again, as asked');
  again.close();
});

test('the engine never accepts a short file password, however it is set, and leaves no half-made file', (t) => {
  const dir = tmp(t);
  const ws = createWorkspace({ dataDir: dir });
  assert.throws(() => ws.create({ name: NAME, password: 'short' }), (e: { status?: number }) => e.status === 422);
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.books')), []);
  ws.create({ name: NAME });
  assert.throws(() => ws.setPassword({ newPassword: 'short' }), (e: { status?: number }) => e.status === 422);
  ws.close();
});

test('stored passwords use today\'s cost; older cheaper ones still work and are upgraded when that person signs in', () => {
  const db = openDb(':memory:');
  const svc = createService(db);
  svc.setPassword('user-owner', { newPassword: 'purple tractor window 99' });
  const first = hashOf(db);
  const [kind, n, r, p] = first.split('$');
  assert.deepEqual([kind, Number(n) >= 131072, r, p], ['scrypt', true, '8', '1']);
  svc.setPassword('user-owner', { newPassword: 'purple tractor window 99', currentPassword: 'purple tractor window 99' });
  assert.notEqual(hashOf(db), first, 'a new salt every time');
  // an old-style hash, as written by earlier versions
  const salt = randomBytes(16);
  const old = `scrypt$16384$8$1$${salt.toString('hex')}$${scryptSync('purple tractor window 99', salt, 32, { N: 16384, r: 8, p: 1 }).toString('hex')}`;
  db.prepare("UPDATE users SET password_hash = ? WHERE id = 'user-owner'").run(old);
  const owner = (db.prepare("SELECT username FROM users WHERE id = 'user-owner'").get() as { username: string }).username;
  assert.throws(() => svc.login({ username: owner, password: 'not the password at all' }), (e: { code?: string }) => e.code === 'bad_credentials');
  assert.equal(hashOf(db), old, 'a wrong try changes nothing');
  assert.ok(svc.login({ username: owner, password: 'purple tractor window 99' }).token);
  assert.ok(Number(hashOf(db).split('$')[1]) >= 131072, 'upgraded after the right password');
  assert.ok(svc.login({ username: owner, password: 'purple tractor window 99' }).token, 'and still signs in');
});

test('the developer log never holds a password, a token or a file password', async (t) => {
  const dir = tmp(t);
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: NAME });
  const app = createApp(ws, { withoutSecret: true, devLog: true });
  const server = createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); });
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, path: string, body?: unknown, token?: string) => {
    const res = await fetch(`https://127.0.0.1:${port}${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return res.json().catch(() => null) as Promise<any>;
  };
  const oid = (await call('GET', '/api/users'))[0].id;
  await call('POST', `/api/users/${oid}/password`, { newPassword: 'Sensitive login pass 1234' });
  await call('PUT', '/api/session/auto-sign-in', { userId: null });
  const login = await call('POST', '/api/session/login', { username: 'owner', password: 'Sensitive login pass 1234' });
  await call('POST', '/api/company/password', { newPassword: 'Sensitive file pass 5678' }, login.token);
  await call('POST', '/api/company/password', { newPassword: 'Sensitive file pass 9999', currentPassword: 'Sensitive file pass 5678' }, login.token);
  const logText = JSON.stringify(await call('GET', '/api/dev/log', undefined, login.token));
  assert.ok(logText.length > 200, 'the log has entries to look at: ' + logText.slice(0, 120));
  for (const secret of ['Sensitive login pass', 'Sensitive file pass', login.token as string]) assert.ok(!logText.includes(secret), `the log shows ${secret.slice(0, 18)}…`);
});
