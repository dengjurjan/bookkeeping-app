// A4 of docs/PLAN-ADDENDUM.md (SEC-2): without an operating-system keychain a secret is refused, never written in plain text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync as read } from 'node:fs';
import { createPlainSecretStore, createSecretStore, type Protect } from '../src/secrets.ts';
import { removeDir } from './remove-dir.ts';

const lock: Protect = { available: () => true, encrypt: (s) => Buffer.from('E:' + s, 'utf8'), decrypt: (b) => b.toString('utf8').slice(2) };
const dir = (t: { after: (f: () => void) => void }) => { const d = mkdtempSync(join(tmpdir(), 'books-sec-')); t.after(() => removeDir(d)); return d; };
const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };

test('SEC-2: with no keychain a secret is refused and nothing is written; with one it is stored sealed', (t) => {
  const d = dir(t);
  const none = createSecretStore(d);
  assert.equal(none.protection(), 'file');
  assert.equal(code(() => none.set('ai.openai', 'sk-test-value')), 'no_keychain');
  assert.equal(none.has('ai.openai'), false);
  const off = createSecretStore(d, { ...lock, available: () => false });
  assert.equal(code(() => off.set('ai.openai', 'sk-test-value')), 'no_keychain', 'a keychain that is not available counts as none');
  const sealed = createSecretStore(d, lock);
  sealed.set('ai.openai', 'sk-test-value');
  assert.equal(sealed.get('ai.openai'), 'sk-test-value');
  assert.doesNotMatch(readFileSync(join(d, 'secrets.json'), 'utf8'), /sk-test-value/, 'the file holds only what the keychain made of it');
});

test('SEC-2: an entry an older version wrote in plain text is not given out without a keychain, and is sealed the first time a keychain reads it', (t) => {
  const d = dir(t);
  writeFileSync(join(d, 'secrets.json'), JSON.stringify({ 'mt-old': { p: 'plain', v: 'refresh-token-old' } }));
  assert.equal(createSecretStore(d).get('mt-old'), null, 'no keychain: not given out');
  const sealed = createSecretStore(d, lock);
  assert.equal(sealed.get('mt-old'), 'refresh-token-old');
  assert.doesNotMatch(read(join(d, 'secrets.json'), 'utf8'), /refresh-token-old/, 'and it is no longer plain on disk');
  assert.equal(sealed.get('mt-old'), 'refresh-token-old');
});

test('SEC-2: the plain-file store exists only under its own name, for tests and the development engine', (t) => {
  const d = dir(t);
  const plain = createPlainSecretStore(d);
  plain.set('ai.openai', 'sk-dev');
  assert.equal(plain.get('ai.openai'), 'sk-dev');
});

test('SEC-2: the desktop app never uses the plain store, and a request with no keychain stores nothing (source pins)', () => {
  const main = readFileSync(new URL('../../desktop/src/main.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(main, /createPlainSecretStore/);
  assert.match(main, /createSecretStore\(/);
  const ws = readFileSync(new URL('../src/workspace.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(ws, /createPlainSecretStore/, 'the workspace default is the refusing store');
});
