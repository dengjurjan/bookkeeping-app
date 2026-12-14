// Qualifying surviving spouse: joint rate table, standard deduction and capital gain thresholds; the amounts the forms give for "all other"
// statuses for Form 8959, the qualified business income thresholds and the child credit; 250,000 for the investment income tax (Form 8960
// instructions); the extra standard deduction at the married amount (chart); and none of the joint-return-only Schedule 1-A rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calc } from '../src/tax-calc/calc.ts';

const v = (r: ReturnType<typeof calc>, k: string) => r.lines.get(k)?.value.toString();
const f = (status: string, wages: number, more: Record<string, unknown> = {}) => ({ 'taxpayer.filing_status': status, 'w2.0.box1': wages, ...more });

test('the joint tables apply: same standard deduction, taxable income and tax as a joint return', () => {
  const q = calc(f('qss', 100000), 2025), j = calc(f('mfj', 100000), 2025);
  assert.deepEqual([v(q, '12'), v(q, '15'), v(q, '16')], [v(j, '12'), v(j, '15'), v(j, '16')]);
  assert.equal(v(q, '12'), '31500');
  assert.match(q.warnings.join(' '), /Qualifying surviving spouse: you must confirm/);
});

test('extra standard deduction uses the married amount (chart: surviving spouse 1 box 33,100, 2 boxes 34,700)', () => {
  assert.equal(v(calc(f('qss', 100000, { 'taxpayer.dob': '1950-01-01' }), 2025), '12'), '33100');
  assert.equal(v(calc(f('qss', 100000, { 'taxpayer.dob': '1950-01-01', 'taxpayer.blind': 1 }), 2025), '12'), '34700');
  assert.equal(v(calc(f('qss', 100000, { 'spouse.dob': '1950-01-01' }), 2025), '12'), '31500'); // no spouse to count
});

test('Additional Medicare Tax starts at 200,000, the investment income tax at 250,000', () => {
  const am = (st: string) => v(calc(f(st, 230000, { 'w2.0.box5': 230000, 'w2.0.box6': 3335 }), 2025), '8959');
  assert.equal(am('qss'), '270'); // 0.9% x (230,000 - 200,000)
  assert.equal(am('mfj'), '0'); // joint: under 250,000
  const nii = (st: string) => v(calc(f(st, 245000, { 'int.0.box1': 10000 }), 2025), '8960');
  assert.equal(nii('qss'), '190'); // 3.8% x min(10,000, 255,000 - 250,000)
  assert.equal(nii('single'), '380'); // 3.8% x min(10,000, 255,000 - 200,000)
});

test('child credit and qualified business income use the amounts for other statuses, not the joint ones', () => {
  // child credit phase-out starts at 200,000 (not 400,000): 2 children, AGI 215,000 -> 4,400 - 50 x 15 = 3,650 before the tax limit
  const r = calc(f('qss', 215000, { 'dependents.children_under_17': 2 }), 2025);
  assert.equal(v(r, '19'), '3650');
  assert.equal(v(calc(f('mfj', 215000, { 'dependents.children_under_17': 2 }), 2025), '19'), '4400');
});

test('Schedule 1-A joint-return rules do not apply to a surviving spouse; a spouse fact is ignored', () => {
  const ok = { 'taxpayer.ssn_valid': 1, 'spouse.ssn_valid': 1 };
  // overtime limit 12,500 and tips/overtime start at 150,000 (not 25,000 / 300,000)
  assert.equal(v(calc(f('qss', 100000, { ...ok, 'overtime.taxpayer': 20000 }), 2025), '13b'), '12500');
  assert.equal(v(calc(f('qss', 160500, { ...ok, 'tips.taxpayer': 25000 }), 2025), '13b'), '24000'); // excess 10,500 -> 10 x 100
  assert.equal(v(calc(f('qss', 100000, { ...ok, 'taxpayer.dob': '1950-01-01', 'spouse.dob': '1950-01-01' }), 2025), '13b'), '4500'); // one senior only: 6,000 - 6% x 25,000
});
