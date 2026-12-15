// The server's on/off at runtime (stage 5): the file that remembers the choice, the announcement that goes with it, and the owner's route.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace } from '../src/workspace.ts';
import { createApp } from '../src/server.ts';
import { createHub, makeJoinRequest } from '../src/hub.ts';
import { createHubControl, readHubSwitch, type HubControl, type NetworkListener } from '../src/network.ts';
import { createServer, fetch } from './secure.ts';
import { removeDir } from './remove-dir.ts';

const PW = 'a long enough passphrase 1';
const FP = 'ab12cd34';

function fakes(opts: { failStart?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'books-ctl-'));
  const events: string[] = [];
  let fp = 'f'.repeat(64);
  const control = createHubControl({
    dir,
    start: async (s) => {
      if (!s.enabled) return null;
      events.push(`start:${s.port}`);
      if (opts.failStart) throw new Error('port taken');
      return { server: null as never, port: s.port, get fingerprint() { return fp; }, expires: new Date(), close: async () => { events.push('close'); } } as NetworkListener;
    },
    announce: (l) => { events.push(`announce:${l.fingerprint.slice(0, 4)}`); return { stop: () => { events.push('unannounce'); } }; },
    afterDisable: () => events.push('afterDisable'),
  });
  return { dir, events, control, newFingerprint: (v: string) => { fp = v.repeat(64).slice(0, 64); }, done: () => removeDir(dir) };
}

test('off by default: nothing starts and no file is made until the owner says so', async () => {
  const f = fakes();
  await f.control.startFromFile();
  assert.deepEqual(f.events, []);
  assert.equal(f.control.running(), false);
  assert.equal(existsSync(join(f.dir, 'hub.json')), false);
  f.done();
});

test('turning it on starts the listener and the announcement, and the choice is remembered; turning it off undoes both', async () => {
  const f = fakes();
  await f.control.enable();
  assert.equal(f.control.running(), true);
  assert.deepEqual(f.events, ['start:4443', 'announce:ffff']);
  assert.equal(readHubSwitch(f.dir).enabled, true);
  await f.control.enable(); // already on: nothing more happens
  assert.equal(f.events.length, 2);
  await f.control.disable();
  assert.equal(f.control.running(), false);
  assert.deepEqual(f.events.slice(2), ['unannounce', 'close', 'afterDisable']);
  assert.equal(readHubSwitch(f.dir).enabled, false);
  assert.match(readFileSync(join(f.dir, 'hub.json'), 'utf8'), /"enabled": false/);
  // the next launch finds it off
  const g = createHubControl({ dir: f.dir, start: async (s) => { f.events.push('again'); return s.enabled ? ({} as NetworkListener) : null; } });
  await g.startFromFile();
  assert.equal(f.events.includes('again'), true, 'asked to start with the saved switch');
  assert.equal(g.running(), false, 'and an off switch starts nothing');
  f.done();
});

test('what the file said at launch is what starts, port included', async () => {
  const f = fakes();
  writeFileSync(join(f.dir, 'hub.json'), JSON.stringify({ enabled: true, port: 5555 }));
  await f.control.startFromFile();
  assert.equal(f.control.running(), true);
  assert.equal(f.events[0], 'start:5555');
  await f.control.close();
  assert.equal(readHubSwitch(f.dir).enabled, true, 'closing the app does not change what the owner chose');
  f.done();
});

test('a server that cannot start stays off, says why and leaves the choice off', async () => {
  const f = fakes({ failStart: true });
  await assert.rejects(f.control.enable(), /port taken/);
  assert.equal(f.control.running(), false);
  assert.equal(readHubSwitch(f.dir).enabled, false);
  f.done();
});

test('a new certificate means a new announcement carrying the new fingerprint', async () => {
  const f = fakes();
  await f.control.enable();
  f.newFingerprint('a');
  f.control.certificateChanged();
  await f.control.disable(); // runs after the change, in order
  assert.deepEqual(f.events, ['start:4443', 'announce:ffff', 'unannounce', 'announce:aaaa', 'unannounce', 'close', 'afterDisable']);
  f.done();
});

test('turning on and off quickly, many times over, ends in a clean state and never starts two listeners', async () => {
  const f = fakes();
  await Promise.all([f.control.enable(), f.control.disable(), f.control.enable(), f.control.enable(), f.control.disable()]);
  assert.equal(f.control.running(), false);
  assert.equal(f.events.filter((e) => e.startsWith('start')).length, f.events.filter((e) => e === 'close').length);
  f.done();
});

async function world(control: HubControl) {
  const dir = mkdtempSync(join(tmpdir(), 'books-ctlapp-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Hub Co' });
  const svc = ws.service!;
  svc.as('user-owner', () => { svc.setPassword('user-owner', { newPassword: PW }); svc.setAutoSignIn(null); svc.createUser({ username: 'bea', role: 'bookkeeper', password: PW }); });
  const hub = createHub({ dir: join(dir, 'private') });
  const loop = createServer(createApp(ws, { withoutSecret: true, hub, hubControl: control }));
  const lp = await new Promise<number>((r) => loop.listen(0, '127.0.0.1', () => r((loop.address() as AddressInfo).port)));
  const L = (method: string, path: string, body?: unknown, token?: string) => fetch(`https://127.0.0.1:${lp}${path}`, { method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const login = async (username: string) => (await (await L('POST', '/api/session/login', { username, password: PW })).json() as any).token as string;
  return { ws, svc, hub, L, login, done: () => { loop.close(); ws.close(); removeDir(dir); } };
}

function stubControl(): HubControl & { calls: string[]; failWith?: string } {
  let on = false;
  const c: any = {
    calls: [] as string[], running: () => on,
    startFromFile: async () => undefined,
    enable: async () => { c.calls.push('enable'); if (c.failWith) throw new Error(c.failWith); on = true; },
    disable: async () => { c.calls.push('disable'); on = false; },
    certificateChanged: () => c.calls.push('cert'), close: async () => undefined,
  };
  return c;
}

test('only an owner can turn the server on or off; doing it signs everyone out and is written in the audit trail', async () => {
  const control = stubControl();
  const w = await world(control);
  const owner = await w.login('owner'), bea = await w.login('bea');
  assert.equal((await w.L('PUT', '/api/hub/enabled', { enabled: true }, bea)).status, 403);
  assert.equal((await w.L('PUT', '/api/hub/enabled', { enabled: true })).status, 401);
  assert.equal((await w.L('PUT', '/api/hub/enabled', { enabled: 'yes' }, owner)).status, 400);
  assert.equal((await w.L('PUT', '/api/hub/enabled', {}, owner)).status, 400);
  assert.deepEqual(control.calls, [], 'nothing was changed by refused requests');
  const on = await w.L('PUT', '/api/hub/enabled', { enabled: true }, owner);
  assert.equal(on.status, 200);
  const body = await on.json() as any;
  assert.equal(body.running, true);
  assert.ok(body.signedOut >= 2, 'the owner and Bea were signed out');
  assert.equal((await w.L('GET', '/api/accounts', undefined, owner)).status, 401, 'the owner has to sign in again');
  assert.equal((await w.L('GET', '/api/accounts', undefined, bea)).status, 401);
  // saying the same thing twice changes nothing and signs nobody out
  const again = await w.login('owner');
  const same = await (await w.L('PUT', '/api/hub/enabled', { enabled: true }, again)).json() as any;
  assert.deepEqual(same, { running: true, signedOut: 0 });
  assert.equal((await w.L('GET', '/api/accounts', undefined, again)).status, 200);
  const off = await (await w.L('PUT', '/api/hub/enabled', { enabled: false }, again)).json() as any;
  assert.equal(off.running, false);
  assert.deepEqual(control.calls, ['enable', 'disable']);
  const audit = w.svc.as('user-owner', () => w.svc.listAudit({ limit: 100 })) as { action: string }[];
  for (const a of ['server_on', 'server_off', 'sessions_ended_all']) assert.ok(audit.some((x) => x.action === a), `${a} is in the audit trail`);
  w.done();
});

test('a server that will not start is reported and nobody is signed out', async () => {
  const control = stubControl();
  control.failWith = 'Every person needs a password first.';
  const w = await world(control);
  const owner = await w.login('owner');
  const r = await w.L('PUT', '/api/hub/enabled', { enabled: true }, owner);
  assert.equal(r.status, 409);
  const e = (await r.json() as any).error;
  assert.equal(e.code, 'hub_failed');
  assert.match(e.message, /password/);
  assert.equal((await w.L('GET', '/api/accounts', undefined, owner)).status, 200, 'still signed in');
  w.done();
});

test('without a control the route does not exist, and over the network it is the server\'s alone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'books-ctlnet-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Hub Co' });
  const svc = ws.service!;
  svc.as('user-owner', () => { svc.setPassword('user-owner', { newPassword: PW }); svc.setAutoSignIn(null); });
  const hub = createHub({ dir: join(dir, 'private') });
  ws.setHubMode(true); hub.setRunning(true, FP);
  const loop = createServer(createApp(ws, { withoutSecret: true, hub }));
  const net = createServer(createApp(ws, { hub, channel: 'network', allowedHosts: () => ['127.0.0.1'] }));
  const listen = (s: ReturnType<typeof createServer>) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));
  const lp = await listen(loop), np = await listen(net);
  const owner = (await (await fetch(`https://127.0.0.1:${lp}/api/session/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'owner', password: PW }) })).json() as any).token;
  const c = await (await fetch(`https://127.0.0.1:${lp}/api/devices/join-code`, { method: 'POST', headers: { authorization: `Bearer ${owner}` } })).json() as any;
  const joined = await (await fetch(`https://127.0.0.1:${np}/api/hub/join`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-books-protocol': '1' }, body: JSON.stringify(makeJoinRequest(c.code, FP, 'Laptop')) })).json() as any;
  const put = (port: number, extra: Record<string, string>) => fetch(`https://127.0.0.1:${port}/api/hub/enabled`, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-books-protocol': '1', ...extra }, body: JSON.stringify({ enabled: false }) });
  assert.equal((await put(lp, { authorization: `Bearer ${owner}` })).status, 404, 'no control, no route');
  const viaNet = await put(np, { 'x-books-device': joined.credential, authorization: `Bearer ${owner}` });
  assert.equal(viaNet.status, 403);
  assert.equal(((await viaNet.json()) as any).error.code, 'server_only');
  loop.close(); net.close(); ws.close(); removeDir(dir);
});
