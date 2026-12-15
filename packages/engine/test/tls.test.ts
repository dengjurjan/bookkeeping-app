// The certificates and servers that carry everything the engine says. These tests make real certificates and shake real hands:
// the certificate says what it should, a client trusts exactly the one it was given, and nothing that is not TLS gets an answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { makeCertificate, makeLoopbackCertificate, createSecureServer, pinnedAgent, fingerprintOf, isSecure, judgeEngineCertificate, certificateSerial } from '../src/tls.ts';

const handler = (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => { res.end(isSecure(req) ? 'secure' : 'plain'); };
const listen = (server: import('node:https').Server) => new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
const get = (port: number, agent: import('node:https').Agent, host = '127.0.0.1', opts: Record<string, unknown> = {}) => new Promise<string>((resolve, reject) => {
  const r = httpsRequest({ host, port, path: '/', agent, ...opts }, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve(d)); });
  r.on('error', reject); r.end();
});

test('a certificate says what it should: its names, its lifetime, and that it is not a certificate authority', () => {
  const c = makeCertificate({ years: 5, commonName: 'Test server', hosts: ['127.0.0.1', 'books.local', '::1'] });
  const x = new X509Certificate(c.cert);
  assert.match(x.subjectAltName ?? '', /DNS:books\.local/);
  assert.match(x.subjectAltName ?? '', /IP Address:127\.0\.0\.1/);
  assert.equal(x.ca, false, 'it cannot vouch for any other address');
  assert.equal(x.checkIP('127.0.0.1'), '127.0.0.1');
  assert.equal(x.checkIP('10.0.0.1'), undefined);
  const days = (new Date(x.validTo).getTime() - Date.now()) / 86400_000;
  assert.ok(days > 5 * 365 && days < 5 * 366 + 1, `lasts 5 years, not ${days} days`);
  assert.ok(new Date(x.validFrom).getTime() <= Date.now(), 'valid from a moment ago, so a slow clock still accepts it');
  assert.equal(c.fingerprint, fingerprintOf(c.cert));
  assert.match(c.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(x.verify(x.publicKey), true, 'signed by its own key');
  assert.ok(c.expires.getTime() > Date.now());
  assert.notEqual(makeCertificate({ years: 1, commonName: 'x', hosts: ['127.0.0.1'] }).fingerprint, c.fingerprint, 'every certificate is its own');
});

test('a certificate is refused when it asks for nothing sensible', () => {
  assert.throws(() => makeCertificate({ years: 0, commonName: 'x', hosts: ['127.0.0.1'] }));
  assert.throws(() => makeCertificate({ years: 11, commonName: 'x', hosts: ['127.0.0.1'] }));
  assert.throws(() => makeCertificate({ years: 1, commonName: 'x', hosts: [] }));
});

test('a client trusts exactly the certificate it was given, and the engine sees the request arrive over TLS', async (t) => {
  const c = makeLoopbackCertificate();
  const server = createSecureServer(c, handler);
  const port = await listen(server);
  t.after(() => { server.close(); server.closeAllConnections(); });
  assert.equal(await get(port, pinnedAgent(c.cert)), 'secure');
  const other = makeLoopbackCertificate();
  await assert.rejects(get(port, pinnedAgent(other.cert)), 'another certificate for the same address is refused');
});

test('a certificate for another address is refused even when it is the right one', async (t) => {
  const c = makeCertificate({ years: 1, commonName: 'x', hosts: ['books.example'] });
  const server = createSecureServer(c, handler);
  const port = await listen(server);
  t.after(() => { server.close(); server.closeAllConnections(); });
  await assert.rejects(get(port, pinnedAgent(c.cert)), /altnames|Hostname|IP/i);
});

test('nothing that is not TLS gets an answer, and nothing older than TLS 1.2 is accepted', async (t) => {
  const c = makeLoopbackCertificate();
  const server = createSecureServer(c, handler);
  const port = await listen(server);
  t.after(() => { server.close(); server.closeAllConnections(); });
  // plain HTTP to the TLS port: no answer, the connection just ends
  await assert.rejects(new Promise((resolve, reject) => { const r = httpRequest({ host: '127.0.0.1', port, path: '/' }, resolve); r.on('error', reject); r.end(); }));
  // raw bytes that are not a TLS hello
  const raw = await new Promise<string>((resolve) => { const s = connect(port, '127.0.0.1', () => s.write('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n')); let d = ''; s.on('data', (x) => (d += x)); s.on('close', () => resolve(d)); s.on('error', () => resolve(d)); });
  assert.doesNotMatch(raw, /HTTP\/1\.1 200|plain|secure/);
  // an old protocol is refused
  await assert.rejects(get(port, pinnedAgent(c.cert), '127.0.0.1', { maxVersion: 'TLSv1.1', minVersion: 'TLSv1' }));
});

test('isSecure is false for a request that did not arrive over TLS', () => {
  assert.equal(isSecure({ socket: {} } as never), false);
  assert.equal(isSecure({ socket: { encrypted: true } } as never), true);
});

test('the engine refuses a request that did not arrive over TLS, whatever server was made around it', async (t) => {
  const { createServer: createPlain } = await import('node:http');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createWorkspace } = await import('../src/workspace.ts');
  const { createApp } = await import('../src/server.ts');
  const { removeDir } = await import('./remove-dir.ts');
  const dir = mkdtempSync(join(tmpdir(), 'books-plain-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Plain Co' });
  const server = createPlain(createApp(ws, { withoutSecret: true })); // someone wires the engine to a plain server by mistake
  const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
  t.after(() => { server.close(); server.closeAllConnections(); ws.close(); removeDir(dir); });
  const status = (path: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const r = httpRequest({ host: '127.0.0.1', port, path }, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve({ status: res.statusCode ?? 0, body: d })); });
    r.on('error', reject); r.end();
  });
  for (const path of ['/api/session', '/api/accounts', '/', '/api/audit']) {
    const r = await status(path);
    assert.notEqual(r.status, 200, `${path} answered in the clear`);
    assert.doesNotMatch(r.body, /"user"|"accounts"|Plain Co/, `${path} leaked something in the clear`);
  }
});

test('no part of the program makes a plain HTTP server for the engine', async () => {
  const { readFileSync } = await import('node:fs');
  const { join, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const here = dirname(fileURLToPath(import.meta.url));
  for (const f of ['../src/server.ts', '../../desktop/src/main.ts']) {
    const src = readFileSync(join(here, f), 'utf8');
    assert.doesNotMatch(src, /import \{[^}]*\bcreateServer\b[^}]*\} from 'node:http'/, `${f} must not import createServer from node:http`);
    assert.doesNotMatch(src, /Engine listening on http:/, `${f} must not announce a plain http address`);
    assert.doesNotMatch(src, /origin = `http:/, `${f} must not use an http origin`);
  }
});

test('the window accepts only the engine\'s own certificate for the engine\'s address, and has no opinion about anything else', () => {
  const mine = makeLoopbackCertificate();
  const impostor = makeLoopbackCertificate();
  assert.equal(judgeEngineCertificate('127.0.0.1', mine.cert, mine.fingerprint), 'accept');
  assert.equal(judgeEngineCertificate('127.0.0.1', impostor.cert, mine.fingerprint), 'refuse', 'another certificate for the same address, however valid');
  assert.equal(judgeEngineCertificate('127.0.0.1', mine.cert, ''), 'refuse', 'before the engine has made one, nothing is accepted');
  assert.equal(judgeEngineCertificate('127.0.0.1', 'garbage', mine.fingerprint), 'refuse', 'an unreadable certificate is refused, never a crash');
  assert.equal(judgeEngineCertificate('example.com', mine.cert, mine.fingerprint), 'default', 'other addresses are judged as usual');
  assert.equal(judgeEngineCertificate('localhost', mine.cert, mine.fingerprint), 'default');
});

test('a certificate is readable whatever random bytes its serial number starts with', () => {
  // Every first byte, and the ones that used to break: 00 00 (a redundant zero in the written number), 00 7f, 00 80, ff ff.
  const firsts = [0x00, 0x01, 0x3f, 0x40, 0x7f, 0x80, 0xc0, 0xff];
  for (const first of firsts) for (const second of [0x00, 0x7f, 0x80, 0xff]) {
    const source = Buffer.alloc(16, 0xab); source[0] = first; source[1] = second;
    const serial = certificateSerial(source);
    assert.equal(serial.length, 32);
    const top = parseInt(serial.slice(0, 2), 16);
    assert.ok(top >= 0x40 && top <= 0x7f, `first byte ${top.toString(16)} must be positive with no padding`);
    const c = makeCertificate({ years: 1, commonName: 'serial test', hosts: ['127.0.0.1'], bits: 1024, serialSource: source });
    assert.equal(new X509Certificate(c.cert).serialNumber.toLowerCase(), serial.toLowerCase(), `serial for first bytes ${first.toString(16)} ${second.toString(16)}`);
  }
});

test('a serial number needs exactly 16 bytes', () => {
  assert.throws(() => certificateSerial(Buffer.alloc(15)), /16 bytes/);
});
