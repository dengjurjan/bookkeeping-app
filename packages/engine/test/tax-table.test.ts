// The Tax Table, row by row, for 2025 (Instructions for Form 1040 (2025), Catalog Number 24811V) and 2026 (the early release draft of the 2026
// instructions posted 11/24/2026): 2,062 rows for each of four filing statuses; the calculation must give the printed tax at the first, the last and the
// middle of every band. This is what verified the "brackets" section of the 2025 pack and the way the table is worked out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { taxOn } from '../src/tax-calc/calc.ts';
import { D } from '../src/tax-calc/decimal.ts';
import { PACKS } from '../src/tax-calc/packs.ts';

const load = (y: number) => JSON.parse(readFileSync(new URL(`./fixtures/tax-table-${y}.json`, import.meta.url), 'utf8')) as { rows: number[][] };

for (const year of [2025, 2026]) {
  test(`every printed row of the ${year} Tax Table is what the calculation gives`, () => {
    const fx = load(year);
    assert.equal(fx.rows.length, 2062);
    const bad: string[] = [];
    for (const [lo, hi, single, mfj, mfs, hoh] of fx.rows) {
      for (const probe of [lo, hi - 1, (lo + hi) / 2]) {
        for (const [st, printed] of [['single', single], ['mfj', mfj], ['mfs', mfs], ['hoh', hoh]] as const) {
          const got = taxOn(D(String(probe)), st, PACKS[year]);
          if (!got.eq(D(printed))) bad.push(`${st} ${lo}-${hi} at ${probe}: printed ${printed}, got ${got}`);
        }
      }
    }
    assert.deepEqual(bad.slice(0, 5), []);
  });
}

test('at $100,000 and above the rate schedule is used, as the instructions say', () => {
  assert.equal(taxOn(D('100000'), 'single', PACKS[2025]).toString(), '16914'); // 5,578.50 + 22% x (100,000 - 48,475)
});
