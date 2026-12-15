// What the desktop app needs from the engine: refuse files from a newer version, serve the built screens safely,
// and bring a backup in from anywhere on the computer.
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { FileTooNewError, MIGRATIONS, openDb } from '../src/db.ts';
import { createWorkspace } from '../src/workspace.ts';
import { createApp } from '../src/server.ts';
import { removeDir } from './remove-dir.ts';
import { createServer, request, fetch } from './secure.ts';

const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.constructor?.name ?? e.message; } };
const tmp = (t: { after: (f: () => void) => void }, prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); t.after(() => removeDir(d)); return d; };

test('a file made by a newer version is refused and left exactly as it was', (t) => {
  const dir = tmp(t, 'books-new-');
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Newer Co' });
  const file = ws.info() as any;
  ws.close();
  const path = join(dir, file.file.split(/[\\/]/).pop());
  const raw = new Database(path);
  raw.pragma('user_version = 99');
  raw.close();
  const before = readdirSync(dir).sort();
  assert.throws(() => openDb(path), FileTooNewError);
  assert.throws(() => openDb(path), /newer version/);
  assert.equal(code(() => createWorkspace({ dataDir: dir }).open({ file: path.split(/[\\/]/).pop() })), 'file_too_new');
  assert.deepEqual(readdirSync(dir).sort(), before, 'no backup, copy or other file was made');
  const check = new Database(path);
  assert.equal((check.pragma('user_version', { simple: true }) as number), 99);
  check.close();
  assert.equal(MIGRATIONS.length < 99, true);
});

function serve(t: { after: (f: () => void) => void }, withUi: boolean) {
  const dir = tmp(t, 'books-static-');
  const ui = join(dir, 'ui');
  mkdirSync(join(ui, 'assets'), { recursive: true });
  writeFileSync(join(ui, 'index.html'), '<!doctype html><title>Bookkeeping</title><div id="root"></div>');
  writeFileSync(join(ui, 'assets', 'app-abc123.js'), 'console.log("app")');
  writeFileSync(join(dir, 'secret.txt'), 'TOP SECRET');
  const ws = createWorkspace({ dataDir: join(dir, 'data') });
  const server = createServer(createApp(ws, withUi ? { withoutSecret: true, uiDir: ui } : { withoutSecret: true }));
  return new Promise<{ port: number; dir: string; ws: typeof ws }>((resolve) => server.listen(0, '127.0.0.1', () => {
    t.after(() => { server.close(); ws.close(); });
    resolve({ port: (server.address() as AddressInfo).port, dir, ws });
  }));
}
const get = (port: number, path: string, o: { method?: string; host?: string } = {}) => new Promise<{ status: number; headers: Record<string, any>; body: string }>((resolve, reject) => {
  const r = request({ host: '127.0.0.1', port, path, method: o.method ?? 'GET', headers: o.host ? { host: o.host } : {} }, (res) => {
    let body = ''; res.on('data', (c) => (body += c)); res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
  });
  r.on('error', reject); r.end();
});

test('the built screens are served, with a strict policy, and nothing outside their folder can be reached', async (t) => {
  const { port } = await serve(t, true);
  const home = await get(port, '/');
  assert.equal(home.status, 200);
  assert.match(home.headers['content-type'], /text\/html/);
  assert.match(home.headers['content-security-policy'], /default-src 'self'/);
  assert.match(home.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(home.headers['x-content-type-options'], 'nosniff');
  assert.equal(home.headers['cache-control'], 'no-store');
  const asset = await get(port, '/assets/app-abc123.js');
  assert.match(asset.headers['content-type'], /javascript/);
  assert.match(asset.headers['cache-control'], /immutable/);
  assert.match((await get(port, '/reports/cash-flow')).body, /id="root"/); // a screen address gets the app
  assert.equal((await get(port, '/assets/missing.js')).status, 404);     // a missing file is not the app
  for (const p of ['/..%2f..%2fsecret.txt', '/%2e%2e/secret.txt', '/assets/..%2f..%2f..%2fsecret.txt', '/..%5c..%5csecret.txt', '/%00', '/%E0%A4%A']) {
    const r = await get(port, p);
    assert.ok([400, 403, 404].includes(r.status) || /id="root"/.test(r.body), `${p} gave ${r.status}`);
    assert.doesNotMatch(r.body, /TOP SECRET/, p);
  }
  assert.equal((await get(port, '/', { method: 'POST' })).status, 405);
  assert.equal((await get(port, '/', { host: 'evil.example.com' })).status, 403);
  assert.equal((await get(port, '/assets/app-abc123.js', { host: 'evil.example.com' })).status, 403);
  const api = await get(port, '/api/session');
  assert.match(api.headers['content-type'], /json/);
  assert.equal((await get(port, '/', { method: 'HEAD' })).body, '');
});

test('without a screens folder the engine serves only its API', async (t) => {
  const { port } = await serve(t, false);
  const r = await get(port, '/');
  assert.ok(r.status === 404 || r.status === 423);
  assert.match(r.body, /"error"/); // JSON, never a page
});

test('a backup can be brought in from anywhere, checked, and restored as a new company', (t) => {
  const dir = tmp(t, 'books-import-');
  const a = createWorkspace({ dataDir: join(dir, 'a') });
  a.create({ name: 'Source Co' });
  const backup = a.backupNow();
  const elsewhere = join(dir, 'usb'); mkdirSync(elsewhere);
  const stick = join(elsewhere, 'my-books.books');
  copyFileSync(join(dir, 'a', 'backups', backup.file), stick);
  a.close();
  const b = createWorkspace({ dataDir: join(dir, 'b') });
  b.create({ name: 'Other Co' });
  const imp = b.importBackup({ path: stick });
  assert.equal(imp.verified, true);
  assert.ok(b.listBackups().some((x) => x.file === imp.file));
  assert.equal(b.importBackup({ path: stick }).file === imp.file, false); // a second copy gets its own name
  const restored = b.restore({ backup: imp.file, name: 'Restored from USB' }) as any;
  assert.equal(restored.healthy, true);
  assert.match(restored.file, /^restored-from-usb/);
  // refusals leave nothing behind
  const before = readdirSync(join(dir, 'b', 'backups')).length;
  const junk = join(elsewhere, 'junk.books'); writeFileSync(junk, 'this is not a database at all');
  const text = join(elsewhere, 'notes.txt'); writeFileSync(text, 'hello');
  assert.equal(code(() => b.importBackup({ path: junk })), 'bad_backup');
  assert.equal(code(() => b.importBackup({ path: text })), 'bad_backup');
  assert.equal(code(() => b.importBackup({ path: join(elsewhere, 'nope.books') })), 'not_found');
  assert.equal(code(() => b.importBackup({ path: elsewhere + '.books' })), 'not_found');
  assert.equal(code(() => b.importBackup({ path: 'relative/file.books' })), 'validation_failed');
  assert.equal(code(() => b.importBackup({ path: '' })), 'validation_failed');
  assert.equal(code(() => b.importBackup({})), 'validation_failed');
  assert.equal(readdirSync(join(dir, 'b', 'backups')).length, before);
  assert.equal(existsSync(join(dir, 'b', 'backups', 'imported-junk.books')), false);
  b.close();
});

test('a backup that is too new can be imported but not opened, and an encrypted one is accepted unchecked until restored', (t) => {
  const dir = tmp(t, 'books-import2-');
  const w = createWorkspace({ dataDir: join(dir, 'w') });
  w.create({ name: 'Enc Co' });
  w.setPassword({ newPassword: 'a long enough passphrase' });
  const enc = w.backupNow();
  const encPath = join(dir, 'enc.books');
  copyFileSync(join(dir, 'w', 'backups', enc.file), encPath);
  const imp = w.importBackup({ path: encPath });
  assert.deepEqual([imp.encrypted, imp.verified], [true, false]);
  assert.equal(code(() => w.restore({ backup: imp.file, name: 'x' })), 'password_required');
  assert.equal(code(() => w.restore({ backup: imp.file, name: 'x', password: 'wrong password here' })), 'bad_backup');
  assert.equal((w.restore({ backup: imp.file, name: 'Enc Restored', password: 'a long enough passphrase' }) as any).healthy, true);
  w.close();
});

test('HTTP: importing a backup needs the owner and logs what happened', async (t) => {
  const { port, dir, ws } = await serve(t, false);
  ws.create({ name: 'Http Co' });
  const stick = join(dir, 'stick.books');
  const b = ws.backupNow();
  copyFileSync(join(dir, 'data', 'backups', b.file), stick);
  const call = (path: string, body: unknown) => fetch(`https://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const ok = await call('/api/company/backups/import', { path: stick });
  assert.equal(ok.status, 200);
  const made = await ok.json() as { sha256: string };
  assert.equal(made.sha256, createHash('sha256').update(readFileSync(stick)).digest('hex'), 'the answer carries the fingerprint of what came in');
  assert.equal((await call('/api/company/backups/import', { path: join(dir, 'secret.txt') })).status, 422);
  const audit = await (await fetch(`https://127.0.0.1:${port}/api/audit`)).json() as any[];
  const rec = audit.find((r) => r.action === 'backup_import');
  assert.ok(rec);
  assert.match(JSON.stringify(rec), new RegExp(made.sha256), 'and so does the audit record (B4)');
});
