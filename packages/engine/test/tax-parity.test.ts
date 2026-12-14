// The TypeScript tax calculation must give exactly what taxapp's Python engine gives: every amount, every warning, every explanation.
// The expected answers are recorded by scripts/tax-parity-generate.py (see its header); this test never needs Python.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { calc, type Business } from '../src/tax-calc/calc.ts';
import { rows } from '../src/tax-calc/form1040.ts';
import { D } from '../src/tax-calc/decimal.ts';

const fx = JSON.parse(readFileSync(new URL('./fixtures/tax-parity.json', import.meta.url), 'utf8')) as any;

const businessOf = (b: any): Business | undefined => b === undefined ? undefined : {
  owners: Object.fromEntries(Object.entries(b).map(([w, x]: [string, any]) => [w, { income: D(x.income), cogs: D(x.cogs), deductible: D(x.deductible) }])),
  notes: ['books note'],
};

function run(c: any) {
  const facts = { ...c.facts };
  try {
    const { lines, warnings } = calc(facts, c.year, businessOf(c.business));
    const factsForRows = { ...facts };
    return { lines: [...lines].map(([k, v]) => [k, v.value.toString(), v.how]), warnings, rows: rows(lines, factsForRows).map((r) => [r.line, r.value === null ? null : r.value.toString(), r.how, r.status]) };
  } catch (e: any) { return { error: e.message as string }; }
}

test(`${fx.cases.length} recorded scenarios match taxapp exactly (amounts, warnings and explanations)`, () => {
  for (const c of fx.cases) {
    const got = run(c);
    if (c.error !== undefined) { assert.equal((got as any).error, c.error, c.name); continue; }
    assert.deepEqual((got as any).lines, c.lines, `${c.name}: lines`);
    assert.deepEqual((got as any).warnings, c.warnings, `${c.name}: warnings`);
    assert.deepEqual((got as any).rows, c.rows, `${c.name}: Form 1040 rows`);
  }
});

test(`${fx.sweep.length} seeded random scenarios match taxapp (every amount, and a hash of every explanation)`, () => {
  for (const c of fx.sweep) {
    const got = run(c) as any;
    assert.equal(got.error, undefined, `${c.name}: ${got.error} ${JSON.stringify(c.facts)}`);
    assert.deepEqual(got.lines.map((l: string[]) => [l[0], l[1]]), c.values, `${c.name}: amounts ${JSON.stringify(c.facts)}`);
    assert.deepEqual(got.rows.map((r: any[]) => [r[0], r[1], r[3]]), c.rowValues, `${c.name}: Form 1040 rows`);
    assert.equal(got.warnings.length, c.warningCount, `${c.name}: warnings ${JSON.stringify(c.facts)}`);
    const texts = JSON.stringify([...got.lines.map((l: string[]) => [l[0], l[2]]), ...got.warnings, ...got.rows.map((r: any[]) => r[2])]);
    assert.equal(createHash('sha256').update(pyJson(texts)).digest('hex'), c.texts, `${c.name}: explanation text ${JSON.stringify(c.facts)}`);
  }
});

/** Python's json.dumps escapes non-ASCII and puts a space after commas and colons; make the same bytes from the same data. */
function pyJson(compact: string): string {
  const data = JSON.parse(compact);
  const enc = (v: unknown): string => Array.isArray(v) ? '[' + v.map(enc).join(', ') + ']' : typeof v === 'string'
    ? '"' + [...v].map((ch) => { const c = ch.codePointAt(0)!; return ch === '"' ? '\\"' : ch === '\\' ? '\\\\' : ch === '\n' ? '\\n' : c < 0x20 || c > 0x7e ? (c > 0xffff ? '\\u' + (0xd800 + ((c - 0x10000) >> 10)).toString(16) + '\\u' + (0xdc00 + ((c - 0x10000) & 0x3ff)).toString(16) : '\\u' + c.toString(16).padStart(4, '0')) : ch; }).join('') + '"'
    : JSON.stringify(v);
  return enc(data);
}
