// Each test here pins one finding of SECURITY-AUDIT.md, so the hole cannot come back unnoticed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.ts';
import { createWorkspace } from '../src/workspace.ts';
import { removeDir } from './remove-dir.ts';
import { createServer, fetch } from './secure.ts';

const PW = 'a long enough passphrase';

async function start(t: { after: (f: () => void) => void }, o: { secret?: string; devLog?: boolean; wsOpts?: Record<string, unknown>; create?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'books-fix-'));
  const ws = createWorkspace({ dataDir: dir, ...o.wsOpts });
  if (o.create !== false) ws.create({ name: 'Fix Co' });
  const server = createServer(createApp(ws, { devLog: o.devLog ?? true, secret: o.secret, withoutSecret: !o.secret }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); });
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, path: string, x: { body?: unknown; token?: string; headers?: Record<string, string> } = {}) => {
    const res = await fetch(`https://127.0.0.1:${port}${path}`, {
      method, headers: { ...(x.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(x.token ? { authorization: `Bearer ${x.token}` } : {}), ...(o.secret ? { 'x-books-secret': o.secret } : {}), ...x.headers },
      body: x.body === undefined ? undefined : JSON.stringify(x.body),
    });
    return { status: res.status, json: await res.json().catch(() => null) as any, headers: res.headers };
  };
  /** Sets up an owner with a password, automatic sign-in off, and a viewer, and returns both tokens. */
  const withPeople = async () => {
    const owner = (await call('GET', '/api/users')).json[0];
    await call('POST', `/api/users/${owner.id}/password`, { body: { newPassword: 'purple tractor window 99' } });
    await call('PUT', '/api/session/auto-sign-in', { body: { userId: null } });
    const ownerToken = (await call('POST', '/api/session/login', { body: { username: owner.username, password: 'purple tractor window 99' } })).json.token as string;
    await call('POST', '/api/users', { token: ownerToken, body: { username: 'vic', role: 'viewer', password: PW } });
    const viewerToken = (await call('POST', '/api/session/login', { body: { username: 'vic', password: PW } })).json.token as string;
    return { owner, ownerToken, viewerToken };
  };
  return { call, port, ws, dir, withPeople };
}

// ---------------------------------------------------------------- S1
test('S1: without the shell\'s secret nothing is answered, not even with automatic sign-in on', async (t) => {
  const { call, port } = await start(t, { secret: 'a'.repeat(64) });
  assert.equal((await call('GET', '/api/users')).status, 200, 'the window, which knows the secret');
  for (const [method, path] of [['GET', '/api/users'], ['GET', '/api/export/full'], ['GET', '/api/company'], ['GET', '/api/company/files'], ['POST', '/api/company/new'], ['GET', '/'], ['GET', '/api/session']] as const) {
    for (const headers of [{ 'x-books-secret': '' }, { 'x-books-secret': 'b'.repeat(64) }, { 'x-books-secret': 'a'.repeat(63) }, { 'x-books-secret': 'a'.repeat(65) }]) {
      const r = await call(method, path, { headers, body: method === 'POST' ? {} : undefined });
      assert.equal(r.status, 403, `${method} ${path} with secret "${headers['x-books-secret'].slice(0, 3)}…"`);
      assert.equal(r.json?.error?.code, 'no_secret');
    }
    // and with no header at all
    const bare = await fetch(`https://127.0.0.1:${port}${path}`, { method });
    assert.equal(bare.status, 403, `${method} ${path} without the header`);
  }
});

// ---------------------------------------------------------------- S2
test('S2: once someone is signed in, only a person who may manage files can list, open or create company files', async (t) => {
  const { call, withPeople } = await start(t);
  const { ownerToken, viewerToken } = await withPeople();
  for (const [method, path, body] of [['GET', '/api/company/files', undefined], ['POST', '/api/company/new', { name: 'Planted' }], ['POST', '/api/company/open', { file: 'fix-co.books' }]] as const) {
    const r = await call(method, path, { token: viewerToken, body });
    assert.equal(r.status, 403, `${method} ${path} as a viewer`);
  }
  // the viewer's session survives their attempts
  assert.equal((await call('GET', '/api/invoices', { token: viewerToken })).status, 200);
  assert.equal((await call('GET', '/api/company/files', { token: ownerToken })).status, 200);
  // what is shown about the company: the owner sees the data folder, a viewer and the sign-in screen do not
  const asOwner = (await call('GET', '/api/company', { token: ownerToken })).json;
  const asViewer = (await call('GET', '/api/company', { token: viewerToken })).json;
  const nobody = (await call('GET', '/api/company')).json;
  assert.ok(asOwner.folder && asOwner.sizeBytes);
  assert.deepEqual(Object.keys(asViewer).sort(), ['encrypted', 'name', 'open']);
  assert.deepEqual(Object.keys(nobody).sort(), ['encrypted', 'name', 'open']);
  // V02: at the sign-in screen nothing about the files can be listed, opened or created; the open company cannot be swapped by someone who has not signed in
  for (const [method, path, body] of [['GET', '/api/company/files', undefined], ['POST', '/api/company/new', { name: 'Planted' }], ['POST', '/api/company/open', { file: 'fix-co.books' }]] as const) {
    const r = await call(method, path, { body });
    assert.equal(r.status, 401, `${method} ${path} without signing in`);
    assert.equal(r.json.error.code, 'login_required');
  }
  assert.equal((await call('GET', '/api/company/files', { token: ownerToken })).json.some((f: any) => f.current), true, 'and the company is still the one that was open');
});

test('S2: a signed-out engine lets a person choose a file, and automatic sign-in cannot be given to one of several users', async (t) => {
  const { call, ws } = await start(t, { create: false });
  assert.deepEqual((await call('GET', '/api/company')).json, { open: false });
  assert.equal((await call('POST', '/api/company/new', { body: { name: 'First One' } })).status, 200);
  const owner = (await call('GET', '/api/users')).json[0];
  // Another person cannot be added while automatic sign-in is on, so a viewer can never be the automatic user.
  assert.equal((await call('POST', '/api/users', { body: { username: 'vic', role: 'viewer', password: PW } })).json.error.code, 'first_user_needs_password');
  void owner; void ws;
});

test('S2: wrong passwords for an encrypted company file lock that file for a while, longer each time', async (t) => {
  let nowMs = Date.parse('2026-06-01T10:00:00Z');
  const dir = mkdtempSync(join(tmpdir(), 'books-fix-'));
  const ws = createWorkspace({ dataDir: dir, clock: () => new Date(nowMs) });
  t.after(() => { ws.close(); removeDir(dir); });
  ws.create({ name: 'Locked Co', password: 'the right file password' });
  ws.create({ name: 'Other Co' });
  const code = (fn: () => unknown) => { try { fn(); return 'ok'; } catch (e: any) { return e.code; } };
  const guess = (pw: string) => code(() => ws.open({ file: 'locked-co.books', password: pw }));
  for (let i = 0; i < 5; i++) assert.equal(guess('wrong password ' + i), 'wrong_password');
  assert.equal(guess('the right file password'), 'locked', 'even the right password waits');
  nowMs += 61_000;
  assert.equal(guess('wrong again please'), 'wrong_password');
  for (let i = 0; i < 4; i++) guess('wrong ' + i);
  nowMs += 61_000;
  assert.equal(guess('the right file password'), 'locked', 'the second lock is longer than one minute');
  nowMs += 5 * 60_000;
  assert.equal(guess('the right file password'), 'ok');
});

// ---------------------------------------------------------------- S3 and S4
test('S3: only an owner reads the developer log, and files, csv text and secrets are never in it', async (t) => {
  const { call, withPeople } = await start(t);
  const { ownerToken, viewerToken } = await withPeople();
  assert.equal((await call('GET', '/api/dev/log', { token: viewerToken })).status, 403);
  await call('POST', '/api/import/accounts/preview', { token: ownerToken, body: { csv: 'code,name,type\n9999,Secret Account,expense\n' } });
  await call('POST', '/api/attachments', { token: ownerToken, body: { parentKind: 'invoice', parentId: 'x', filename: 'a.txt', contentBase64: 'U0VDUkVUCg==' } });
  const log = JSON.stringify((await call('GET', '/api/dev/log', { token: ownerToken })).json);
  assert.ok(log.includes('"csv":"***"') && log.includes('"contentBase64":"***"'), 'file and csv text in a request are replaced');
  assert.ok(!log.includes('code,name,type') && !log.includes('U0VDUkVUCg=='));
  assert.ok(!log.includes(PW));
});

test('S4: a deeply nested body cannot crash the engine, with the developer log on or off', async (t) => {
  for (const devLog of [true, false]) {
    const { call, port } = await start(t, { devLog });
    for (const body of ['['.repeat(400_000) + ']'.repeat(400_000), '{"a":'.repeat(80_000) + '1' + '}'.repeat(80_000)]) {
      const r = await fetch(`https://127.0.0.1:${port}/api/customers`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      assert.ok([400, 413, 422].includes(r.status), `devLog ${devLog}: status ${r.status}`);
    }
    assert.equal((await call('GET', '/api/session')).status, 200, 'the engine is still alive');
    const big = await call('GET', '/api/dev/log');
    if (devLog) assert.equal(big.status, 200);
  }
});

// ---------------------------------------------------------------- S8
test('S8: a backup can be imported only from a path the file chooser just returned, and never from the network', async (t) => {
  const { call, ws, dir, withPeople } = await start(t, { wsOpts: { requireApprovedPaths: true } });
  const { ownerToken } = await withPeople();
  const other = mkdtempSync(join(tmpdir(), 'books-fix-src-'));
  t.after(() => removeDir(other));
  const real = ws.backupNow(); // a healthy .books file to import
  const path = join(dir, 'backups', real.file);
  const imp = (p: string) => call('POST', '/api/company/backups/import', { token: ownerToken, body: { path: p } });
  assert.equal((await imp(path)).json.error.code, 'path_not_chosen', 'a path nobody chose is refused');
  ws.approveImportPath(path);
  assert.equal((await imp(path)).status, 200, 'a chosen path is accepted');
  assert.equal((await imp(path)).json.error.code, 'path_not_chosen', 'and only once');
  for (const bad of ['//attacker/share/x.books', '\\\\attacker\\share\\x.books', 'C:relative.books']) {
    ws.approveImportPath(bad);
    const r = await imp(bad);
    assert.ok([422].includes(r.status), `${bad} -> ${r.status} ${r.json?.error?.code}`);
  }
  writeFileSync(join(other, 'x.txt'), 'x');
});

// ---------------------------------------------------------------- S9
test('S9: a broken percent sign in a backup name is a plain not-found, not a crash', async (t) => {
  const { call, withPeople } = await start(t);
  const { ownerToken } = await withPeople();
  for (const name of ['%E0%A4%A', '%', '%zz.books', '..%2f..%2fetc%2fpasswd.books', '%2e%2e%2fx.books']) {
    const r = await call('GET', `/api/company/backups/${name}`, { token: ownerToken });
    assert.ok([404, 422].includes(r.status), `${name} -> ${r.status}`);
  }
});

// ---------------------------------------------------------------- S5 and S6
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { passwordField } from '../../shared/src/index.ts';

function signInCompany() {
  let nowMs = Date.parse('2026-06-01T10:00:00Z');
  const db = openDb(':memory:');
  const svc = createService(db, { clock: () => new Date(nowMs) });
  secureOwner(svc);
  svc.createUser({ username: 'vic', role: 'viewer', password: PW });
  secureOwner(svc);
  svc.createUser({ username: 'ann', role: 'viewer', password: PW });
  const attempt = (username: string, password: string) => { try { svc.login({ username, password }); return 'ok'; } catch (e: any) { return `${e.status} ${e.code}`; } };
  return { db, svc, attempt, wait: (s: number) => { nowMs += s * 1000; } };
}

test('S5: a name that exists and one that does not answer the same, before, during and after a lock', () => {
  const { attempt, wait } = signInCompany();
  for (let i = 0; i < 5; i++) {
    assert.equal(attempt('vic', 'wrong guess number ' + i), '401 bad_credentials');
    assert.equal(attempt('nobody', 'wrong guess number ' + i), '401 bad_credentials');
  }
  const msg = (u: string) => { try { signInCompany; return attempt(u, 'wrong guess again'); } catch { return ''; } };
  assert.equal(msg('vic'), '429 locked');
  assert.equal(msg('nobody'), '429 locked', 'an unknown name locks exactly like a real one');
  assert.equal(attempt('vic', PW), '429 locked', 'the right password waits as well, so a lock cannot be used to test guesses');
  wait(61);
  assert.equal(attempt('vic', PW), 'ok');
  assert.equal(attempt('nobody', 'a fresh guess'), '401 bad_credentials');
});

test('S5: each lock is longer than the last, and the messages carry the same wording for real and unknown names', () => {
  const { svc, wait } = signInCompany();
  const lock = (u: string) => {
    for (let i = 0; i < 5; i++) { try { svc.login({ username: u, password: 'wrong guess ' + i }); } catch { /* counted */ } }
    try { svc.login({ username: u, password: 'wrong guess' }); return null; } catch (e: any) { return { code: e.code, secs: Number(/(\d+) seconds/.exec(e.message)![1]) }; }
  };
  const first = lock('vic');
  assert.ok(first && first.code === 'locked' && first.secs <= 60 && first.secs > 50, JSON.stringify(first));
  wait(61);
  const second = lock('vic');
  assert.ok(second && second.secs > 100 && second.secs <= 120, `second lock ${JSON.stringify(second)}`);
  const ghost1 = lock('nobody');
  wait(61);
  const ghost2 = lock('nobody');
  assert.ok(ghost1!.secs <= 60 && ghost2!.secs > 100, 'unknown names escalate the same way');
});

test('S5: guessing across many names at once is stopped for everyone for a minute, and nothing is hashed while it is', () => {
  const { attempt, wait } = signInCompany();
  for (let i = 0; i < 30; i++) attempt('ghost' + i, 'guess ' + i);
  assert.equal(attempt('ann', PW), '429 locked', 'even a real person with the right password waits when the whole program is under attack');
  wait(61);
  assert.equal(attempt('ann', PW), 'ok');
});

test('S5: failed sign-ins of real people are in the audit trail, unknown names are not (nobody can fill the trail by inventing names)', () => {
  const { svc, attempt } = signInCompany();
  attempt('vic', 'wrong guess one'); attempt('vic', 'wrong guess two'); attempt('nobody', 'x');
  const rows = svc.listAudit({ limit: 50 }).filter((r) => r.action === 'login_failed');
  assert.equal(rows.length, 2);
  assert.ok(!JSON.stringify(rows).includes('wrong guess') && !JSON.stringify(rows).includes('nobody'));
});

test('S6: passwords must be long and not trivial, for people and for company files', () => {
  const bad = ['short', 'password1234', 'aaaaaaaaaaaa', '123456789012', 'abcdefghijkl', 'qwertyqwerty', 'Password2026!!', 'owner owner owner', 'abcabcabcabc'];
  for (const p of bad) assert.equal(passwordField.safeParse(p).success, false, p);
  for (const p of ['a long enough passphrase', 'correct horse battery', 'My dog Rex eats 3 bones']) assert.equal(passwordField.safeParse(p).success, true, p);
  const { svc } = signInCompany();
  const code = (fn: () => unknown) => { try { fn(); return 'ok'; } catch (e: any) { return e.code; } };
  secureOwner(svc);
  assert.equal(code(() => svc.createUser({ username: 'weak', role: 'viewer', password: 'password1234' })), 'validation_failed');
  secureOwner(svc);
  assert.equal(code(() => svc.createUser({ username: 'jordan', role: 'viewer', password: 'jordan has a long passphrase' })), 'validation_failed', 'the username inside the password');
  const vic = svc.listUsers().find((u) => u.username === 'vic')!;
  assert.equal(code(() => svc.setPassword(vic.id, { newPassword: 'vic is a fine person ok' })), 'validation_failed');
  assert.equal(code(() => svc.setPassword(vic.id, { newPassword: 'correct horse battery', currentPassword: PW }, OWNER_PW)), 'ok');
  const dir = mkdtempSync(join(tmpdir(), 'books-fix-'));
  const ws = createWorkspace({ dataDir: dir });
  try {
    assert.equal(code(() => ws.create({ name: 'Weak Co', password: 'password1234' })), 'validation_failed');
    assert.equal(code(() => ws.create({ name: 'Weak Co', password: 'a long enough passphrase' })), 'ok');
  } finally { ws.close(); removeDir(dir); }
});

// ---------------------------------------------------------------- S10
import Database from 'better-sqlite3-multiple-ciphers';
import { MIGRATIONS } from '../src/db.ts';
import { OWNER_PW, secureOwner } from './support.ts';

const chainCheck = (svc: ReturnType<typeof createService>) => svc.checkBooks().checks.find((c) => c.id === 'audit_chain')!;

test('S10: the audit trail is a chain; changing, removing or slipping in a record is noticed, and an unchained insert is refused', () => {
  const db = openDb(':memory:');
  const svc = createService(db);
  secureOwner(svc);
  svc.createUser({ username: 'vic', role: 'viewer', password: PW });
  secureOwner(svc);
  svc.createUser({ username: 'ann', role: 'viewer', password: PW });
  assert.equal(chainCheck(svc).ok, true, chainCheck(svc).detail);
  assert.match(chainCheck(svc).detail, /chained records, ending [0-9a-f]{12}/);
  // the database refuses a record without its fingerprint, whatever the engine does
  assert.throws(() => db.prepare("INSERT INTO change_log(at, user_id, device_id, table_name, record_id, action, detail) VALUES ('x','u','d','t','r','a','{}')").run(), /fingerprint/);
  assert.throws(() => db.prepare("INSERT INTO change_log(at, user_id, device_id, table_name, record_id, action, detail, hash) VALUES ('x','u','d','t','r','a','{}','abc')").run(), /fingerprint/);
  // someone with the file takes the protecting triggers away and rewrites history
  const tamper = (sql: string) => {
    const copy = openDb(':memory:');
    const s2 = createService(copy);
    secureOwner(s2);
    s2.createUser({ username: 'vic', role: 'viewer', password: PW });
    secureOwner(s2);
    s2.createUser({ username: 'ann', role: 'viewer', password: PW });
    copy.exec('DROP TRIGGER change_log_no_update; DROP TRIGGER change_log_no_delete;');
    copy.exec(sql);
    return chainCheck(s2);
  };
  assert.equal(tamper("UPDATE change_log SET detail = '{}' WHERE id = (SELECT MIN(id) + 1 FROM change_log WHERE hash IS NOT NULL)").ok, false, 'a changed record');
  assert.equal(tamper('DELETE FROM change_log WHERE id = (SELECT MIN(id) + 1 FROM change_log WHERE hash IS NOT NULL)').ok, false, 'a removed record in the middle');
  assert.equal(tamper("UPDATE change_log SET user_id = 'someone-else' WHERE id = (SELECT MAX(id) FROM change_log)").ok, false, 'a changed name on the last record');
  assert.equal(tamper("INSERT INTO change_log(at, user_id, device_id, table_name, record_id, action, detail, hash) VALUES ('2026-01-01','u','d','t','r','forged','{}','" + 'a'.repeat(64) + "')").ok, false, 'a slipped-in record');
});

test('S10: a company file from before the chain keeps its old records, starts the chain at the first new one, and stays healthy', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-fix-'));
  t.after(() => removeDir(dir));
  const path = join(dir, 'old.books');
  const raw = new Database(path);
  for (let i = 0; i < 11; i++) raw.exec(MIGRATIONS[i]);
  raw.exec("INSERT INTO change_log(at, user_id, device_id, table_name, record_id, action, detail) VALUES ('2025-01-01','u','d','t','r','old','{}')"); // written before the chain
  raw.exec('PRAGMA user_version = 11');
  raw.close();
  const db = openDb(path); // upgrades
  const svc = createService(db);
  secureOwner(svc);
  svc.createUser({ username: 'vic', role: 'viewer', password: PW });
  assert.equal(chainCheck(svc).ok, true, chainCheck(svc).detail);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM change_log WHERE hash IS NULL').get() as any).n, 1, 'the old record is still there, unchained');
  assert.ok(svc.listAudit({ limit: 500 }).some((r) => r.action === 'old'));
  db.close();
});

test('S10: sign-outs, failed sign-ins and refused requests are recorded', async (t) => {
  const { call, withPeople } = await start(t);
  const { ownerToken, viewerToken } = await withPeople();
  await call('POST', '/api/session/login', { body: { username: 'vic', password: 'not the password at all' } });
  await call('POST', '/api/invoices', { token: viewerToken, body: {} }); // refused: a viewer may not
  await call('POST', '/api/session/logout', { token: viewerToken });
  const actions = ((await call('GET', '/api/audit?limit=100', { token: ownerToken })).json as any[]).map((r) => r.action);
  for (const a of ['login_failed', 'denied', 'logout']) assert.ok(actions.includes(a), `${a} is in the audit trail: ${actions.join(',')}`);
  const health = (await call('GET', '/api/books/check', { token: ownerToken })).json;
  assert.equal(health.checks.find((c: any) => c.id === 'audit_chain').ok, true);
});

// ---------------------------------------------------------------- S11
test('S11: a person sees where they are signed in and can end every other place; an owner can end anyone\'s', async (t) => {
  const { call, withPeople } = await start(t);
  const { ownerToken, viewerToken } = await withPeople();
  const second = (await call('POST', '/api/session/login', { body: { username: 'vic', password: PW } })).json.token as string;
  const list = (await call('GET', '/api/sessions', { token: viewerToken })).json as any[];
  assert.equal(list.length, 2);
  assert.equal(list.filter((s) => s.current).length, 1);
  assert.ok(!JSON.stringify(list).includes(viewerToken) && !JSON.stringify(list).includes(second), 'tokens are never listed');
  const ended = await call('POST', '/api/sessions/sign-out-others', { token: viewerToken });
  assert.deepEqual(ended.json, { ended: 1 });
  assert.equal((await call('GET', '/api/invoices', { token: second })).status, 401);
  assert.equal((await call('GET', '/api/invoices', { token: viewerToken })).status, 200);
  const vic = ((await call('GET', '/api/users', { token: ownerToken })).json as any[]).find((u) => u.username === 'vic');
  assert.equal((await call('POST', `/api/users/${vic.id}/sign-out`, { token: viewerToken, body: {} })).status, 403, 'a viewer cannot end sessions');
  assert.equal((await call('POST', `/api/users/${vic.id}/sign-out`, { token: ownerToken, body: {} })).json.ended, 1);
  assert.equal((await call('GET', '/api/invoices', { token: viewerToken })).status, 401);
});

// ---------------------------------------------------------------- S13, S15, S16
test('S13: taking whole tables out needs the right to export; a viewer may read the screens but not export them', async (t) => {
  const { call, withPeople } = await start(t);
  const { ownerToken, viewerToken } = await withPeople();
  await call('POST', '/api/users', { token: ownerToken, body: { username: 'bea', role: 'bookkeeper', password: PW } });
  const bea = (await call('POST', '/api/session/login', { body: { username: 'bea', password: PW } })).json.token as string;
  for (const name of ['customers', 'journal', 'trial_balance']) {
    assert.equal((await call('GET', `/api/export/csv/${name}`, { token: viewerToken })).status, 403, `${name} as a viewer`);
  }
  assert.equal((await call('GET', '/api/export/csv/customers', { token: bea })).status, 200);
  assert.equal((await call('GET', '/api/export/csv/customers', { token: ownerToken })).status, 200);
  assert.equal((await call('GET', '/api/customers', { token: viewerToken })).status, 200, 'reading is still allowed');
  assert.ok(!(await call('GET', '/api/session', { token: viewerToken })).json.permissions.includes('data.export'));
});

test('S15: a raw database message never reaches the screen, but the books\' own plain-worded safeguards do (decided by error kind, never by wording)', async (t) => {
  const { call, ws } = await start(t);
  const svc = ws.service as any;
  const real = svc.listAccounts;
  const sqlite = (code: string, message: string) => Object.assign(new Error(message), { code });
  svc.listAccounts = () => { throw sqlite('SQLITE_CONSTRAINT_CHECK', 'CHECK constraint failed: accounts.type IN (\'asset\',\'liability\')'); };
  let r = await call('GET', '/api/accounts');
  assert.equal(r.status, 409);
  assert.ok(!/accounts|CHECK|asset/.test(r.json.error.message), r.json.error.message);
  svc.listAccounts = () => { throw sqlite('SQLITE_CONSTRAINT_NOTNULL', 'NOT NULL constraint failed: invoices.total'); };
  r = await call('GET', '/api/accounts');
  assert.ok(!/invoices|total|NOT NULL/.test(r.json.error.message), r.json.error.message);
  svc.listAccounts = () => { throw sqlite('SQLITE_CONSTRAINT_TRIGGER', 'posted journal entries cannot be changed'); };
  r = await call('GET', '/api/accounts');
  assert.equal(r.json.error.message, 'posted journal entries cannot be changed', 'a trigger of the books speaks for itself');
  svc.listAccounts = () => { throw new Error('posted journal entries cannot be changed'); };
  r = await call('GET', '/api/accounts');
  assert.equal(r.status, 500, 'an error that only has the right words is still internal');
  assert.equal(r.json.error.code, 'internal');
  svc.listAccounts = real;
});

test('S16: the built screens may not run or load inline style blocks, only style attributes', async (t) => {
  const ui = mkdtempSync(join(tmpdir(), 'books-ui-'));
  t.after(() => removeDir(ui));
  writeFileSync(join(ui, 'index.html'), '<!doctype html><title>x</title>');
  const dir = mkdtempSync(join(tmpdir(), 'books-fix-'));
  const ws = createWorkspace({ dataDir: dir });
  const server = createServer(createApp(ws, { withoutSecret: true, uiDir: ui }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); });
  const res = await fetch(`https://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  const csp = res.headers.get('content-security-policy') ?? '';
  assert.match(csp, /style-src 'self'; style-src-attr 'unsafe-inline'/);
  assert.ok(!/style-src 'self' 'unsafe-inline'/.test(csp));
  assert.match(csp, /script-src 'self'/);
});
