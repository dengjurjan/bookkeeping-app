// SEC-19 / plan addendum D4: a rewritten shell.json must not be able to repoint a client computer at another server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkHub, sealHub, type HubTarget } from '../src/shell-seal.ts';
import type { SecretStore } from '../src/secrets.ts';

const memory = (): SecretStore => {
  const m = new Map<string, string>();
  return { get: (n) => m.get(n) ?? null, set: (n, v) => { m.set(n, v); }, delete: (n) => { m.delete(n); }, has: (n) => m.has(n), protection: () => 'keychain' };
};
const hub: HubTarget = { host: 'books-server.local', port: 4443, fingerprint: 'ab12cd34ef', deviceId: 'dev-1' };

test('a pairing signed when it was made verifies', () => {
  const s = memory();
  assert.equal(checkHub(s, hub, sealHub(s, hub)), 'ok');
});

test('changing any one of host, port, certificate or device makes the signature fail', () => {
  const s = memory();
  const seal = sealHub(s, hub);
  for (const changed of [{ ...hub, host: 'attacker.example' }, { ...hub, port: 4444 }, { ...hub, fingerprint: 'ffffffffff' }, { ...hub, deviceId: 'dev-2' }])
    assert.equal(checkHub(s, changed, seal), 'tampered', JSON.stringify(changed));
});

test('values cannot be shifted from one field into the next', () => {
  const s = memory();
  const seal = sealHub(s, { host: 'a', port: 1, fingerprint: 'bc', deviceId: 'd' });
  assert.equal(checkHub(s, { host: 'ab', port: 1, fingerprint: 'c', deviceId: 'd' }, seal), 'tampered');
});

test('a signature made with another key, a malformed one, or one whose key is gone is tampered; none at all is unsigned', () => {
  const s = memory();
  const seal = sealHub(s, hub);
  assert.equal(checkHub(memory(), hub, seal), 'tampered', 'the key is gone: it cannot be told from a rewrite');
  const other = memory(); sealHub(other, hub);
  assert.equal(checkHub(other, hub, seal), 'tampered', 'signed with a different key');
  for (const bad of ['zz', 'ab'.repeat(32).toUpperCase(), 12, {}, 'ab'.repeat(31)]) assert.equal(checkHub(s, hub, bad), 'tampered', String(bad));
  assert.equal(checkHub(s, hub, undefined), 'unsigned');
  assert.equal(checkHub(s, hub, ''), 'unsigned');
});

test('SEC-19: the desktop signs a pairing when it is saved, checks it when it is read, and removes the signature with the pairing', () => {
  const main = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../desktop/src/main.ts'), 'utf8');
  assert.match(main, /hubSeal: sealHub\(store, hub\)/);
  assert.match(main, /checkHub\(store, h, shellNow\.hubSeal\)/);
  assert.match(main, /verdict === 'tampered'[^]*return null/);
  assert.match(main, /dropShell\('hub', 'hubSeal', 'mode'\)/);
  assert.doesNotMatch(main, /const h = readShell\(\)\.hub; const credential/, 'the link must not be read from shell.json without the check');
});
