// The second listener (stage 1): off by default and then built from nothing, TLS only, and refusing every request until devices exist.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPlainSecretStore, createSecretStore, type Protect } from '../src/secrets.ts';
import { pinnedAgent } from '../src/tls.ts';
import { DEFAULT_HUB_PORT, HANDSHAKE_MS, HUB_SWITCH_FILE, MAX_CONNECTIONS_PER_ADDRESS, loadOrMakeNetworkCredentials, readHubSwitch, startNetworkListener, type HubSwitch } from '../src/network.ts';
import { removeDir } from './remove-dir.ts';

const temp = () => mkdtempSync(join(tmpdir(), 'books-net-'));
const ON: HubSwitch = { enabled: true, port: 0 };
const HOSTS = ['127.0.0.1'];
const get = (port: number, agent: import('node:https').Agent, headers: Record<string, string> = {}, path = '/', method = 'GET', body?: string) =>
  new Promise<{ status: number; text: string; headers: import('node:http').IncomingHttpHeaders }>((resolveP, reject) => {
    const r = httpsRequest({ host: '127.0.0.1', port, path, method, agent, headers, servername: '' /* the name checked is the address connected to, not the Host header sent on purpose */ }, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolveP({ status: res.statusCode!, text: d, headers: res.headers })); });
    r.on('error', reject); r.end(body);
  });

test('the switch is off unless the file says exactly enabled: true', () => {
  const dir = temp();
  const set = (text: string | null) => { if (text !== null) writeFileSync(join(dir, HUB_SWITCH_FILE), text); return readHubSwitch(dir); };
  assert.equal(set(null).enabled, false, 'no file');
  for (const bad of ['', 'not json', 'null', '[]', '{}', '{"enabled":false}', '{"enabled":"true"}', '{"enabled":1}', '{"enabled":"yes"}', '{"Enabled":true}'])
    assert.equal(set(bad).enabled, false, `off for ${bad || '(empty)'}`);
  assert.deepEqual(set('{"enabled":true}'), { enabled: true, port: DEFAULT_HUB_PORT });
  assert.deepEqual(set('{"enabled":true,"port":5000}'), { enabled: true, port: 5000 });
  for (const port of ['80', '"5000"', '70000', '4000.5', 'null', '-1']) assert.equal(set(`{"enabled":true,"port":${port}}`).port, DEFAULT_HUB_PORT, `port ${port} is not used`);
  removeDir(dir);
});

test('with the switch off nothing is made or opened: no certificate, no socket', async () => {
  const dir = temp();
  const secrets = createPlainSecretStore(dir);
  assert.equal(await startNetworkListener({ settings: { enabled: false, port: 0 }, secrets }), null);
  assert.equal(secrets.has('network.cert'), false);
  assert.equal(secrets.has('network.key'), false);
  assert.deepEqual(readdirSync(dir), [], 'nothing was written');
  removeDir(dir);
});

test('the server certificate is made once, lasts 5 years, and is the same at every later start', async () => {
  const dir = temp();
  const secrets = createPlainSecretStore(dir);
  const a = await startNetworkListener({ settings: ON, secrets, bind: '127.0.0.1', hosts: HOSTS });
  assert.ok(a);
  const years = (a.expires.getTime() - Date.now()) / (365.25 * 24 * 3600_000);
  assert.ok(years > 4.99 && years <= 5.01, `about 5 years, got ${years}`);
  await a.close();
  const b = await startNetworkListener({ settings: ON, secrets, bind: '127.0.0.1', hosts: HOSTS });
  assert.equal(b!.fingerprint, a.fingerprint, 'pinned clients keep working across restarts');
  await b!.close();
  assert.equal(new X509Certificate(secrets.get('network.cert')!).ca, false);
  removeDir(dir);
});

test('an expired or damaged certificate stops the listener; it is never silently replaced', async () => {
  const dir = temp();
  const secrets = createPlainSecretStore(dir);
  const first = await startNetworkListener({ settings: ON, secrets, bind: '127.0.0.1', hosts: HOSTS });
  const fingerprint = first!.fingerprint;
  await first!.close();
  await assert.rejects(startNetworkListener({ settings: ON, secrets, bind: '127.0.0.1', now: () => Date.now() + 6 * 365 * 24 * 3600_000 }), /expired/);
  secrets.set('network.cert', 'garbage');
  assert.throws(() => loadOrMakeNetworkCredentials(secrets), /damaged/);
  assert.equal(secrets.get('network.cert'), 'garbage', 'it was not overwritten');
  assert.notEqual(fingerprint, '');
  removeDir(dir);
});

test('it speaks TLS only: plain HTTP and raw bytes get no reply, an old TLS version is refused', async () => {
  const dir = temp();
  const secrets = createPlainSecretStore(dir);
  const n = (await startNetworkListener({ settings: ON, secrets, bind: '127.0.0.1', hosts: HOSTS }))!;
  const plain = await new Promise<string>((res) => {
    const r = httpRequest({ host: '127.0.0.1', port: n.port, path: '/', headers: { host: `127.0.0.1:${n.port}` } }, () => res('ANSWERED'));
    r.on('error', () => res('dropped')); r.end();
  });
  assert.equal(plain, 'dropped', 'no reply, no redirect');
  const raw = await new Promise<string>((res) => {
    const s = connect(n.port, '127.0.0.1', () => s.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n'));
    let got = ''; s.on('data', (d) => (got += d)); s.on('close', () => res(got)); s.on('error', () => res(got));
  });
  assert.ok(!raw.includes('HTTP/1.1'), 'raw HTTP on the TLS port is never answered in the clear');
  const old = await new Promise<string>((res) => {
    const r = httpsRequest({ host: '127.0.0.1', port: n.port, path: '/', maxVersion: 'TLSv1.1', minVersion: 'TLSv1', ca: secrets.get('network.cert')!, ciphers: 'DEFAULT:@SECLEVEL=0' }, () => res('ANSWERED'));
    r.on('error', () => res('refused')); r.end();
  });
  assert.equal(old, 'refused');
  await n.close();
  removeDir(dir);
});

test('every request is refused: nothing of the books is reachable, and a stranger cannot even pin the server', async () => {
  const dir = temp();
  const secrets = createPlainSecretStore(dir);
  const n = (await startNetworkListener({ settings: ON, secrets, bind: '127.0.0.1', hosts: HOSTS, allowedHosts: () => HOSTS }))!;
  const agent = pinnedAgent(secrets.get('network.cert')!, { keepAlive: false });
  const host = { host: `127.0.0.1:${n.port}` };
  for (const [method, path] of [['GET', '/'], ['GET', '/api/session'], ['POST', '/api/session'], ['GET', '/api/company'], ['GET', '/api/health'], ['PUT', '/api/x'], ['DELETE', '/api/x'], ['GET', '/../../etc/passwd']]) {
    const r = await get(n.port, agent, { ...host, 'x-books-secret': 'whatever', authorization: 'Bearer abc' }, path, method, method === 'GET' ? undefined : '{"a":1}');
    assert.equal(r.status, 503, `${method} ${path}`);
    assert.equal(JSON.parse(r.text).error.code, 'hub_not_ready');
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
  }
  // A client that does not hold this exact certificate cannot talk to it at all.
  const stranger = pinnedAgent((await import('../src/tls.ts')).makeLoopbackCertificate().cert, { keepAlive: false });
  await assert.rejects(get(n.port, stranger, host));
  await n.close();
  removeDir(dir);
});

test('the host must name this computer: localhost and made-up names are refused', async () => {
  const dir = temp();
  const secrets = createPlainSecretStore(dir);
  // With the real rule (this computer's own name and addresses, never loopback) the loopback name is not one of them.
  const n = (await startNetworkListener({ settings: ON, secrets, bind: '127.0.0.1', hosts: HOSTS }))!;
  const agent = pinnedAgent(secrets.get('network.cert')!, { keepAlive: false });
  for (const h of [`127.0.0.1:${n.port}`, `localhost:${n.port}`, '[::1]', 'evil.example', '']) {
    const r = await get(n.port, agent, { host: h });
    assert.equal(r.status, 403, `Host "${h}"`);
    assert.equal(JSON.parse(r.text).error.code, 'bad_host');
  }
  await n.close();
  removeDir(dir);
});

test('the loopback listener and the app start the network side only through the switch, and nothing else listens beyond this computer', () => {
  const src = resolve(fileURLToPath(new URL('../src', import.meta.url)));
  const server = readFileSync(join(src, 'server.ts'), 'utf8');
  const desktop = readFileSync(join(src, '../../desktop/src/main.ts'), 'utf8');
  const netSrc = readFileSync(join(src, 'network.ts'), 'utf8');
  for (const text of [server, desktop]) {
    assert.match(text, /createHubControl\(\{/);
    assert.match(text, /hubControl\.startFromFile\(\)/);
  }
  assert.match(netSrc, /startFromFile: \(\) => serial\(\(\) => up\(readHubSwitch\(o\.dir\)\)\)/, 'at launch the listener starts only from what the switch file says');
  for (const [name, text] of [['server.ts', server], ['desktop main.ts', desktop]])
    assert.ok(!/listen\([^)]*'0\.0\.0\.0'|listen\([^)]*'::'/.test(text), `${name} never binds beyond loopback itself`);
  assert.match(server, /listen\(port, '127\.0\.0\.1'/);
  assert.match(readFileSync(join(src, 'network.ts'), 'utf8'), /createSecureServer\(creds, o\.handler \?\? createNetworkHandler/, 'the network listener is made with the TLS-only helper');
});

test('idle connections cannot fill the listener: one address is capped, and a handshake that never finishes is dropped', async () => {
  const dir = temp();
  const secrets = createPlainSecretStore(dir);
  const n = (await startNetworkListener({ settings: ON, secrets, bind: '127.0.0.1', hosts: HOSTS }))!;
  const socks = await Promise.all(Array.from({ length: MAX_CONNECTIONS_PER_ADDRESS + 6 }, () => new Promise<{ closed: boolean; s: ReturnType<typeof connect> }>((res) => {
    const s = connect(n.port, '127.0.0.1'); const o = { closed: false, s }; s.on('close', () => { o.closed = true; }); s.on('error', () => {}); s.on('connect', () => res(o)); s.on('error', () => res(o));
  })));
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(socks.filter((x) => x.closed).length >= 6, true, 'the connections beyond the cap are dropped at once');
  // the ones that are held and say nothing are dropped when the handshake time is up
  await new Promise((r) => setTimeout(r, HANDSHAKE_MS + 1000));
  assert.equal(socks.every((x) => x.closed), true, 'a handshake that never finishes does not hold a place');
  // and a real client is served afterwards
  const agent = pinnedAgent(secrets.get('network.cert')!);
  const r = await get(n.port, agent, { host: `127.0.0.1:${n.port}` }, '/');
  assert.ok(r.status > 0);
  agent.destroy();
  await n.close();
  removeDir(dir);
});

test('a certificate the keychain cannot open is never replaced by a new one: clients pinned the old one', () => {
  const dir = temp();
  let open = true;
  const protect: Protect = { available: () => open, encrypt: (p) => Buffer.from(p).reverse(), decrypt: (c) => Buffer.from(c).reverse().toString() };
  const secrets = createSecretStore(dir, protect);
  const first = loadOrMakeNetworkCredentials(secrets, HOSTS);
  open = false; // the keychain is locked or unavailable now
  assert.equal(secrets.get('network.cert'), null);
  assert.throws(() => loadOrMakeNetworkCredentials(secrets, HOSTS), /cannot be opened/);
  open = true;
  assert.equal(loadOrMakeNetworkCredentials(secrets, HOSTS).fingerprint, first.fingerprint, 'unlocked again: the same certificate, and nothing was lost');
  removeDir(dir);
});
