// The tax calculation against hand-worked figures (from taxapp's own tests, each worked out on paper there), and the parameter-pack rules.
// tax-parity.test.ts separately proves the port gives exactly what the Python original gives.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calc, type Business } from '../src/tax-calc/calc.ts';
import { D } from '../src/tax-calc/decimal.ts';
import * as params from '../src/tax-calc/params.ts';
import { PACKS } from '../src/tax-calc/packs.ts';

const S = { 'taxpayer.filing_status': 'single' };
const M = { 'taxpayer.filing_status': 'mfj' };
const v = (r: ReturnType<typeof calc>, k: string) => r.lines.get(k)?.value.toString();

test('Tax Table below $100,000 and the rate formula above', () => {
  const a = calc({ ...S, 'w2.0.box1': 100000, 'w2.0.box2': 15000 }, 2025);
  assert.deepEqual([v(a, '15'), v(a, '16'), v(a, '34')], ['84250', '13455', '1545']); // band midpoint 84,275 => 13,454.50 => 13,455
  assert.equal(v(calc({ ...S, 'w2.0.box1': 150000 }, 2025), '16'), '25067');
});

test('child tax credit, its phase-out and the loss limit', () => {
  const base = { ...M, 'w2.0.box1': 150000 };
  const l0 = calc(base, 2025), l1 = calc({ ...base, 'dependents.children_under_17': 2, 'dependents.other': 1 }, 2025);
  assert.equal(v(l1, '19'), '4900');
  assert.equal(D(v(l1, '24')!).toString(), D(v(l0, '24')!).sub(D(4900)).toString());
  assert.equal(v(calc({ ...M, 'w2.0.box1': 410500, 'dependents.children_under_17': 1 }, 2025), '19'), String(2200 - 50 * 11));
  assert.equal(l0.lines.has('19'), false);
  assert.equal(v(calc({ ...S, 'w2.0.box1': 50000, 'capgain.long': -10000 }, 2025), '7'), '-3000');
});

test('a high-income joint return: itemizing, the SALT cap, extra Medicare and NIIT', () => {
  const r = calc({ ...M, 'w2.0.box1': 400000, 'w2.0.box2': 80000, 'w2.0.box5': 400000, 'w2.0.box6': 7600, 'w2.0.box17': 30000, 'salt.real_estate': 15000, '1098.0.box1': 20000, 'charity.cash': 10000, 'int.0.box1': 5000 }, 2025);
  const want: Record<string, string> = { 'Sch A': '70000', '15': '335000', '16': '66094', '8959': '1350', '25c': '1800', '8960': '190', '24': '67634', '34': '14166' };
  for (const [k, x] of Object.entries(want)) assert.ok(r.lines.get(k)!.value.eq(D(x)), `${k}: ${v(r, k)} should be ${x}`); // equal in value; the decimals shown may differ, as in Python
  assert.equal(v(calc({ ...S, 'w2.0.box1': 520000, 'w2.0.box17': 50000 }, 2025), 'Sch A'), '34000'); // 40,000 - 30% of 20,000 over the start
  assert.equal(v(calc({ ...S, 'w2.0.box1': 900000, 'w2.0.box17': 50000 }, 2025), 'Sch A'), '10000'); // the floor
});

test('mortgage interest limit', () => {
  assert.equal(v(calc({ ...M, 'w2.0.box1': 300000, '1098.0.box1': 44888.51, '1098.0.box2': 867389.12, 'mortgage.0.avg_balance': 800000 }, 2025), 'Sch A'), '42083');
  assert.equal(v(calc({ 'taxpayer.filing_status': 'mfs', 'w2.0.box1': 200000, '1098.0.box1': 10000, 'mortgage.0.avg_balance': 500000 }, 2025), 'Sch A'), '7500');
});

test('self-employment: Schedule C, Schedule SE, half deducted, QBI', () => {
  const r = calc({ ...S, 'nec.0.box1': 100000, 'nec.0.box4': 1000, 'bus.expenses.taxpayer': 20000 }, 2025);
  assert.deepEqual(['C', 'SE', 'Sch1-15', '11', '25', '13', '15'].map((k) => v(r, k)), ['80000', '11304', '5652', '74348', '1000', '11720', '46878']);
  assert.equal(v(calc({ ...S, 'w2.0.box1': 170000, 'w2.0.box3': 170000, 'nec.0.box1': 50000, 'bus.expenses.taxpayer': 0 }, 2025), 'SE'), '2095'); // wage base shared with W-2
  assert.equal(v(calc({ ...S, 'nec.0.box1': 250000, 'bus.expenses.taxpayer': 0, 'qbi.w2wages.taxpayer': 20000 }, 2025), '13'), '30294'); // inside the phase-in range
});

test('retirement, HSA and carryover', () => {
  const B = { ...M, 'w2.0.box1': 100000 };
  assert.equal(v(calc({ ...B, 'r.0.box1': 7000, 'r.0.box2a': 7000, 'r.0.code': '1' }, 2025), '5329'), '700');
  assert.equal(calc({ ...B, 'r.0.box1': 7000, 'r.0.box2a': 7000, 'r.0.code': '1', 'r_override.0.exception': true }, 2025).lines.has('5329'), false);
  const h = calc({ ...B, 'w2.0.box12.W': 8549.92, 'hsa.coverage': 'self' }, 2025);
  assert.deepEqual([v(h, 'HSA'), v(h, '9')], ['4249.92', '104249.92']);
  const c = calc({ ...S, 'w2.0.box1': 100000, 'capgain.short': -5000, 'capgain.long': -2000 }, 2025);
  assert.deepEqual([v(c, '7'), v(c, 'D-carry-st'), v(c, 'D-carry-lt')], ['-3000', '2000', '2000']);
});

test('the books figures from linked companies feed Schedule C, and a larger 1099 wins with a warning', () => {
  const biz: Business = { owners: { taxpayer: { income: D('60000'), cogs: D('0'), deductible: D('8000') } }, notes: [] };
  const r = calc({ ...S, 'nec.0.box1': 70000 }, 2025, biz);
  assert.equal(v(r, 'C'), '62000'); // 1099 of 70,000 is more than the books' 60,000, so it is used
  assert.ok(r.warnings.some((w) => w.includes('1099-NEC income 70000 is more than the income in your books')));
  assert.equal(v(calc({ ...S }, 2025, biz), 'C'), '52000');
});

test('unsupported facts are named, a bad filing status and a missing year are readable errors', () => {
  assert.ok(calc({ ...S, 'w2.0.box1': 50000, 'g.0.box1': 9000 }, 2025).warnings.some((w) => w.includes('g.0.box1')));
  assert.throws(() => calc({ 'taxpayer.filing_status': 'widow' }, 2025), /filing_status must be one of/);
  assert.throws(() => calc({ ...S }, 2031), /No tax parameters for 2031/);
});

test('parameter packs: unverified until every section is listed, with a source for each section', () => {
  const copy = (verified: Record<string, string>, drop: string[] = []) => { const p = JSON.parse(JSON.stringify(PACKS[2025])); p.verified = verified; for (const d of drop) delete p[d]; return p; };
  const st = params.status(2026, { 2026: copy({}) });
  assert.ok(st.ok && !st.verified); assert.equal(st.unverified.length, params.sections(PACKS[2025]).length);
  const all = Object.fromEntries(params.sections(PACKS[2025]).map((s) => [s, '2026-01-01 checked']));
  assert.equal(params.status(2026, { 2026: copy(all) }).verified, true);
  assert.match(params.status(2031, { 2025: PACKS[2025] }).text, /params\/2031\.json/);
  assert.match(params.status(2027, { 2027: copy({}, ['credits']) }).text, /missing section/);
  const shipped = params.status(2025);
  assert.equal(shipped.verified, true, 'every section of the 2025 pack was checked against IRS documents');
  for (const s of params.sections(PACKS[2025])) assert.match(PACKS[2025].verified[s], /^\d{4}-\d{2}-\d{2} .*(irs\.gov|IRC|Instructions)/, `${s}: a verification says when and against what`);
  for (const s of params.sections(PACKS[2026])) if (s in PACKS[2026].verified) assert.match(PACKS[2026].verified[s], /^\d{4}-\d{2}-\d{2} .*(irs\.gov|IRC|SSA)/, `2026 ${s}`);
  for (const s of params.sections(PACKS[2025])) { assert.ok(params.sectionSource(PACKS[2025], s), s); assert.ok([...params.flatten(PACKS[2025][s], s)].length > 0, s); }
});
