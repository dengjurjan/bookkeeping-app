// The secret check that guards every commit. Each rule is proved to catch what it should, and to leave ordinary code alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scanText, scanFileName } from '../../../scripts/check-secrets.ts';

// These samples are assembled at run time so this file does not itself contain a literal secret.
const join = (...p: string[]) => p.join('');
const rules = (file: string, text: string) => scanText(file, text).map((f) => f.rule);

test('credential and key files are refused by name', () => {
  for (const f of ['.env', 'a/.env.production', 'cert.pem', 'x/signing.p12', 'id_rsa', 'company.books', 'company.books-wal', '.npmrc', '.claude/settings.local.json'])
    assert.equal(scanFileName(f).length, 1, f);
  for (const f of ['src/environment.ts', 'README.md', 'packages/ui/src/key.tsx']) assert.equal(scanFileName(f).length, 0, f);
});

test('keys and tokens are caught by their shape', () => {
  assert.deepEqual(rules('a.ts', join('-----BEGIN RSA ', 'PRIVATE KEY-----')), ['private key']);
  assert.deepEqual(rules('a.ts', `k = "${join('AKIA', 'ABCDEFGHIJKLMNOP')}"`), ['AWS access key id']);
  assert.deepEqual(rules('a.ts', join('ghp', '_', 'a'.repeat(36))), ['GitHub token']);
  assert.deepEqual(rules('a.ts', join('sk', '-ant-', 'a1'.repeat(20))), ['API key (sk-…)']);
  assert.deepEqual(rules('a.ts', join('postgres://admin:', 'hunter22', '@db.example.com/x')), ['URL with a password in it']);
});

test('a secret-sounding name with a literal value is caught; real tests folders are exempt', () => {
  const line = `const password = "${join('Tr0ub4dor', '&3xyz')}";`;
  assert.deepEqual(rules('packages/engine/src/x.ts', line), ['literal value for “password”']);
  assert.deepEqual(rules('packages/ui/src/x.tsx', `{ apiKey: '${join('abcd', '1234efgh')}' }`), ['literal value for “apiKey”']);
  assert.deepEqual(rules('packages/engine/test/x.test.ts', line), []);
  // a key shape is caught even inside tests
  assert.deepEqual(rules('packages/engine/test/x.test.ts', join('ghp', '_', 'a'.repeat(36))), ['GitHub token']);
});

test('ordinary code is left alone', () => {
  for (const ok of [
    'const token = randomBytes(32).toString("hex");',
    'password: z.string().min(1)',
    "<input type=\"password\" autoComplete=\"new-password\" />",
    "live.encrypted ? 'Change password' : 'Encrypt this file'",
    "log(r.changed ? 'password_changed' : 'encryption_enabled')",
    "const secret = process.env.SECRET;",
    "password: ''",
    "label: 'Password'",
  ]) assert.deepEqual(rules('packages/ui/src/x.tsx', ok), [], ok);
});

test('a line marked secret-scan:allow passes', () => {
  assert.deepEqual(rules('docs.md', `password = "${join('exampl', 'e-value')}" // secret-scan:allow`), []);
});
