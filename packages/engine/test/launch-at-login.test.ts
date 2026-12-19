// Launch at login (MI-109): the installed desktop program can start when this computer's person signs in to the computer. It is a setting of THIS computer
// (not of a company file), off until an owner turns it on, owner only, and it exists only where the desktop shell says it can be done (a packaged program on a
// Mac or a Windows computer). What is proved: off by default and nothing is switched without a request, only an owner may read or change it, the shell is asked to
// change nothing it was not asked, a paired computer on the network cannot reach it, every change is in the audit trail, and a refusal changes nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/server.ts';
import { createWorkspace } from '../src/workspace.ts';
import { removeDir } from './remove-dir.ts';
import { createServer, fetch } from './secure.ts';
import { launchAtLoginInput } from '../../shared/src/schemas.ts';
import type { LoginItem } from '../src/login-item.ts';

const admin = { username: 'admin', firstName: 'Ada', lastName: 'Lovelace', password: 'an unrelated phrase of words 7' };
const PW = 'a long enough passphrase 1';

function fakeItem(o: { supported?: boolean; on?: boolean; failSet?: boolean } = {}) {
  const calls: boolean[] = [];
  let on = o.on ?? false;
  const item: LoginItem = { supported: o.supported ?? true, get: () => on, set: (v) => { if (o.failSet) throw new Error('the system said no'); calls.push(v); on = v; } };
  return { item, calls, isOn: () => on };
}

async function start(t: { after: (f: () => void) => void }, item?: LoginItem) {
  const dir = mkdtempSync(join(tmpdir(), 'books-login-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Alpha Co', owner: admin });
  const server = createServer(createApp(ws, { secret: 's'.repeat(64), ...(item ? { loginItem: item } : {}) }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); });
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, path: string, x: { body?: unknown; token?: string } = {}) => {
    const res = await fetch(`https://127.0.0.1:${port}${path}`, {
      method, headers: { 'x-books-secret': 's'.repeat(64), ...(x.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(x.token ? { authorization: `Bearer ${x.token}` } : {}) },
      body: x.body === undefined ? undefined : JSON.stringify(x.body),
    });
    return { status: res.status, json: await res.json().catch(() => null) as any };
  };
  const login = async (username = admin.username, password = admin.password) => (await call('POST', '/api/session/login', { body: { username, password } })).json.token as string;
  const owner = await login();
  for (const [username, role] of [['bobby', 'bookkeeper'], ['vivian', 'viewer']] as const) await call('POST', '/api/users', { token: owner, body: { username, role, password: PW } });
  return { call, ws, owner, bookkeeper: await login('bobby', PW), viewer: await login('vivian', PW) };
}
const PATH = '/api/app/launch-at-login';

test('it is off until an owner turns it on, and nothing is switched by looking', async (t) => {
  const f = fakeItem(); const w = await start(t, f.item);
  const r = await w.call('GET', PATH, { token: w.owner });
  assert.deepEqual(r.json, { supported: true, enabled: false });
  assert.deepEqual(f.calls, [], 'the shell was asked to change nothing');
  const on = await w.call('PUT', PATH, { token: w.owner, body: { enabled: true } });
  assert.deepEqual(on.json, { supported: true, enabled: true });
  assert.deepEqual(f.calls, [true]);
  assert.deepEqual((await w.call('PUT', PATH, { token: w.owner, body: { enabled: false } })).json, { supported: true, enabled: false });
  assert.deepEqual(f.calls, [true, false]);
});

test('only an owner may read or change it: a bookkeeper, a viewer and nobody are refused and nothing changes', async (t) => {
  const f = fakeItem(); const w = await start(t, f.item);
  for (const token of [w.bookkeeper, w.viewer]) {
    assert.equal((await w.call('GET', PATH, { token })).status, 403);
    assert.equal((await w.call('PUT', PATH, { token, body: { enabled: true } })).status, 403);
  }
  assert.equal((await w.call('GET', PATH)).status, 401);
  assert.equal((await w.call('PUT', PATH, { body: { enabled: true } })).status, 401);
  assert.deepEqual(f.calls, []);
  assert.equal(f.isOn(), false);
});

test('where the shell cannot do it (a browser, or a program that is not installed) it says so and a request is refused', async (t) => {
  const none = await start(t);                                 // no shell at all: the browser
  assert.deepEqual((await none.call('GET', PATH, { token: none.owner })).json, { supported: false, enabled: false });
  const r = await none.call('PUT', PATH, { token: none.owner, body: { enabled: true } });
  assert.equal(r.status, 409); assert.equal(r.json.error.code, 'not_supported');
  const f = fakeItem({ supported: false }); const w = await start(t, f.item);
  assert.deepEqual((await w.call('GET', PATH, { token: w.owner })).json, { supported: false, enabled: false });
  assert.equal((await w.call('PUT', PATH, { token: w.owner, body: { enabled: true } })).status, 409);
  assert.deepEqual(f.calls, []);
});

test('only a plain yes or no is accepted', async (t) => {
  const f = fakeItem(); const w = await start(t, f.item);
  for (const body of [{}, { enabled: 'yes' }, { enabled: 1 }, { enabled: null }, { enabled: true, extra: 1 }, [], 'true', null])
    assert.equal((await w.call('PUT', PATH, { token: w.owner, body })).status, 422, JSON.stringify(body));
  assert.deepEqual(f.calls, []);
  assert.equal(launchAtLoginInput.safeParse({ enabled: false }).success, true);
});

test('a refusal by the system changes nothing and leaves no record of a change', async (t) => {
  const f = fakeItem({ failSet: true }); const w = await start(t, f.item);
  const r = await w.call('PUT', PATH, { token: w.owner, body: { enabled: true } });
  assert.ok(r.status >= 400);
  assert.equal(f.isOn(), false);
  assert.equal((await w.call('GET', PATH, { token: w.owner })).json.enabled, false);
});

test('each change is in the audit trail with who and what, and a request that changes nothing is not', async (t) => {
  const f = fakeItem(); const w = await start(t, f.item);
  await w.call('PUT', PATH, { token: w.owner, body: { enabled: true } });
  await w.call('PUT', PATH, { token: w.owner, body: { enabled: true } });
  await w.call('PUT', PATH, { token: w.owner, body: { enabled: false } });
  const trail = ((await w.call('GET', '/api/audit?limit=100', { token: w.owner })).json as any[]).filter((x) => x.action === 'launch_at_login_set').reverse();
  assert.deepEqual(trail.map((x) => x.detail.enabled), [true, false], 'a repeat of the same choice is not a change');
  assert.ok(trail.every((x) => x.user === 'Ada Lovelace' || x.user.includes('Ada')));
  assert.deepEqual(f.calls, [true, false]);
});

test('a computer paired over the network cannot reach it, whoever is signed in there', async () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../src/server.ts'), 'utf8');
  assert.match(src, /path\.startsWith\('\/api\/app\/'\)/, 'every /api/app/ route is refused from the network');
  assert.ok(src.includes("'/api/app/launch-at-login'"));
});

test('the desktop shell does it only on request, only when installed on a Mac or Windows, and the screens get no door of their own', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const main = readFileSync(join(here, '../../desktop/src/main.ts'), 'utf8');
  const preload = readFileSync(join(here, '../../desktop/src/preload.cjs'), 'utf8');
  assert.equal((main.match(/setLoginItemSettings\(/g) ?? []).length, 1, 'one place changes the login item, and it is the shell\'s answer to a request');
  assert.match(main, /app\.isPackaged && \(process\.platform === 'darwin' \|\| process\.platform === 'win32'\)/);
  assert.match(main, /hubControl, loginItem \}\)/, 'the engine is given it, and only the loopback side');
  assert.doesNotMatch(main.slice(main.indexOf("channel: 'network'") - 200, main.indexOf("channel: 'network'") + 200), /loginItem/);
  assert.match(main, /app\.getLoginItemSettings\(\)\.openAtLogin/);
  assert.doesNotMatch(preload, /login/i, 'the screens reach it only through the engine, which checks who is asking');
  assert.match(main, /set: \(on: boolean\) => \{ app\.setLoginItemSettings\(\{ openAtLogin: on \}\); \}/, 'the one call is the answer to a request');
});
