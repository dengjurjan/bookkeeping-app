// The development certificate: made once into a folder only this user can read, found again, renewed before it runs out, and the commands
// that trust it touch that one certificate and nothing else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeDir } from './remove-dir.ts';
import { devCertPaths, loadDevCredentials, makeDevCredentials, trustCommands, DEV_CERT_NAME } from '../src/dev-cert.ts';
import { makeCertificate } from '../src/tls.ts';

test('the development certificate is made once, kept private, and found again', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'books-devcert-'));
  t.after(() => removeDir(root));
  assert.equal(loadDevCredentials(root), null, 'nothing yet');
  const made = makeDevCredentials(root);
  const p = devCertPaths(root);
  if (process.platform !== 'win32') {
    assert.equal(statSync(p.key).mode & 0o777, 0o600, 'only this user can read the key');
    assert.equal(statSync(p.dir).mode & 0o777, 0o700);
  }
  const found = loadDevCredentials(root);
  assert.equal(found?.fingerprint, made.fingerprint);
  assert.equal(found?.key, made.key);
});

test('a development certificate about to run out is not used again', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'books-devcert-'));
  t.after(() => removeDir(root));
  makeDevCredentials(root);
  const p = devCertPaths(root);
  const soon = makeCertificate({ years: 10 / 365.25, commonName: 'x', hosts: ['localhost'] }); // ten days left
  writeFileSync(p.cert, soon.cert); writeFileSync(p.key, soon.key);
  assert.equal(loadDevCredentials(root), null, 'less than 30 days left: make a new one');
  writeFileSync(p.cert, 'not a certificate');
  assert.equal(loadDevCredentials(root), null, 'a damaged file is treated as missing, never as a crash');
  assert.match(readFileSync(p.key, 'utf8'), /PRIVATE KEY/);
});

test('trusting the certificate touches only that certificate, for this user, on Mac and Windows', () => {
  const mac = trustCommands('darwin', '/x/dev.cert.pem')!;
  assert.deepEqual(mac.add.map((c) => c.cmd), ['security']);
  assert.ok(mac.add[0]!.args.includes('add-trusted-cert') && mac.add[0]!.args.includes('/x/dev.cert.pem'));
  assert.ok(!mac.add.flatMap((c) => c.args).includes('-d'), 'never the whole system, only this user');
  assert.ok(mac.remove.some((c) => c.args.includes(DEV_CERT_NAME)));
  const win = trustCommands('win32', 'C:\\x\\dev.cert.pem')!;
  assert.deepEqual(win.add[0]!.args.slice(0, 3), ['-user', '-addstore', 'Root']);
  assert.deepEqual(win.remove[0]!.args, ['-user', '-delstore', 'Root', DEV_CERT_NAME]);
  assert.equal(trustCommands('linux', '/x'), null, 'there is no single way on Linux, so the person is told what to do');
});
