// Spoke mode end to end: the local server a client computer runs, joined to a real server computer over real TLS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createPlainServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace } from '../src/workspace.ts';
import { createApp } from '../src/server.ts';
import { createHub } from '../src/hub.ts';
import { createPlainSecretStore, createSecretStore } from '../src/secrets.ts';
import { startNetworkListener, type NetworkListener } from '../src/network.ts';
import type { Discovered } from '../src/discovery.ts';
import { createShellApp, parseAddress, type SpokeLink, type AppMode } from '../src/spoke.ts';
import { liveOf } from '../src/live.ts';
import { createServer, fetch, request, testFingerprint } from './secure.ts';
import { removeDir } from './remove-dir.ts';

const PW = 'a long enough passphrase 1';
const SECRET = 'local-secret-for-the-window';
const freePort = async () => { const s = createPlainServer(); await new Promise<void>((r) => s.listen(0, '127.0.0.1', r)); const p = (s.address() as AddressInfo).port; s.close(); return p; };

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'books-spoke-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Spoke Co' });
  const svc = ws.service!;
  svc.as('user-owner', () => { svc.setPassword('user-owner', { newPassword: PW }); svc.setAutoSignIn(null); svc.createUser({ username: 'bea', role: 'bookkeeper', password: PW }); });
  const hub = createHub({ dir: join(dir, 'private') });
  const secrets = createPlainSecretStore(join(dir, 'private'));
  const hubPort = await freePort();
  const startNet = async () => (await startNetworkListener({
    settings: { enabled: true, port: hubPort }, secrets, bind: '127.0.0.1', hosts: ['127.0.0.1'],
    handler: createApp(ws, { hub, channel: 'network', allowedHosts: () => ['127.0.0.1'] }), prepare: () => ws.setHubMode(true),
    onState: (r) => hub.setRunning(!!r, r?.fingerprint, r ?? undefined),
  }))!;
  let net: NetworkListener = await startNet();
  // the server's own window, to make join codes the way its owner would
  const ownerApp = createServer(createApp(ws, { withoutSecret: true, hub }));
  await new Promise<void>((r) => ownerApp.listen(0, '127.0.0.1', r));
  const O = async (method: string, path: string, token?: string, body?: unknown) => {
    const r = await fetch(`https://127.0.0.1:${(ownerApp.address() as AddressInfo).port}${path}`, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json().catch(() => null) as any };
  };
  const ownerToken = async () => (await O('POST', '/api/session/login', undefined, { username: 'owner', password: PW })).json.token as string;
  const newCode = async () => (await O('POST', '/api/devices/join-code', await ownerToken())).json as { code: string; fingerprint: string };

  // the client computer
  let link = null as SpokeLink | null;
  let mode = null as AppMode;
  let standaloneChosen = 0;
  const searches = { count: 0, result: [] as Discovered[], fail: false };
  const shell = createServer(createShellApp({
    secret: SECRET, getMode: () => mode, getLink: () => link, saveLink: (l) => { link = l; mode = l ? 'spoke' : null; },
    chooseStandalone: async () => { standaloneChosen += 1; mode = null; }, deviceName: () => 'Test client',
    discover: async () => { searches.count += 1; if (searches.fail) throw new Error('no network'); return searches.result; },
  }));
  await new Promise<void>((r) => shell.listen(0, '127.0.0.1', r));
  const shellPort = (shell.address() as AddressInfo).port;
  const S = async (method: string, path: string, o: { body?: unknown; token?: string; secret?: string | null; headers?: Record<string, string> } = {}) => {
    const r = await fetch(`https://127.0.0.1:${shellPort}${path}`, {
      method, headers: { ...(o.body === undefined ? {} : { 'content-type': 'application/json' }), ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...(o.secret === null ? {} : { 'x-books-secret': o.secret ?? SECRET }), ...o.headers },
      body: o.body === undefined ? undefined : JSON.stringify(o.body),
    });
    return { status: r.status, json: await r.json().catch(() => null) as any, headers: r.headers };
  };
  const connect = async (over: Record<string, unknown> = {}) => {
    const c = await newCode();
    return S('POST', '/api/app/spoke/connect', { body: { address: `127.0.0.1:${hubPort}`, code: c.code, fingerprint: c.fingerprint, ...over } });
  };
  return {
    dir, ws, svc, hub, O, ownerToken, S, connect, newCode, hubPort, searches, shellPort,
    get link(): SpokeLink | null { return link; }, get mode(): AppMode { return mode; }, get standaloneChosen() { return standaloneChosen; },
    stopHub: () => net.close(), startHub: async () => { net = await startNet(); },
    get fingerprint() { return net.fingerprint; },
    done: async () => { shell.close(); ownerApp.close(); await net.close(); ws.close(); removeDir(dir); },
  };
}

test('addresses are parsed strictly', () => {
  assert.deepEqual(parseAddress('192.168.1.20'), { host: '192.168.1.20', port: 4443 });
  assert.deepEqual(parseAddress(' 192.168.1.20:5000 '), { host: '192.168.1.20', port: 5000 });
  assert.deepEqual(parseAddress('https://books-mac.local:4443/'), { host: 'books-mac.local', port: 4443 });
  assert.deepEqual(parseAddress('[fe80::1]:4444'), { host: 'fe80::1', port: 4444 });
  for (const bad of ['', '   ', 'a b', 'host:0', 'host:70000', 'host:abc', 'user@host', 'host/path', 'host?x=1', '-bad', 'a'.repeat(300), 5, null, undefined])
    assert.equal(parseAddress(bad as never), null, String(bad));
});

test('the local server answers only the window: the secret, a localhost Host and its own origin', async () => {
  const w = await world();
  assert.equal((await w.S('GET', '/api/app/mode', { secret: null })).status, 403);
  assert.equal((await w.S('GET', '/api/app/mode', { secret: 'wrong' })).status, 403);
  assert.equal((await w.S('GET', '/api/app/mode', { headers: { origin: 'https://evil.example' } })).status, 403);
  assert.deepEqual((await w.S('GET', '/api/app/mode')).json, { mode: null });
  await w.done();
});

test('nothing is passed on before a mode is chosen; choosing standalone is asked of the program once', async () => {
  const w = await world();
  const r = await w.S('GET', '/api/accounts');
  assert.deepEqual([r.status, r.json.error.code], [409, 'no_mode']);
  assert.equal((await w.S('GET', '/api/app/spoke/status')).json.linked, false);
  assert.equal((await w.S('POST', '/api/app/mode/standalone')).status, 200);
  assert.equal(w.standaloneChosen, 1);
  await w.done();
});

test('connecting checks the form, the fingerprint and the code, and keeps nothing unless all are right', async () => {
  const w = await world();
  const bad = await w.S('POST', '/api/app/spoke/connect', { body: { address: 'not an address', code: 'x', fingerprint: 'short' } });
  assert.equal(bad.status, 422);
  assert.deepEqual(bad.json.error.issues.map((i: any) => i.path).sort(), ['address', 'code', 'fingerprint']);
  // a server that is not the one expected is refused before the code is sent
  const wrongServer = await w.connect({ fingerprint: 'ab'.repeat(32) });
  assert.deepEqual([wrongServer.status, wrongServer.json.error.code], [502, 'hub_certificate_changed']);
  assert.equal(w.link, null);
  // the right server, the wrong code
  const wrongCode = await w.S('POST', '/api/app/spoke/connect', { body: { address: `127.0.0.1:${w.hubPort}`, code: 'AAAAA-AAAAA', fingerprint: w.fingerprint } });
  assert.deepEqual([wrongCode.status, wrongCode.json.error.code], [403, 'bad_join_code']);
  assert.equal(w.link, null);
  // nobody is listening there
  assert.equal((await w.S('POST', '/api/app/spoke/connect', { body: { address: `127.0.0.1:${await freePort()}`, code: 'AAAAA-AAAAA', fingerprint: w.fingerprint } })).json.error.code, 'hub_unreachable');
  assert.equal(w.link, null);
  const ok = await w.connect();
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.state, 'ok');
  const kept = w.link as SpokeLink | null; // (assert.equal(w.link, null) above narrowed the property)
  assert.ok(kept && kept.credential.length >= 40);
  assert.equal(w.mode, 'spoke');
  assert.equal(kept!.hubName?.length ? true : false, true, 'the server\'s name is kept to show');
  assert.ok(!JSON.stringify(ok.json).includes(kept!.credential), 'the device credential never reaches the page');
  assert.equal((await w.O('GET', '/api/devices', await w.ownerToken())).json.devices[0].name, 'Test client');
  assert.equal((await w.connect()).status, 409, 'already connected');
  await w.done();
});

test('once connected, the screens\' requests reach the server and come back unchanged, and the server\'s rules still apply', async () => {
  const w = await world();
  await w.connect();
  const status = (await w.S('GET', '/api/app/spoke/status')).json;
  assert.deepEqual([status.linked, status.state], [true, 'ok']);
  assert.ok(!JSON.stringify(status).includes(w.link!.credential));
  assert.equal((await w.S('GET', '/api/session')).json.user, null, 'nobody is signed in automatically');
  assert.equal((await w.S('GET', '/api/accounts')).status, 401);
  const login = await w.S('POST', '/api/session/login', { body: { username: 'bea', password: PW } });
  assert.equal(login.status, 200);
  const token = login.json.token as string;
  const accounts = await w.S('GET', '/api/accounts', { token });
  assert.equal(accounts.status, 200);
  assert.ok(accounts.json.length > 0);
  assert.ok(String(accounts.headers.get('content-type')).startsWith('application/json'));
  // a write goes through, with its body and the person's token
  assert.equal((await w.S('POST', '/api/accounts', { token, body: { code: '1999', name: 'Made from the client', type: 'asset' } })).status < 300, true);
  assert.ok(w.svc.as('user-owner', () => w.svc.listAccounts()).some((a: any) => a.name === 'Made from the client'), 'it is in the server\'s books');
  // roles are the person\'s, from any computer; the server-only things stay at the server
  assert.equal((await w.S('PUT', '/api/settings', { token, body: { name: 'x' } })).status, 403);
  const files = await w.S('GET', '/api/company/files', { token });
  assert.deepEqual([files.status, files.json.error.code], [403, 'server_only']);
  assert.equal((await w.S('GET', '/api/devices', { token })).json.error.code, 'server_only');
  // the window's own secret and the device credential are not passed to anything they should not be: an app-only path is never forwarded
  assert.equal((await w.S('GET', '/api/app/unknown')).status, 404);
  assert.equal((await w.S('POST', '/api/app/spoke/forward', { body: {} })).status, 404);
  await w.done();
});

test('a request that is too big is refused here, before it reaches the server', async () => {
  const w = await world();
  await w.connect();
  const r = await w.S('POST', '/api/session/login', { body: { username: 'x'.repeat(1_100_000), password: 'y' } });
  assert.equal(r.status, 413);
  await w.done();
});

test('when the server is away the screens are told so, and it is back as soon as the server is', async () => {
  const w = await world();
  await w.connect();
  await w.stopHub();
  const down = await w.S('GET', '/api/session');
  assert.deepEqual([down.status, down.json.error.code], [503, 'hub_unavailable']);
  assert.match(down.json.error.message, /not available/);
  const st = (await w.S('GET', '/api/app/spoke/status?fresh=1')).json;
  assert.deepEqual([st.state, st.reason], ['unavailable', 'unreachable']);
  await w.startHub();
  const up = (await w.S('GET', '/api/app/spoke/status?fresh=1')).json;
  assert.equal(up.state, 'ok', 'the same certificate, so the same pin: it reconnects by itself');
  assert.equal((await w.S('GET', '/api/session')).status, 200);
  await w.done();
});

test('a computer the server removed is told so, and cannot use the link any more', async () => {
  const w = await world();
  await w.connect();
  assert.equal(w.hub.remove(w.link!.deviceId)?.name, 'Test client');
  const r = await w.S('GET', '/api/session');
  assert.deepEqual([r.status, r.json.error.code], [403, 'device_removed']);
  assert.equal((await w.S('GET', '/api/app/spoke/status?fresh=1')).json.state, 'removed');
  await w.done();
});

test('a server that was reset (a new certificate) is not trusted: the link says so and nothing is sent', async () => {
  const w = await world();
  await w.connect();
  const owner = await w.ownerToken();
  assert.equal((await w.O('POST', '/api/hub/certificate/renew', owner)).status, 200);
  const st = (await w.S('GET', '/api/app/spoke/status?fresh=1')).json;
  assert.deepEqual([st.state, st.reason], ['certificate_changed', 'certificate_changed']);
  assert.equal((await w.S('GET', '/api/session')).json.error.code, 'hub_unavailable');
  await w.done();
});

test('forgetting the server removes the link and the credential; the choice comes back', async () => {
  const w = await world();
  await w.connect();
  assert.equal((await w.S('POST', '/api/app/spoke/forget')).status, 200);
  assert.equal(w.link, null);
  assert.deepEqual((await w.S('GET', '/api/app/mode')).json, { mode: null });
  assert.equal((await w.S('GET', '/api/accounts')).json.error.code, 'no_mode');
  await w.done();
});

test('servers found on the network are listed for the window; a find is only a convenience, so the code and the fingerprint still decide', async () => {
  const w = await world();
  const found = { name: 'Front desk', address: '127.0.0.1', port: w.hubPort, fingerprint: w.fingerprint };
  w.searches.result = [found];
  assert.equal((await w.S('GET', '/api/app/spoke/discover', { secret: null })).status, 403, 'only the window may ask');
  const first = await w.S('GET', '/api/app/spoke/discover');
  assert.deepEqual(first.json, { servers: [found] });
  await w.S('GET', '/api/app/spoke/discover');
  assert.equal(w.searches.count, 1, 'asking again at once reuses the answer');
  await new Promise((r) => setTimeout(r, 1100));
  await w.S('GET', '/api/app/spoke/discover?fresh=1');
  assert.equal(w.searches.count, 2, 'unless the person asks to look again');
  // picking the found server: its address and fingerprint go with the code the person types
  const c = await w.newCode();
  const joined = await w.S('POST', '/api/app/spoke/connect', { body: { address: `${found.address}:${found.port}`, fingerprint: found.fingerprint, code: c.code } });
  assert.equal(joined.status, 200);
  assert.equal(w.link?.fingerprint, w.fingerprint);
  // once connected there is nothing to look for
  assert.equal((await w.S('GET', '/api/app/spoke/discover')).status, 409);
  await w.done();
});

test('a failed search is an empty list, not an error, and many askers share one search', async () => {
  const w = await world();
  w.searches.fail = true;
  const r = await w.S('GET', '/api/app/spoke/discover?fresh=1');
  assert.deepEqual([r.status, r.json], [200, { servers: [] }]);
  w.searches.fail = false;
  await new Promise((x) => setTimeout(x, 1100));
  await Promise.all([1, 2, 3, 4, 5].map(() => w.S('GET', '/api/app/spoke/discover?fresh=1')));
  assert.equal(w.searches.count, 2, 'five at once were searched once');
  await w.done();
});

test('the live channel of the server reaches this window through the link, and stops when either end does', async () => {
  const w = await world();
  assert.equal((await w.connect()).status, 200);
  const bea = (await w.S('POST', '/api/session/login', { body: { username: 'bea', password: 'a long enough passphrase 1' } })).json.token as string;
  const open = (token?: string, secret: string | null = SECRET) => new Promise<{ status: number; type: string; chunks: string[]; ended: Promise<void>; close(): void }>((resolve) => {
    const chunks: string[] = [];
    let done!: () => void;
    const ended = new Promise<void>((r) => { done = r; });
    const req = request({ host: '127.0.0.1', port: w.shellPort, path: '/api/events', method: 'GET', headers: { ...(secret ? { 'x-books-secret': secret } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) } }, (res) => {
      res.setEncoding('utf8'); res.on('data', (c: string) => chunks.push(c)); res.on('end', done); res.on('close', done); res.on('error', done);
      resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type']), chunks, ended, close: () => req.destroy() });
    });
    req.on('error', () => done());
    req.end();
  });
  const waitFor = async (chunks: string[], text: string) => { const end = Date.now() + 4000; while (!chunks.join('').includes(text)) { if (Date.now() > end) throw new Error(`never saw "${text}" in ${JSON.stringify(chunks.join(''))}`); await new Promise((r) => setTimeout(r, 50)); } };
  // not signed in: the server's refusal, passed on; not the window: refused here
  const anon = await open(); assert.equal(anon.status, 401); anon.close();
  const nosecret = await open(bea, null); assert.equal(nosecret.status, 403); nosecret.close();
  const s = await open(bea);
  assert.equal(s.status, 200);
  assert.match(s.type, /^text\/event-stream/);
  await waitFor(s.chunks, 'event: hello');
  assert.equal(liveOf(w.ws).streams, 1, 'one stream at the server');
  // somebody saves something at the server: this window hears it through the link
  const owner = await w.ownerToken();
  await w.O('POST', '/api/customers', owner, { name: 'Heard Co', termsDays: 30 });
  await waitFor(s.chunks, 'event: change');
  // closing the window closes the stream at the server too
  s.close(); await s.ended;
  const end = Date.now() + 4000;
  while (liveOf(w.ws).streams > 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  assert.equal(liveOf(w.ws).streams, 0);
  // and a server that goes away ends the stream here
  const s2 = await open(bea);
  await waitFor(s2.chunks, 'event: hello');
  w.stopHub();
  await Promise.race([s2.ended, new Promise((_, r) => setTimeout(() => r(new Error('the stream stayed open after the server stopped')), 5000))]);
  await w.done();
});

test('a program that only pretends to be the server, announced on the network, is refused: it cannot prove it knows the code', async () => {
  const w = await world();
  const seen: string[] = [];
  const fake = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ deviceId: 'dev-1', credential: 'a-credential-it-made-up', name: 'x', serverProof: 'ab'.repeat(32) }));
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  const port = (fake.address() as AddressInfo).port;
  // its fingerprint is the one the person picked from the list of servers found, so the certificate check passes; the proof of the code cannot
  for (const proof of ['ab'.repeat(32), undefined, 5, 'short']) {
    seen.length = 0;
    const r = await w.S('POST', '/api/app/spoke/connect', { body: { address: `127.0.0.1:${port}`, code: 'ABCDE-FGHJK', fingerprint: testFingerprint } });
    assert.equal(r.status, 502, String(proof));
    assert.equal(r.json.error.code, 'hub_server_unproven');
    assert.equal(w.link, null, 'nothing is remembered');
    assert.deepEqual(seen, ['POST /api/hub/join'], 'and nothing else was ever sent to it');
  }
  fake.close();
  // the real server still works with the same screens
  assert.equal((await w.connect()).status, 200);
  assert.ok(w.link);
  await w.done();
});
