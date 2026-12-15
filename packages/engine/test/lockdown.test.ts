// A7 of docs/PLAN-ADDENDUM.md (SEC-9): a packaged program ignores development overrides; the AI stand-in address must be encrypted or local.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acceptableServiceUrl, scrubOverrides, DEVELOPMENT_OVERRIDES } from '../src/lockdown.ts';
import { createApp } from '../src/server.ts';
import { createWorkspace } from '../src/workspace.ts';

test('scrubOverrides removes every development override and leaves the rest', () => {
  const env: Record<string, string | undefined> = { BOOKS_OCR_BIN: '/tmp/x', BOOKS_ANTHROPIC_URL: 'http://evil', BOOKS_DATA_DIR: '/tmp/d', BOOKS_NO_AI: '1', PATH: '/usr/bin' };
  assert.deepEqual(scrubOverrides(env).sort(), ['BOOKS_ANTHROPIC_URL', 'BOOKS_DATA_DIR', 'BOOKS_OCR_BIN']);
  assert.deepEqual(env, { BOOKS_NO_AI: '1', PATH: '/usr/bin' });
});

test('every BOOKS_ variable the engine and the shell read is either scrubbed or deliberately kept (a new one fails here until it is decided)', () => {
  const kept = new Set(['BOOKS_NO_AI']);
  const seen = new Set<string>();
  for (const dir of ['../src/', '../../desktop/src/']) for (const f of readdirSync(new URL(dir, import.meta.url))) {
    if (!f.endsWith('.ts')) continue;
    for (const m of readFileSync(new URL(dir + f, import.meta.url), 'utf8').matchAll(/process\.env\.(BOOKS_[A-Z_]+)/g)) seen.add(m[1]);
  }
  for (const name of seen) assert.ok(kept.has(name) || (DEVELOPMENT_OVERRIDES as readonly string[]).includes(name), `${name} is read by the program but neither scrubbed nor kept`);
});

test('the AI service stand-in must be https, or http on this computer, with no login in the address', () => {
  assert.equal(acceptableServiceUrl('https://api.example.com'), true);
  assert.equal(acceptableServiceUrl('http://127.0.0.1:8080'), true);
  assert.equal(acceptableServiceUrl('http://localhost:9'), true);
  assert.equal(acceptableServiceUrl('http://evil.example.com'), false);
  assert.equal(acceptableServiceUrl('http://127.0.0.1.evil.com'), false);
  assert.equal(acceptableServiceUrl('https://user:pw@api.example.com'), false);
  assert.equal(acceptableServiceUrl('ftp://127.0.0.1'), false);
  assert.equal(acceptableServiceUrl('not a url'), false);
});

test('createApp refuses to serve the loopback side without a secret, unless the test flag says so', () => {
  const ws = createWorkspace({ dataDir: mkdtempSync(join(tmpdir(), 'books-lock-')) });
  assert.throws(() => createApp(ws), /secret/);
  assert.throws(() => createApp(ws, {}), /secret/);
  assert.doesNotThrow(() => createApp(ws, { secret: 's'.repeat(64) }));
});
