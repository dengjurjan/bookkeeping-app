import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishUpdate } from '../../desktop/publish.mjs';
import { removeDir } from './remove-dir.ts';

test('publishing checks the zip against the feed and copies the feed last', () => {
  const root = mkdtempSync(join(tmpdir(), 'publish-'));
  const from = join(root, 'release'), to = join(root, 'served');
  mkdirSync(from); mkdirSync(to);
  const hash = createHash('sha512').update('zip bytes').digest('base64');
  writeFileSync(join(from, 'A-1.zip'), 'zip bytes');
  writeFileSync(join(from, 'A-1.zip.blockmap'), 'map');
  writeFileSync(join(from, 'latest-mac.yml'), `version: 1\nfiles:\n  - url: A-1.zip\n    sha512: ${hash}\n    size: 9\n`);
  assert.throws(() => publishUpdate(from, join(root, 'missing')), /Connect the share/);
  assert.deepEqual(publishUpdate(from, to), ['A-1.zip', 'A-1.zip.blockmap', 'latest-mac.yml']);
  writeFileSync(join(from, 'A-1.zip'), 'other');
  const clean = join(root, 'clean'); mkdirSync(clean);
  assert.throws(() => publishUpdate(from, clean), /does not match/);
  assert.equal(existsSync(join(clean, 'latest-mac.yml')), false);
  removeDir(root);
});
