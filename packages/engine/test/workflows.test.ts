// SEC-12 / plan addendum C2, C5: the GitHub workflows stay pinned, manual and script-free. These read the workflow files as text, so a later
// edit that loosens one of them fails here before it can reach GitHub.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '.github', 'workflows');
const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));
const text = (f: string) => readFileSync(join(dir, f), 'utf8');

test('there are workflow files to check', () => assert.ok(files.length >= 2));

test('every action is pinned to a full commit, never a tag or branch', () => {
  for (const f of files) {
    for (const m of text(f).matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)) {
      assert.match(m[1], /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/, `${f}: "${m[1]}" is not pinned to a 40-character commit`);
    }
  }
});

test('every workflow starts only by hand', () => {
  for (const f of files) {
    const on = text(f).match(/^on:\s*\n((?:[ \t]+.*\n|\n)+)/m);
    assert.ok(on, `${f}: no "on:" block found`);
    const triggers = [...on![1].matchAll(/^ {2}([\w_]+):/gm)].map((m) => m[1]);
    assert.deepEqual(triggers, ['workflow_dispatch'], `${f}: must start by hand only, found ${triggers.join(', ')}`);
  }
});

test('dependencies install from the lock file with no package scripts', () => {
  for (const f of files) {
    for (const m of text(f).matchAll(/^\s*run:\s*(npm (?:ci|install)\b.*)$/gm)) {
      assert.match(m[1], /^npm ci --ignore-scripts\b/, `${f}: "${m[1]}" must be "npm ci --ignore-scripts"`);
    }
  }
});

test('the release checks known vulnerabilities in what ships (C5)', () => {
  assert.match(text('release.yml'), /npm audit --omit=dev --audit-level=low/);
});

test('workflows get read-only access unless a job asks for more', () => {
  for (const f of files) assert.match(text(f), /^permissions:\s*\n\s+contents: read/m, `${f}: top-level permissions must be contents: read`);
});

test('the release guard is its own step in the build, before the installers are made', async () => {
  const s = text('release.yml');
  const guard = s.indexOf('release-guard-cli.mjs');
  assert.ok(guard > 0, 'release.yml must run packages/desktop/release-guard-cli.mjs');
  assert.ok(guard < s.indexOf('packages/desktop/pack.mjs'), 'the guard must come before packing');
});

test('the guard command warns by default and refuses with --refuse', async () => {
  const { spawnSync } = await import('node:child_process');
  const cli = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'desktop', 'release-guard-cli.mjs');
  const env = { PATH: process.env.PATH ?? '', BOOKS_RELEASE: '1' };
  const warn = spawnSync(process.execPath, [cli], { env, encoding: 'utf8' });
  assert.equal(warn.status, 0);
  assert.match(warn.stdout, /must be signed/);
  const refuse = spawnSync(process.execPath, [cli, '--refuse'], { env, encoding: 'utf8' });
  assert.equal(refuse.status, 1);
  const quiet = spawnSync(process.execPath, [cli], { env: { PATH: env.PATH }, encoding: 'utf8' });
  assert.equal(quiet.status, 0);
  assert.match(quiet.stdout, /nothing to report/);
});
