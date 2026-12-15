// The network side end to end, over real TLS: a computer joins with a code, signs in as a user, and is cut off the moment it is removed.
// Also the rules of hub mode: no automatic sign-in anywhere, every user has a password, and what stays at the server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace } from '../src/workspace.ts';
import { createApp } from '../src/server.ts';
import { createHub, HUB_PROTOCOL, makeJoinRequest } from '../src/hub.ts';
import { createServer, fetch } from './secure.ts';
import { removeDir } from './remove-dir.ts';

const PW = 'a long enough passphrase 1';
const FP = 'ab12cd34'; // the fingerprint the hub in these tests says it has; join proofs are tied to it
const req = (code: string, name: string) => makeJoinRequest(code, FP, name);
const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };

async function world(opts: { hubOn?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'books-hubnet-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Hub Co' });
  const svc = ws.service!;
  svc.as('user-owner', () => { svc.setPassword('user-owner', { newPassword: PW }); svc.setAutoSignIn(null); svc.createUser({ username: 'bea', role: 'bookkeeper', password: PW }); svc.createUser({ username: 'vic', role: 'viewer', password: PW }); });
  const hub = createHub({ dir: join(dir, 'private') });
  if (opts.hubOn !== false) { ws.setHubMode(true); hub.setRunning(true, 'ab12cd34'); }
  const loop = createServer(createApp(ws, { withoutSecret: true, hub }));
  const net = createServer(createApp(ws, { hub, channel: 'network', allowedHosts: () => ['127.0.0.1'] }));
  const listen = (s: ReturnType<typeof createServer>) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));
  const lp = await listen(loop), np = await listen(net);
  const L = (method: string, path: string, body?: unknown, token?: string) => fetch(`https://127.0.0.1:${lp}${path}`, { method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const N = (method: string, path: string, o: { body?: unknown; token?: string; device?: string; proto?: string | null } = {}) => fetch(`https://127.0.0.1:${np}${path}`, {
    method, headers: { ...(o.body === undefined ? {} : { 'content-type': 'application/json' }), ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...(o.device ? { 'x-books-device': o.device } : {}), ...(o.proto === null ? {} : { 'x-books-protocol': o.proto ?? String(HUB_PROTOCOL) }) },
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  });
  const ownerToken = async () => (await (await L('POST', '/api/session/login', { username: 'owner', password: PW })).json() as any).token as string;
  const joinDevice = async (name = 'Bea laptop') => {
    const owner = await ownerToken();
    const c = await (await L('POST', '/api/devices/join-code', undefined, owner)).json() as any;
    const r = await N('POST', '/api/hub/join', { body: req(c.code, name) });
    return { status: r.status, body: await r.json() as any, owner, c };
  };
  return { dir, ws, svc, hub, L, N, ownerToken, joinDevice, done: () => { loop.close(); net.close(); ws.close(); removeDir(dir); } };
}

test('the whole story: join with a code, sign in as a user, work, then be removed and cut off at once', async () => {
  const w = await world();
  const j = await w.joinDevice();
  assert.equal(j.status, 200);
  assert.ok(j.body.credential.length >= 40);
  assert.equal(j.c.fingerprint, 'ab12cd34', 'the code is shown with the certificate fingerprint it belongs with');
  const device = j.body.credential as string;
  // the device alone proves nothing about the person
  assert.equal((await w.N('GET', '/api/hub/ping', { device })).status, 200);
  const anon = await w.N('GET', '/api/session', { device });
  assert.equal(anon.status, 200);
  const session = await anon.json() as any;
  assert.equal(session.user, null, 'nobody is signed in automatically from the network');
  assert.equal((await w.N('GET', '/api/accounts', { device })).status, 401);
  // the person signs in as themselves
  const login = await w.N('POST', '/api/session/login', { device, body: { username: 'bea', password: PW } });
  assert.equal(login.status, 200);
  const token = (await login.json() as any).token;
  const accounts = await w.N('GET', '/api/accounts', { device, token });
  assert.equal(accounts.status, 200);
  assert.ok(((await accounts.json()) as unknown[]).length > 0);
  // their role is the same from any computer
  assert.equal((await w.N('PUT', '/api/settings', { device, token, body: { name: 'Renamed' } })).status, 403);
  // removed at the server: the very next request is refused, token or not
  const list = await (await w.L('GET', '/api/devices', undefined, j.owner)).json() as any;
  assert.equal(list.devices.length, 1);
  assert.equal(list.devices[0].name, 'Bea laptop');
  assert.equal(list.running, true);
  assert.equal((await w.L('DELETE', `/api/devices/${list.devices[0].id}`, undefined, j.owner)).status, 200);
  const after = await w.N('GET', '/api/accounts', { device, token });
  assert.equal(after.status, 401);
  assert.equal(((await after.json()) as any).error.code, 'device_required');
  // and the audit trail says what happened
  const audit = w.svc.as('user-owner', () => w.svc.listAudit({ limit: 100 })) as { action: string }[];
  const actions = audit.map((a) => a.action);
  for (const a of ['join_code_made', 'device_joined', 'device_removed']) assert.ok(actions.includes(a), `audit has ${a}`);
  w.done();
});

test('without a credential nothing is answered but the join; the wrong protocol is told to update', async () => {
  const w = await world();
  for (const [m, p] of [['GET', '/api/session'], ['POST', '/api/session/login'], ['GET', '/api/accounts'], ['GET', '/api/company'], ['GET', '/api/hub/ping'], ['GET', '/api/devices']]) {
    const r = await w.N(m, p, { body: m === 'POST' ? { username: 'bea', password: PW } : undefined });
    assert.equal(r.status, 401, `${m} ${p}`);
    assert.equal(((await r.json()) as any).error.code, 'device_required');
  }
  for (const device of ['', 'x', 'a'.repeat(43), '../../etc/passwd']) assert.equal((await w.N('GET', '/api/session', { device })).status, 401);
  assert.equal((await w.N('GET', '/api/session', { proto: null })).status, 426);
  assert.equal((await w.N('GET', '/api/session', { proto: '999' })).status, 426);
  assert.equal((await w.N('POST', '/api/hub/join', { proto: '0', body: req('AAAAA-AAAAA', 'x') })).status, 426);
  assert.equal((await w.N('GET', '/index.html')).status, 404, 'no screens are served on the network side');
  w.done();
});

test('what stays at the server: files, devices, the automatic user and the developer log are refused from a connected computer', async () => {
  const w = await world();
  const { body } = await w.joinDevice();
  const device = body.credential as string;
  const token = (await (await w.N('POST', '/api/session/login', { device, body: { username: 'owner', password: PW } })).json() as any).token;
  const refused: [string, string, unknown?][] = [
    ['GET', '/api/company/files'], ['GET', '/api/company/default-folder'], ['POST', '/api/company/new', { name: 'x' }], ['POST', '/api/company/open', { file: 'a.books' }],
    ['GET', '/api/company/backups'], ['POST', '/api/company/backups'], ['POST', '/api/company/restore', {}], ['POST', '/api/company/delete', {}], ['POST', '/api/company/password', {}],
    ['GET', '/api/devices'], ['POST', '/api/devices/join-code'], ['DELETE', '/api/devices/x'], ['POST', '/api/hub/other'],
    ['PUT', '/api/session/auto-sign-in', { userId: 'user-owner' }], ['GET', '/api/dev/log'],
  ];
  for (const [m, p, b] of refused) {
    const r = await w.N(m, p, { device, token, body: b });
    assert.equal(r.status, 403, `${m} ${p} even for the owner`);
    assert.equal(((await r.json()) as any).error.code, 'server_only');
  }
  const info = await w.N('GET', '/api/company', { device, token });
  assert.equal(info.status, 200, 'which company is open may be read');
  const shown = await info.json() as Record<string, unknown>;
  assert.deepEqual(Object.keys(shown).sort(), ['encrypted', 'name', 'open'], 'but never where it is kept on the server\'s disk');
  w.done();
});

test('the owner of the server alone makes codes and removes computers, and only at the server', async () => {
  const w = await world();
  const bea = (await (await w.L('POST', '/api/session/login', { username: 'bea', password: PW })).json() as any).token;
  for (const [m, p] of [['GET', '/api/devices'], ['POST', '/api/devices/join-code'], ['DELETE', '/api/devices/join-code'], ['DELETE', '/api/devices/abc']])
    assert.equal((await w.L(m, p, undefined, bea)).status, 403, `${m} ${p} for a bookkeeper`);
  assert.equal((await w.L('GET', '/api/devices')).status, 401, 'nor without signing in');
  const owner = await w.ownerToken();
  assert.equal((await w.L('DELETE', '/api/devices/missing', undefined, owner)).status, 404);
  w.hub.setRunning(false);
  assert.equal((await w.L('POST', '/api/devices/join-code', undefined, owner)).status, 409, 'no code while the server is off');
  w.done();
});

test('joining: a code works once, a wrong one is refused the same way as an expired one, and guessing locks it', async () => {
  const w = await world();
  const owner = await w.ownerToken();
  const c = await (await w.L('POST', '/api/devices/join-code', undefined, owner)).json() as any;
  const ok = await w.N('POST', '/api/hub/join', { body: req(c.code, 'One') });
  assert.equal(ok.status, 200);
  const again = await w.N('POST', '/api/hub/join', { body: req(c.code, 'Two') });
  assert.equal(again.status, 403);
  assert.equal(((await again.json()) as any).error.code, 'bad_join_code');
  assert.equal((await w.N('POST', '/api/hub/join', { body: { proof: req(c.code, 'x').proof } })).status, 422);
  assert.equal((await w.N('POST', '/api/hub/join')).status, 422);
  await w.L('POST', '/api/devices/join-code', undefined, owner); // a code is waiting: now wrong tries are guesses
  let last = 0;
  for (let i = 0; i < 6; i++) last = (await w.N('POST', '/api/hub/join', { body: req('BBBBB-BBBBB', 'x') })).status;
  assert.equal(last, 429, 'guessing is locked out');
  const audit = (w.svc.as('user-owner', () => w.svc.listAudit({ limit: 100 })) as { action: string }[]).map((a) => a.action);
  assert.ok(audit.includes('device_join_failed'));
  assert.equal(audit.filter((a) => a === 'device_join_failed').length <= 6, true, 'the locked answers do not fill the trail');
  assert.equal(audit.filter((a) => a === 'device_join_refused').length, 1, 'refused because of the limit or a badly formed request: recorded, but once a minute');
  w.done();
});

test('a stranger with no credential is recorded, but only once a minute', async () => {
  const w = await world();
  for (let i = 0; i < 20; i++) await w.N('GET', '/api/session', { device: 'z'.repeat(43) });
  const refusals = (w.svc.as('user-owner', () => w.svc.listAudit({ limit: 100 })) as { action: string }[]).filter((a) => a.action === 'device_refused');
  assert.equal(refusals.length, 1);
  w.done();
});

test('hub mode: automatic sign-in is off everywhere, even at the server’s own window, and cannot be turned on', async () => {
  const w = await world({ hubOn: false });
  // before hub mode, the owner (one user) could be signed in automatically; with several users it already cannot
  w.ws.setHubMode(true);
  assert.equal(w.svc.autoSignInUser(), null);
  assert.equal(code(() => w.svc.as('user-owner', () => w.svc.setAutoSignIn('user-owner'))), 'hub_mode');
  const r = await w.L('GET', '/api/session');
  assert.equal(((await r.json()) as any).user, null, 'the server’s own window must sign in too');
  w.done();
});

test('hub mode refuses to start while a user has no password, and turns automatic sign-in off when it starts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'books-hubmode-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Solo Co' });
  const svc = ws.service!;
  assert.equal(svc.autoSignInUser()?.username, 'owner', 'a new company signs its one user in automatically');
  assert.equal(code(() => ws.setHubMode(true)), 'hub_needs_passwords');
  assert.equal(ws.hubMode, false, 'nothing changed');
  assert.ok(svc.autoSignInUser(), 'automatic sign-in is still as it was');
  svc.as('user-owner', () => svc.setPassword('user-owner', { newPassword: PW }));
  ws.setHubMode(true);
  assert.equal(svc.as('user-owner', () => svc.listUsers())[0].autoSignIn, false);
  assert.equal(svc.sessionFor(null).autoSignInEnabled, false);
  ws.close();
  removeDir(dir);
});

test('in hub mode a company that is not fit cannot be opened, and the one already open stays', () => {
  const dir = mkdtempSync(join(tmpdir(), 'books-hubopen-'));
  const ws = createWorkspace({ dataDir: dir });
  const solo = ws.create({ name: 'Solo Co' }).file as string; // owner has no password
  const fit = ws.create({ name: 'Fit Co' }).file as string;
  ws.service!.as('user-owner', () => ws.service!.setPassword('user-owner', { newPassword: PW }));
  assert.equal(code(() => ws.setHubMode(true)), 'hub_needs_passwords', 'a company left open in the background that is not fit also stops the network listener');
  assert.equal(ws.hubMode, false, 'and nothing changed');
  ws.closeBackground({ file: solo });
  ws.setHubMode(true);
  assert.equal(code(() => ws.open({ file: solo })), 'hub_needs_passwords');
  assert.equal(ws.info().open && ws.info().file, fit, 'the open company is undisturbed');
  ws.close();
  assert.equal(code(() => ws.open({ file: solo })), 'hub_needs_passwords');
  assert.equal(ws.info().open, false);
  ws.open({ file: fit });
  ws.close();
  removeDir(dir);
});

test('the loopback window is not a network client: it needs no device, and its own secret is not accepted as one', async () => {
  const w = await world();
  const owner = await w.ownerToken();
  assert.equal((await w.L('GET', '/api/accounts', undefined, owner)).status, 200);
  assert.equal((await w.N('GET', '/api/accounts', { token: owner })).status, 401, 'a signed-in token alone is not enough on the network');
  w.done();
});
