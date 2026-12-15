// The client side of the network link: it trusts exactly the certificate it was given, checks it before sending anything, never falls back,
// and tells a wrong server, an expired certificate, a plain-HTTP answer and an old TLS version apart. Also certificate renewal at the server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createPlainServer, type Server as PlainServer } from 'node:http';
import { createServer as createTlsServer, type TLSSocket } from 'node:tls';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace } from '../src/workspace.ts';
import { createApp } from '../src/server.ts';
import { createHub, CERT_WARN_DAYS } from '../src/hub.ts';
import { createPlainSecretStore, createSecretStore } from '../src/secrets.ts';
import { startNetworkListener, type NetworkListener } from '../src/network.ts';
import { makeCertificate, fingerprintOf } from '../src/tls.ts';
import { createHubClient, HubConnectError, judgeServerCertificate, normalizeFingerprint } from '../src/hub-client.ts';
import { removeDir } from './remove-dir.ts';

const PW = 'a long enough passphrase 1';
const mine = makeCertificate({ years: 1, commonName: 'Impostor', hosts: ['127.0.0.1'] });
const portOf = (s: { address(): unknown }) => (s.address() as AddressInfo).port;
const failure = async (p: Promise<unknown>) => { try { await p; } catch (e) { return e as HubConnectError; } return null; };
const settle = () => new Promise((r) => setTimeout(r, 150));

/** A TLS server that is not ours, with a certificate of its choosing, which records every byte a client sends after the handshake. */
async function impostor(cert: { key: string; cert: string }, o: { reply?: string; tls?: Record<string, unknown> } = {}) {
  const received: Buffer[] = [];
  const server = createTlsServer({ key: cert.key, cert: cert.cert, ...o.tls }, (s: TLSSocket) => {
    s.on('data', (d: Buffer) => { received.push(d); if (o.reply) s.end(o.reply); });
    s.on('error', () => {});
  });
  server.on('tlsClientError', () => {});
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { port: portOf(server), got: () => Buffer.concat(received).toString('latin1'), close: () => server.close() };
}

async function hubWorld() {
  const dir = mkdtempSync(join(tmpdir(), 'books-hubclient-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Client Co' });
  const svc = ws.service!;
  svc.as('user-owner', () => { svc.setPassword('user-owner', { newPassword: PW }); svc.setAutoSignIn(null); svc.createUser({ username: 'bea', role: 'bookkeeper', password: PW }); });
  const hub = createHub({ dir: join(dir, 'private') });
  const secrets = createPlainSecretStore(join(dir, 'private'));
  const net: NetworkListener = (await startNetworkListener({
    settings: { enabled: true, port: 0 }, secrets, bind: '127.0.0.1', hosts: ['127.0.0.1'],
    handler: createApp(ws, { hub, channel: 'network', allowedHosts: () => ['127.0.0.1', 'localhost'] }), prepare: () => ws.setHubMode(true),
    onState: (r) => hub.setRunning(!!r, r?.fingerprint, r ?? undefined),
  }))!;
  // the owner's side: the server's own window, on its loopback listener
  const loop = createHttpsServer({ key: mine.key, cert: mine.cert }, createApp(ws, { withoutSecret: true, hub }));
  await new Promise<void>((r) => loop.listen(0, '127.0.0.1', r));
  return {
    dir, ws, svc, hub, net, port: net.port, loop,
    ownerCall: async (method: string, path: string, token?: string, body?: unknown) => {
      // the loopback server above uses its own throwaway certificate; talk to it with that one trusted
      const { request } = await import('node:https');
      return new Promise<{ status: number; json: any }>((resolve, reject) => {
        const r = request({ host: '127.0.0.1', port: portOf(loop), path, method, ca: mine.cert, servername: '', headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) } }, (res) => {
          let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => { let json: any = null; try { json = JSON.parse(d); } catch { /* none */ } resolve({ status: res.statusCode!, json }); });
        });
        r.on('error', reject); r.end(body ? JSON.stringify(body) : undefined);
      });
    },
    done: async () => { loop.close(); await net.close(); ws.close(); removeDir(dir); },
  };
}

test('a client joins and talks to the server it pinned, whichever name it uses to reach it', async () => {
  const w = await hubWorld();
  const owner = (await w.ownerCall('POST', '/api/session/login', undefined, { username: 'owner', password: PW })).json.token;
  const { code, fingerprint } = (await w.ownerCall('POST', '/api/devices/join-code', owner)).json;
  assert.equal(fingerprint, w.net.fingerprint);
  // typed with colons and capitals, as a person would copy it
  const shown = fingerprint.toUpperCase().match(/../g)!.join(':');
  const client = createHubClient({ host: 'localhost', port: w.port, fingerprint: shown });
  const joined = await client.join(code, 'Bea laptop');
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  const credential = (joined.body as any).credential as string;
  const paired = createHubClient({ host: '127.0.0.1', port: w.port, fingerprint }, { credential });
  assert.equal((await paired.ping()).status, 200);
  assert.equal((await createHubClient({ host: '127.0.0.1', port: w.port, fingerprint }).ping()).status, 401, 'no credential, no answer');
  const login = await paired.request('POST', '/api/session/login', { body: { username: 'bea', password: PW } });
  assert.equal(login.status, 200);
  const accounts = await paired.request('GET', '/api/accounts', { token: (login.body as any).token });
  assert.equal(accounts.status, 200);
  client.close(); paired.close();
  await w.done();
});

test('a different server is refused before anything is sent: the code, the credential and the password never reach it', async () => {
  const w = await hubWorld();
  const fake = await impostor(mine, { reply: 'HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}' });
  const client = createHubClient({ host: '127.0.0.1', port: fake.port, fingerprint: w.net.fingerprint }, { credential: 'SECRET-CREDENTIAL-'.padEnd(43, 'x') });
  const e = await failure(client.join('ABCDE-FGHJK', 'Bea laptop'));
  assert.equal(e?.code, 'certificate_changed');
  const e2 = await failure(client.request('POST', '/api/session/login', { token: 'SECRET-TOKEN', body: { username: 'bea', password: 'SECRET-PASSWORD' } }));
  assert.equal(e2?.code, 'certificate_changed');
  await settle();
  assert.equal(fake.got(), '', 'not one byte of any request reached the impostor');
  fake.close(); client.close();
  await w.done();
});

test('even a server the client was tricked into trusting (its fingerprint came from auto-find) never sees the code, and cannot use what it saw', async () => {
  const w = await hubWorld();
  const owner = (await w.ownerCall('POST', '/api/session/login', undefined, { username: 'owner', password: PW })).json.token;
  const { code } = (await w.ownerCall('POST', '/api/devices/join-code', owner)).json;
  // an impostor announces itself, and the client pins what it announced: the impostor's own certificate
  const fake = await impostor(mine, { reply: 'HTTP/1.1 403 Forbidden\r\ncontent-length: 2\r\ncontent-type: application/json\r\n\r\n{}' });
  const toFake = createHubClient({ host: '127.0.0.1', port: fake.port, fingerprint: mine.fingerprint });
  assert.equal((await toFake.join(code, 'Bea laptop')).status, 403);
  await settle();
  const seen = fake.got();
  assert.ok(seen.includes('/api/hub/join'), 'it did receive a join request');
  assert.ok(!seen.toUpperCase().includes(code.replace('-', '')) && !seen.toUpperCase().includes(code), 'but not the code');
  // what it saw, sent on to the real server, is refused: the proof is tied to the impostor\'s certificate
  const body = JSON.parse(seen.slice(seen.indexOf('{')));
  const real = createHubClient({ host: '127.0.0.1', port: w.port, fingerprint: w.net.fingerprint });
  const relayed = await real.request('POST', '/api/hub/join', { body });
  assert.equal(relayed.status, 403);
  assert.equal(w.hub.list().length, 0, 'no computer was added');
  // the code is still good for the person who has it
  assert.equal((await createHubClient({ host: '127.0.0.1', port: w.port, fingerprint: w.net.fingerprint }).join(code, 'Bea laptop')).status, 200);
  fake.close(); toFake.close(); real.close();
  await w.done();
});

test('a server that answers in plain HTTP is refused, and nothing is sent to it', async () => {
  const seen: string[] = [];
  const plain: PlainServer = createPlainServer((req, res) => { seen.push(JSON.stringify(req.headers)); res.end('{}'); });
  plain.on('connection', (s) => s.on('data', (d) => seen.push(d.toString('latin1'))));
  await new Promise<void>((r) => plain.listen(0, '127.0.0.1', r));
  const client = createHubClient({ host: '127.0.0.1', port: portOf(plain), fingerprint: 'a'.repeat(64) }, { credential: 'SECRET-CREDENTIAL-'.padEnd(43, 'x') });
  const e = await failure(client.join('ABCDE-FGHJK', 'x'));
  assert.equal(e?.code, 'not_tls');
  await settle();
  assert.ok(!seen.join('').includes('SECRET-CREDENTIAL') && !seen.join('').includes('ABCDE'), 'no request, no code, no credential in the clear');
  plain.close(); client.close();
});

test('a server whose certificate has expired, or is not valid yet, is refused with the reason, and nothing is sent', async () => {
  const old = makeCertificate({ years: 1, commonName: 'Old', hosts: ['127.0.0.1'], from: new Date(Date.now() - 3 * 365 * 24 * 3600_000) });
  const early = makeCertificate({ years: 1, commonName: 'Early', hosts: ['127.0.0.1'], from: new Date(Date.now() + 3 * 24 * 3600_000) });
  for (const [cert, code] of [[old, 'certificate_expired'], [early, 'certificate_not_yet_valid']] as const) {
    const s = await impostor(cert);
    const client = createHubClient({ host: '127.0.0.1', port: s.port, fingerprint: cert.fingerprint }, { credential: 'SECRET-CREDENTIAL-'.padEnd(43, 'x') });
    assert.equal((await failure(client.ping()))?.code, code);
    await settle();
    assert.equal(s.got(), '');
    s.close(); client.close();
  }
});

test('TLS older than 1.2 is refused', async () => {
  const s = await impostor(mine, { tls: { minVersion: 'TLSv1', maxVersion: 'TLSv1.1', ciphers: 'DEFAULT:@SECLEVEL=0' } });
  const e = await failure(createHubClient({ host: '127.0.0.1', port: s.port, fingerprint: mine.fingerprint }).ping());
  assert.ok(e instanceof HubConnectError && ['tls_version', 'not_tls', 'unreachable'].includes(e.code), `refused, got ${e?.code}`);
  assert.notEqual(e?.code, undefined);
  assert.equal(s.got(), '');
  s.close();
});

test('a redirect is handed back as it is and never followed', async () => {
  const hits: string[] = [];
  const evil = createPlainServer((req, res) => { hits.push(req.url ?? ''); res.end('{}'); });
  await new Promise<void>((r) => evil.listen(0, '127.0.0.1', r));
  const s = createHttpsServer({ key: mine.key, cert: mine.cert }, (_req, res) => { res.writeHead(302, { location: `http://127.0.0.1:${portOf(evil)}/steal` }); res.end(); });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const client = createHubClient({ host: '127.0.0.1', port: portOf(s), fingerprint: mine.fingerprint }, { credential: 'x'.repeat(43) });
  const r = await client.request('GET', '/api/session');
  assert.equal(r.status, 302);
  await settle();
  assert.deepEqual(hits, [], 'the redirect target was never contacted');
  s.close(); evil.close(); client.close();
});

test('a server that is not there is reported as unreachable; bad pins and paths are refused up front', async () => {
  const s = createPlainServer(); await new Promise<void>((r) => s.listen(0, '127.0.0.1', r)); const port = portOf(s); s.close();
  assert.equal((await failure(createHubClient({ host: '127.0.0.1', port, fingerprint: 'b'.repeat(64) }).ping()))?.code, 'unreachable');
  assert.throws(() => createHubClient({ host: '127.0.0.1', port: 4443, fingerprint: 'short' }));
  assert.throws(() => createHubClient({ host: '127.0.0.1', port: 0, fingerprint: 'b'.repeat(64) }));
  await assert.rejects(createHubClient({ host: '127.0.0.1', port: 4443, fingerprint: 'b'.repeat(64) }).request('GET', 'http://evil.example/'), /Only \/api\//);
  assert.equal(normalizeFingerprint('AB:cd ' + 'e'.repeat(60)), 'abcd' + 'e'.repeat(60));
  assert.equal(normalizeFingerprint('zz'.repeat(32)), null);
});

test('judging a certificate: only the pinned one, only while it is valid', () => {
  const c = makeCertificate({ years: 1, commonName: 'x', hosts: ['127.0.0.1'] });
  const der = Buffer.from(c.cert.replace(/-----[A-Z ]+-----|\s/g, ''), 'base64');
  assert.equal(judgeServerCertificate(der, c.fingerprint, Date.now()), null);
  assert.equal(judgeServerCertificate(der, c.fingerprint.toUpperCase().match(/../g)!.join(':'), Date.now()), null);
  assert.equal(judgeServerCertificate(der, 'c'.repeat(64), Date.now())?.code, 'certificate_changed');
  assert.equal(judgeServerCertificate(der, '', Date.now())?.code, 'certificate_changed');
  assert.equal(judgeServerCertificate(Buffer.from('not a certificate'), c.fingerprint, Date.now())?.code, 'certificate_changed');
  assert.equal(judgeServerCertificate(der, c.fingerprint, Date.now() + 2 * 365 * 24 * 3600_000)?.code, 'certificate_expired');
  assert.equal(judgeServerCertificate(der, c.fingerprint, Date.now() - 3 * 24 * 3600_000)?.code, 'certificate_not_yet_valid');
  assert.equal(fingerprintOf(c.cert), c.fingerprint);
});

test('renewing the certificate at the server: a new fingerprint, every computer must join again, and only the owner at the server can do it', async () => {
  const w = await hubWorld();
  const owner = (await w.ownerCall('POST', '/api/session/login', undefined, { username: 'owner', password: PW })).json.token;
  const bea = (await w.ownerCall('POST', '/api/session/login', undefined, { username: 'bea', password: PW })).json.token;
  const info = (await w.ownerCall('GET', '/api/devices', owner)).json;
  assert.ok(info.certificate.daysLeft > 1820 && info.certificate.daysLeft <= 1826, `about 5 years, got ${info.certificate.daysLeft}`);
  assert.equal(info.certificate.warn, false);
  const before = w.net.fingerprint;
  const { code } = (await w.ownerCall('POST', '/api/devices/join-code', owner)).json;
  const joined = await createHubClient({ host: '127.0.0.1', port: w.port, fingerprint: before }).join(code, 'Bea laptop');
  const credential = (joined.body as any).credential as string;
  assert.equal((await createHubClient({ host: '127.0.0.1', port: w.port, fingerprint: before }, { credential }).ping()).status, 200);
  // the owner only, and only at the server
  assert.equal((await w.ownerCall('POST', '/api/hub/certificate/renew', bea)).status, 403);
  assert.equal((await w.ownerCall('POST', '/api/hub/certificate/renew')).status, 401);
  const viaNetwork = await createHubClient({ host: '127.0.0.1', port: w.port, fingerprint: before }, { credential }).request('POST', '/api/hub/certificate/renew');
  assert.equal(viaNetwork.status, 403);
  assert.equal(w.net.fingerprint, before, 'those attempts changed nothing');
  // renew
  const done = await w.ownerCall('POST', '/api/hub/certificate/renew', owner);
  assert.equal(done.status, 200);
  assert.notEqual(done.json.fingerprint, before);
  assert.equal(done.json.devicesRemoved, 1);
  assert.equal(w.net.fingerprint, done.json.fingerprint);
  // the old pin no longer reaches the server, with the reason a screen can show
  const stale = await failure(createHubClient({ host: '127.0.0.1', port: w.port, fingerprint: before }, { credential }).ping());
  assert.equal(stale?.code, 'certificate_changed');
  // the new certificate is the one served; the old device is gone and must join again
  const fresh = createHubClient({ host: '127.0.0.1', port: w.port, fingerprint: done.json.fingerprint }, { credential });
  assert.equal((await fresh.ping()).status, 401);
  const code2 = (await w.ownerCall('POST', '/api/devices/join-code', owner)).json.code;
  assert.equal((await createHubClient({ host: '127.0.0.1', port: w.port, fingerprint: done.json.fingerprint }).join(code2, 'Bea laptop')).status, 200);
  // the trail
  const actions = (w.svc.as('user-owner', () => w.svc.listAudit({ limit: 100 })) as { action: string }[]).map((a) => a.action);
  assert.ok(actions.includes('certificate_renewed'));
  fresh.close();
  await w.done();
});

test('the owner is warned 90 days before the certificate ends, and when it has ended', () => {
  const dir = mkdtempSync(join(tmpdir(), 'books-certwarn-'));
  const hub = createHub({ dir });
  assert.equal(hub.certificateInfo(), null, 'nothing while the server is off');
  const day = 86_400_000;
  const on = (daysLeft: number) => hub.setRunning(true, 'ab', { expires: new Date(Date.now() + daysLeft * day + 3600_000), renew: () => ({ fingerprint: 'cd', expires: new Date(Date.now() + 5 * 365 * day) }) });
  on(400); assert.equal(hub.certificateInfo()!.warn, false);
  on(CERT_WARN_DAYS + 1); assert.equal(hub.certificateInfo()!.warn, false);
  on(CERT_WARN_DAYS); assert.equal(hub.certificateInfo()!.warn, true);
  on(5); assert.deepEqual([hub.certificateInfo()!.warn, hub.certificateInfo()!.expired], [true, false]);
  on(-2); assert.deepEqual([hub.certificateInfo()!.warn, hub.certificateInfo()!.expired], [true, true]);
  hub.renewCertificate(); assert.equal(hub.certificateInfo()!.warn, false);
  assert.equal(hub.fingerprint, 'cd');
  hub.setRunning(false);
  assert.throws(() => hub.renewCertificate(), /not running/);
  removeDir(dir);
});

test('a half-finished renewal (certificate and key that do not match) stops the server instead of starting one nobody can pin', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'books-certpair-'));
  const secrets = createPlainSecretStore(dir);
  const a = makeCertificate({ years: 5, commonName: 'a', hosts: ['127.0.0.1'] });
  const b = makeCertificate({ years: 5, commonName: 'b', hosts: ['127.0.0.1'] });
  secrets.set('network.cert', a.cert); secrets.set('network.key', b.key);
  await assert.rejects(startNetworkListener({ settings: { enabled: true, port: 0 }, secrets, bind: '127.0.0.1' }), /damaged/);
  removeDir(dir);
});
