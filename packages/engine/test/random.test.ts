// A modest random run on every test pass (the long runs are `node scripts/long-run.ts`), and the sample company.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fuzz } from './fuzz-lib.ts';
import { removeDir } from './remove-dir.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');

for (const places of [0, 1, 2, 3, 4, 5, 6]) {
  test(`random activity at ${places} decimal places keeps the books healthy and every mistake is refused by the engine`, () => {
    for (let seed = 1; seed <= 3; seed++) {
      const r = fuzz({ seed: seed * 7 + places, ops: 140, places, checkEvery: 20 });
      assert.equal(r.failure, null, `seed ${r.seed}: ${r.failure}`);
      assert.deepEqual(r.leaks, [], `a mistake only the database refused (seed ${r.seed}): ${JSON.stringify(r.leaks.slice(0, 2))}`);
      assert.ok(r.done > 40, `only ${r.done} operations were accepted`);
    }
  });
}

test('the sample company builds, passes its own health check, comes out the same every time, and is never overwritten', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-seed-'));
  t.after(() => removeDir(dir));
  const run = () => spawnSync(process.execPath, [join(root, 'scripts/seed-sample.ts'), '--dir', dir], { encoding: 'utf8' });
  const first = run();
  assert.equal(first.status, 0, first.stderr + first.stdout);
  assert.match(first.stdout, /50 of 50 OK/);
  assert.match(first.stdout, /revenue 43965, expenses 31492, net income 12473/);
  assert.ok(existsSync(join(dir, 'northwind-trading-co.books')));
  const second = run();
  assert.equal(second.status, 1);
  assert.match(second.stderr, /already exists/);
});
