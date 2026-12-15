// Wrong passwords over the network must not be able to lock the owner out at the server's own window (found in the stage 7 review).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace } from '../src/workspace.ts';
import { createApp } from '../src/server.ts';
import { createHub, makeJoinRequest } from '../src/hub.ts';
import { createServer, fetch } from './secure.ts';
import { removeDir } from './remove-dir.ts';

const PW = 'a long enough passphrase 1';
const FP = 'ab'.repeat(32);

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'books-lockouts-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Lock Co' });
  const svc = ws.service!;
  svc.as('user-owner', () => { svc.setPassword('user-owner', { newPassword: PW }); svc.setAutoSignIn(null); svc.createUser({ username: 'bea', role: 'bookkeeper', password: PW }); });
  const hub = createHub({ dir: join(dir, 'private') });
  ws.setHubMode(true); hub.setRunning(true, FP);
  const loop = createServer(createApp(ws, { withoutSecret: true, hub }));
  const net = createServer(createApp(ws, { hub, channel: 'network', allowedHosts: () => ['127.0.0.1'] }));
  const listen = (s: ReturnType<typeof createServer>) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));
  const lp = await listen(loop), np = await listen(net);
  const device = (name: string) => { const c = hub.issueJoinCode().code; const r = hub.join(makeJoinRequest(c, FP, name)); assert.ok(r.ok); return (r as { credential: string }).credential; };
  const login = (port: number, username: string, password: string, dev?: string) => fetch(`https://127.0.0.1:${port}/api/session/login`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-books-protocol': '1', ...(dev ? { 'x-books-device': dev } : {}) }, body: JSON.stringify({ username, password }),
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) as any }));
  return { ws, svc, hub, lp, np, device, login, done: () => { loop.close(); net.close(); ws.close(); removeDir(dir); } };
}

test('a joined computer that guesses wrong cannot stop the owner at the server, or other computers', async () => {
  const w = await world();
  const a = w.device('A'), b = w.device('B');
  // 30 wrong tries with made-up names: that computer is stopped, nobody else
  for (let i = 0; i < 30; i++) assert.equal((await w.login(w.np, `nobody${i}`, 'wrong password here', a)).status, 401);
  assert.equal((await w.login(w.np, 'bea', PW, a)).status, 429, 'the computer that guessed has to wait');
  assert.equal((await w.login(w.lp, 'owner', PW)).status, 200, 'the owner at the server is not affected');
  assert.equal((await w.login(w.np, 'bea', PW, b)).status, 200, 'another computer is not affected');
  w.done();
});

test('wrong passwords for the owner from the network never lock the owner at the server', async () => {
  const w = await world();
  const a = w.device('A'), b = w.device('B');
  for (let i = 0; i < 5; i++) assert.equal((await w.login(w.np, 'owner', 'wrong password here', a)).status, 401);
  assert.equal((await w.login(w.np, 'owner', PW, a)).status, 429, 'that computer waits before trying that name again');
  assert.equal((await w.login(w.lp, 'owner', PW)).status, 200, 'the owner at the server signs in at once');
  assert.equal((await w.login(w.np, 'owner', PW, b)).status, 200, 'and from another computer');
  w.done();
});

test('many computers together guessing one name stop that name on the network, and only there', async () => {
  const w = await world();
  for (let d = 0; d < 5; d++) { const dev = w.device(`D${d}`); for (let i = 0; i < 5; i++) assert.equal((await w.login(w.np, 'bea', 'wrong password here', dev)).status, 401); }
  const late = w.device('late');
  assert.equal((await w.login(w.np, 'bea', PW, late)).status, 429, 'the name waits on the network');
  assert.equal((await w.login(w.np, 'owner', PW, late)).status, 200, 'other names are not affected');
  assert.equal((await w.login(w.lp, 'bea', PW)).status, 200, 'at the server nothing was ever locked');
  w.done();
});

test('wrong passwords at the server\'s own window still lock as before', async () => {
  const w = await world();
  for (let i = 0; i < 5; i++) assert.equal((await w.login(w.lp, 'bea', 'wrong password here')).status, 401);
  assert.equal((await w.login(w.lp, 'bea', PW)).status, 429);
  w.done();
});

test('the developer log never keeps a join code or a credential', async () => {
  const w = await world();
  const dev = createServer(createApp(w.ws, { withoutSecret: true, hub: w.hub, devLog: true }));
  const port = await new Promise<number>((r) => dev.listen(0, '127.0.0.1', () => r((dev.address() as AddressInfo).port)));
  const J = (method: string, path: string, token?: string, body?: unknown) => fetch(`https://127.0.0.1:${port}${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => r.json() as Promise<any>);
  const owner = (await J('POST', '/api/session/login', undefined, { username: 'owner', password: PW })).token;
  const made = await J('POST', '/api/devices/join-code', owner);
  assert.ok(made.code);
  const joined = w.hub.join(makeJoinRequest(made.code, FP, 'Laptop')) as { ok: boolean; credential: string };
  assert.ok(joined.ok);
  const log = JSON.stringify(await J('GET', '/api/dev/log', owner));
  assert.ok(log.includes('join-code'), 'the call itself is in the log');
  assert.ok(!log.includes(made.code) && !log.includes(made.code.replace('-', '')), 'but not the code');
  dev.close();
  w.done();
});
