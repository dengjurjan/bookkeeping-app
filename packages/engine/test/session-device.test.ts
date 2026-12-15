// A sign-in is good only where it was made (stage 7b): on the connected computer that made it, or at the server's own window.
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
  const dir = mkdtempSync(join(tmpdir(), 'books-sessdev-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Place Co' });
  const svc = ws.service!;
  svc.as('user-owner', () => { svc.setPassword('user-owner', { newPassword: PW }); svc.setAutoSignIn(null); svc.createUser({ username: 'bea', role: 'bookkeeper', password: PW }); });
  const hub = createHub({ dir: join(dir, 'private') });
  ws.setHubMode(true); hub.setRunning(true, FP);
  const loop = createServer(createApp(ws, { withoutSecret: true, hub }));
  const net = createServer(createApp(ws, { hub, channel: 'network', allowedHosts: () => ['127.0.0.1'] }));
  const listen = (s: ReturnType<typeof createServer>) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));
  const lp = await listen(loop), np = await listen(net);
  const device = (name: string) => { const c = hub.issueJoinCode().code; const r = hub.join(makeJoinRequest(c, FP, name)); assert.ok(r.ok); return { credential: (r as { credential: string }).credential, id: (r as { device: { id: string } }).device.id }; };
  const J = (port: number, method: string, path: string, o: { token?: string; device?: string; body?: unknown } = {}) => fetch(`https://127.0.0.1:${port}${path}`, {
    method, headers: { ...(o.body === undefined ? {} : { 'content-type': 'application/json' }), 'x-books-protocol': '1', ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...(o.device ? { 'x-books-device': o.device } : {}) },
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) as any }));
  const login = async (port: number, username: string, device?: string) => (await J(port, 'POST', '/api/session/login', { device, body: { username, password: PW } })).json.token as string;
  const audit = () => (svc.as('user-owner', () => svc.listAudit({ limit: 200 })) as { action: string }[]).map((a) => a.action);
  return { ws, svc, hub, lp, np, J, login, device, audit, done: () => { loop.close(); net.close(); ws.close(); removeDir(dir); } };
}

test('a sign-in made on one connected computer works there and nowhere else; shown elsewhere it is ended and recorded', async () => {
  const w = await world();
  const a = w.device('A'), b = w.device('B');
  const token = await w.login(w.np, 'bea', a.credential);
  assert.equal((await w.J(w.np, 'GET', '/api/session', { token, device: a.credential })).json.user.username, 'bea', 'works on the computer that made it');
  const stolen = await w.J(w.np, 'GET', '/api/session', { token, device: b.credential });
  assert.equal(stolen.status, 401);
  assert.equal(stolen.json.error.code, 'session_expired');
  assert.equal((await w.J(w.np, 'GET', '/api/session', { token, device: a.credential })).status, 401, 'and the real owner of it is signed out too, because it may have been copied');
  assert.ok(w.audit().includes('session_wrong_place'));
  w.done();
});

test('a token made at the server cannot be used from the network, nor one from the network at the server', async () => {
  const w = await world();
  const a = w.device('A');
  const here = await w.login(w.lp, 'bea');
  assert.equal((await w.J(w.lp, 'GET', '/api/session', { token: here })).json.user.username, 'bea');
  assert.equal((await w.J(w.np, 'GET', '/api/session', { token: here, device: a.credential })).status, 401, 'a token made at the server is not good over the network');
  assert.equal((await w.J(w.lp, 'GET', '/api/session', { token: here })).status, 401, 'and it was ended by the attempt');
  const there = await w.login(w.np, 'bea', a.credential);
  assert.equal((await w.J(w.lp, 'GET', '/api/session', { token: there })).status, 401, 'a token made on a connected computer is not good at the server');
  assert.equal((await w.J(w.np, 'GET', '/api/session', { token: there, device: a.credential })).status, 401);
  w.done();
});

test('the live stream follows the same rule', async () => {
  const w = await world();
  const a = w.device('A'), b = w.device('B');
  const token = await w.login(w.np, 'bea', a.credential);
  const r = await new Promise<number>((resolve) => {
    fetch(`https://127.0.0.1:${w.np}/api/events`, { headers: { authorization: `Bearer ${token}`, 'x-books-device': b.credential, 'x-books-protocol': '1' } }).then((x) => resolve(x.status));
  });
  assert.equal(r, 401);
  w.done();
});

test('removing a computer ends the sign-ins made on it, and only those', async () => {
  const w = await world();
  const a = w.device('A'), b = w.device('B');
  const onA = await w.login(w.np, 'bea', a.credential);
  const onB = await w.login(w.np, 'bea', b.credential);
  const owner = await w.login(w.lp, 'owner');
  const gone = await w.J(w.lp, 'DELETE', `/api/devices/${a.id}`, { token: owner });
  assert.equal(gone.status, 200);
  assert.equal(w.svc.userForToken(onA), null, 'ended with the computer');
  assert.ok(w.svc.userForToken(onB), 'another computer is not affected');
  assert.ok(w.svc.userForToken(owner), 'nor the owner at the server');
  w.done();
});
