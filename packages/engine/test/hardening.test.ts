// Fixes from the preliminary audit (V03, V05, V07, V09, V13, V14): each one is pinned by a test that fails if it is undone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { sameOrigin } from '../src/origin.ts';
import { createApp, limitRequests } from '../src/server.ts';
import { createWorkspace } from '../src/workspace.ts';
import { checkBuild } from '../../desktop/release-guard.mjs';
import { removeDir } from './remove-dir.ts';
import { createServer, request, fetch } from './secure.ts';

const here = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(join(here, p), 'utf8');

test('V09: an origin must match exactly, not just start the same way', () => {
  const o = 'http://127.0.0.1:5174';
  assert.equal(sameOrigin('http://127.0.0.1:5174/', o), true);
  assert.equal(sameOrigin('http://127.0.0.1:5174/app?x=1', o), true);
  assert.equal(sameOrigin('http://127.0.0.1:51740/', o), false, 'port 51740 is not port 5174');
  assert.equal(sameOrigin('http://127.0.0.1:5174.evil.test/', o), false);
  assert.equal(sameOrigin('http://127.0.0.1:5174@evil.test/', o), false); // secret-scan:allow
  assert.equal(sameOrigin('https://127.0.0.1:5174/', o), false, 'another scheme is another origin');
  assert.equal(sameOrigin('about:blank', o), false);
  assert.equal(sameOrigin('not a url', o), false);
});

test('V09: the shell trusts only the main frame of its own page', () => {
  const main = read('../../desktop/src/main.ts');
  assert.match(main, /sameOrigin\(e\.senderFrame\.url, origin\)/);
  assert.match(main, /e\.senderFrame === mainWindow\.webContents\.mainFrame/);
  assert.doesNotMatch(main, /senderFrame\.url\.startsWith/);
});


test('V14: a request from the same host but another scheme or port is refused', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'books-hard-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Hard Co' });
  const server = limitRequests(createServer(createApp(ws, { withoutSecret: true })));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); });
  const port = (server.address() as AddressInfo).port;
  const get = (origin?: string) => fetch(`https://127.0.0.1:${port}/api/session`, { headers: origin ? { origin } : {} }).then((r) => r.status);
  assert.equal(await get(), 200);
  assert.equal(await get(`https://127.0.0.1:${port}`), 200);
  assert.equal(await get(`http://127.0.0.1:${port}`), 403, 'http is not the https origin');
  assert.equal(await get(`https://127.0.0.1:${port + 1}`), 403);
  assert.equal(await get('http://evil.test'), 403);
  assert.equal(await get('null'), 403);

  // V05: a body that declares itself too big is refused before it is sent, and one that lies is cut off.
  const send = (headers: Record<string, string>, chunks: Buffer[]) => new Promise<{ status: number | null; closed: boolean }>((resolve) => {
    const req = request({ host: '127.0.0.1', port, method: 'POST', path: '/api/accounts', headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      res.resume(); res.on('end', () => resolve({ status: res.statusCode ?? null, closed: false }));
    });
    req.on('error', () => resolve({ status: null, closed: true }));
    for (const c of chunks) req.write(c);
    req.end();
  });
  const declared = await send({ 'content-length': String(5_000_000) }, [Buffer.from('{')]);
  assert.equal(declared.status, 413, 'the declared size alone is enough to refuse');
  const flood = await send({}, Array.from({ length: 40 }, () => Buffer.alloc(100_000, 120)));
  assert.ok(flood.status === 413 || flood.closed, 'a chunked body past twice the limit is refused or cut off');
});

test('V05: the engine puts time limits on how a request arrives', () => {
  const s = { headersTimeout: 0, requestTimeout: 0, keepAliveTimeout: 0 };
  limitRequests(s);
  assert.ok(s.headersTimeout > 0 && s.headersTimeout <= 30_000);
  assert.ok(s.requestTimeout > 0 && s.requestTimeout <= 300_000);
  assert.ok(s.keepAliveTimeout > 0 && s.keepAliveTimeout <= 10_000);
  assert.match(read('../src/server.ts'), /limitRequests\(createSecureServer\(creds, createApp\(workspace/, 'the standalone engine uses them, and speaks TLS');
  assert.match(read('../../desktop/src/main.ts'), /limitRequests\(createSecureServer\(creds, \(req, res\) => handler\(req, res\)\)\)/, 'and so does the desktop app (it serves the engine, or the spoke proxy, through one handler)');
});

test('V07: the standalone engine keeps no request log unless asked', () => {
  assert.match(read('../src/server.ts'), /devLog: process\.env\.BOOKS_DEV_LOG === '1'/);
  assert.doesNotMatch(read('../src/server.ts'), /createApp\(workspace, \{ devLog: true \}\)/);
  assert.match(read('../../../package.json'), /"engine": "BOOKS_DEV_LOG=1 node/, 'the development script still turns it on');
});

test('V13: a release must be signed and updates must come over https', () => {
  assert.deepEqual(checkBuild({ release: false, signing: false, updateUrl: undefined }), [], 'an unsigned development build is fine');
  assert.equal(checkBuild({ release: true, signing: false, updateUrl: 'https://updates.example.com' }).length, 1);
  assert.equal(checkBuild({ release: true, signing: true, updateUrl: undefined }).length, 1);
  assert.equal(checkBuild({ release: true, signing: true, updateUrl: 'https://updates.example.com/app' }).length, 0);
  assert.equal(checkBuild({ release: false, signing: false, updateUrl: 'http://updates.example.com' }).length, 1, 'plain http is never accepted');
  assert.equal(checkBuild({ release: false, signing: false, updateUrl: 'not a url' }).length, 1);
  assert.match(read('../../desktop/pack.mjs'), /checkBuild\(/);
  assert.match(read('../../../package.json'), /"desktop:release": ".*BOOKS_RELEASE=1/);
});

test('V03: company files and their leftovers can never be committed or packaged', () => {
  const ignore = read('../../../.gitignore').split(/\r?\n/); // a Windows checkout may end lines with CR as well
  for (const p of ['*.books', '*.books-*', '*.books.*', 'data/', '*.pem', '*.p12', '.env']) assert.ok(ignore.includes(p), `.gitignore must keep ${p}`);
  const script = read('../../../scripts/package-source.mjs');
  assert.match(script, /git\('archive'/, 'the source package is built from what git tracks');
  assert.match(script, /Refusing to package/);
});

// ---- V06 and V10: a backup is proved to be one of ours before it is opened, and its password cannot be guessed without limit
import { mkdtempSync, rmSync, copyFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3-multiple-ciphers';
import { inspectCompanyFile } from '../src/db.ts';

const codeOf = (fn: () => unknown) => { try { fn(); return 'ok'; } catch (e: any) { return e.code ?? e.message; } };
function company(t: { after: (f: () => void) => void }, password?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'books-v06-'));
  const ws = createWorkspace({ dataDir: join(dir, 'w') });
  // Close the company first, then remove the folder: Windows will not delete a file that is still open.
  t.after(() => { try { ws.close(); } catch { /* already closed */ } removeDir(dir); });
  ws.create({ name: 'Proof Co', ...(password ? { password } : {}) });
  return { dir, ws };
}

test('V06: another program\'s SQLite file is refused, and never turned into a company file', (t) => {
  const { dir, ws } = company(t);
  const foreign = join(dir, 'w', 'backups', 'foreign.books');
  const db = new Database(foreign);
  db.exec('CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes(body) VALUES (\'hello\');');
  db.close();
  assert.match(inspectCompanyFile(foreign) ?? '', /not a company file/);
  assert.equal(codeOf(() => ws.restore({ backup: 'foreign.books', name: 'Fake' })), 'bad_backup');
  assert.equal(ws.listFiles().length, 1, 'nothing was left behind');
  assert.equal(ws.info().open && (ws.info() as any).name, 'Proof Co', 'and the open company is untouched');
});

test('V06: a backup whose ledger does not balance, or from a newer program, is refused before it is opened', (t) => {
  const { dir, ws } = company(t);
  const good = ws.backupNow();
  assert.equal(inspectCompanyFile(join(dir, 'w', 'backups', good.file)), null, 'a real backup passes');

  const bad = join(dir, 'w', 'backups', 'unbalanced.books');
  copyFileSync(join(dir, 'w', 'backups', good.file), bad);
  const db = new Database(bad);
  const acct = (db.prepare("SELECT id FROM accounts LIMIT 2").all() as { id: string }[]);
  db.pragma('foreign_keys = OFF');
  // the safeguards would stop us forging it; this is a tampered copy
  const triggers = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as { name: string }[]).map((r) => r.name);
  for (const n of triggers) db.exec(`DROP TRIGGER "${n}"`);
  db.prepare("INSERT INTO journal_entries(id, number, date, memo, status, source, created_by, device_id, created_at) VALUES ('e1', 1, '2026-01-01', 'forged', 'posted', 'manual', 'user-owner', 'd', 'now')").run();
  db.prepare("INSERT INTO journal_lines(id, entry_id, line_no, account_id, debit, credit) VALUES ('l1', 'e1', 1, ?, 500, 0)").run(acct[0]!.id);
  db.close();
  const why = inspectCompanyFile(bad);
  assert.match(why ?? '', /debits that do not equal credits|do not equal|built-in safeguards are not the ones/);
  assert.equal(codeOf(() => ws.restore({ backup: 'unbalanced.books', name: 'Forged' })), 'bad_backup');

  const newer = join(dir, 'w', 'backups', 'newer.books');
  copyFileSync(join(dir, 'w', 'backups', good.file), newer);
  const n = new Database(newer); n.pragma('user_version = 9999'); n.close();
  assert.match(inspectCompanyFile(newer) ?? '', /newer version/);
  assert.equal(codeOf(() => ws.restore({ backup: 'newer.books', name: 'Newer' })), 'bad_backup');

  const junk = join(dir, 'w', 'backups', 'junk.books');
  writeFileSync(junk, 'this is not a database at all');
  // text that is not a database looks like an encrypted file, so it asks for a password; with one, it is refused as not a company file
  assert.equal(codeOf(() => ws.restore({ backup: 'junk.books', name: 'Junk' })), 'password_required');
  assert.equal(codeOf(() => ws.restore({ backup: 'junk.books', name: 'Junk', password: 'whatever it might be' })), 'bad_backup');
  assert.equal(ws.listFiles().length, 1, 'none of them left a file behind');
});

test('V10: guessing a backup\'s password locks that backup for a while, and a right guess resets it', (t) => {
  const { ws } = company(t, 'the right backup password');
  const b = ws.backupNow();
  const guess = (pw: string) => codeOf(() => ws.restore({ backup: b.file, name: 'Guess', password: pw }));
  for (let i = 0; i < 5; i++) assert.equal(guess('wrong password ' + i), 'bad_backup');
  assert.equal(guess('the right backup password'), 'locked', 'even the right password has to wait');
  assert.equal(ws.listFiles().length, 1, 'and nothing was created meanwhile');
});

test('V10: a right password before the limit clears the misses', (t) => {
  const { ws } = company(t, 'the right backup password');
  const b = ws.backupNow();
  const guess = (pw: string) => codeOf(() => ws.restore({ backup: b.file, name: 'Guess ' + pw.length, password: pw }));
  for (let i = 0; i < 4; i++) assert.equal(guess('wrong password ' + i), 'bad_backup');
  assert.equal(guess('the right backup password'), 'ok');
  for (let i = 0; i < 4; i++) assert.equal(guess('wrong again ' + i), 'bad_backup', 'the count started over');
});

// ---- V01: the standalone engine answers nobody who lacks its secret
import { statSync, readFileSync as readFile2 } from 'node:fs';
import { engineSecret } from '../src/secret.ts';

test('V01: the standalone engine makes a fresh secret each start, in a file only its user can read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'books-secret-'));
  try {
    const file = join(dir, '.engine-secret');
    const a = engineSecret(file, {});
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.equal(readFile2(file, 'utf8').trim(), a);
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600); // Windows has no owner/group/other bits
    assert.notEqual(engineSecret(file, {}), a, 'a new one every start');
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600); // Windows has no owner/group/other bits
    assert.equal(engineSecret(file, { BOOKS_SECRET: 'x'.repeat(40) }), 'x'.repeat(40), 'one supplied by the environment wins');
    assert.throws(() => engineSecret(file, { BOOKS_SECRET: 'short' }), /at least 32/);
  } finally { removeDir(dir); }
});

test('V01: the standalone engine requires the secret, and the development proxy supplies it', () => {
  const server = readFileSync(join(here, '../src/server.ts'), 'utf8');
  assert.match(server, /const secret = engineSecret\(/);
  assert.match(server, /createApp\(workspace, \{ devLog: process\.env\.BOOKS_DEV_LOG === '1', secret, hub, hubControl \}\)/);
  const vite = readFileSync(join(here, '../../ui/vite.config.ts'), 'utf8');
  assert.match(vite, /setHeader\('x-books-secret'/);
  assert.ok(readFileSync(join(here, '../../../.gitignore'), 'utf8').split(/\r?\n/).includes('.engine-secret*'), 'the secret files are never committed');
});

test('V01: with the secret set, a request without it is refused even though automatic sign-in is on', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-v01-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Secret Co' });
  const server = limitRequests(createServer(createApp(ws, { secret: 'a'.repeat(64) })));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); });
  const port = (server.address() as AddressInfo).port;
  const status = (path: string, headers: Record<string, string> = {}) => fetch(`https://127.0.0.1:${port}${path}`, { headers }).then((r) => r.status);
  for (const p of ['/api/session', '/api/accounts', '/api/company', '/api/company/files']) {
    assert.equal(await status(p), 403, `${p} without the secret`);
    assert.equal(await status(p, { 'x-books-secret': 'b'.repeat(64) }), 403, `${p} with a wrong secret`);
  }
  assert.equal(await status('/api/accounts', { 'x-books-secret': 'a'.repeat(64) }), 200);
});
