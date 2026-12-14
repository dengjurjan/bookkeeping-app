// Rules that start with tax year 2026 (P.L. 119-21), worked by hand from the draft 2026 Schedule A and Form 1040 instructions, and the
// Form 1040 line layout of 2025 and 2026.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calc } from '../src/tax-calc/calc.ts';
import { rows } from '../src/tax-calc/form1040.ts';

const v = (r: ReturnType<typeof calc>, k: string) => r.lines.get(k)?.value.toString();
const f = (status: string, wages: number, more: Record<string, unknown> = {}) => ({ 'taxpayer.filing_status': status, 'w2.0.box1': wages, ...more });

test('itemized charity is cut by 0.5% of AGI from 2026, not before', () => {
  const facts = f('single', 100000, { 'charity.cash': 20000, 'salt.state_estimated': 10000 });
  const a = calc(facts, 2026), b = calc(facts, 2025);
  assert.deepEqual([v(a, 'Sch A'), v(a, '12'), v(a, '15')], ['29500', '29500', '70500']); // 10,000 + (20,000 - 500)
  assert.deepEqual([v(b, 'Sch A'), v(b, '15')], ['30000', '70000']);
});

test('charitable deduction for people who do not itemize: 1,000 (2,000 joint), line 12f', () => {
  const a = calc(f('single', 80000, { 'charity.nonitemizer_cash': 600 }), 2026);
  assert.deepEqual([v(a, '12'), v(a, '12f'), v(a, '15')], ['16100', '600', '63300']);
  assert.equal(v(calc(f('single', 80000, { 'charity.nonitemizer_cash': 1500 }), 2026), '12f'), '1000');
  assert.equal(v(calc(f('mfj', 80000, { 'charity.nonitemizer_cash': 3000 }), 2026), '12f'), '2000');
  assert.equal(v(calc(f('qss', 80000, { 'charity.nonitemizer_cash': 3000 }), 2026), '12f'), '1000'); // not a joint return
  assert.equal(calc(f('single', 80000, { 'charity.nonitemizer_cash': 600 }), 2025).lines.has('12f'), false);
  const w = calc(f('single', 80000, { 'charity.cash': 700 }), 2026).warnings.join(' ');
  assert.match(w, /charity\.nonitemizer_cash/);
  // itemizing wins when it is larger than the standard deduction plus the 12f amount
  const it = calc(f('single', 80000, { 'charity.cash': 20000, 'charity.nonitemizer_cash': 1000 }), 2026);
  assert.equal(it.lines.has('12f'), false); assert.equal(v(it, 'Sch A'), '19600'); // 20,000 - 400
});

test('mortgage insurance premiums count as interest from 2026: reduced 10% per 1,000 of AGI over 100,000 (500 over 50,000 separate)', () => {
  const m = (st: string, wages: number, prem: number, year = 2026) => v(calc(f(st, wages, { 'salt.state_estimated': 12000, '1098.0.box1': 8000, 'mortgage_insurance.premiums': prem }), year), 'Sch A');
  assert.equal(m('single', 90000, 2000), '22000'); // 12,000 + 8,000 + 2,000
  assert.equal(m('single', 103200, 2000), '21200'); // excess 3,200 -> 4 steps -> 40% off -> 1,200
  assert.equal(m('single', 110000, 2000), '20000'); // gone at 110,000
  // separate return: SALT cap 20,200 so 12,000 is allowed in full; excess over 50,000 is 2,000 -> 4 steps of 500 -> 40% off -> 1,200
  assert.equal(m('mfs', 52000, 2000), '21200');
  assert.equal(m('single', 90000, 2000, 2025), '20000'); // not deductible before 2026
  assert.match(calc(f('single', 90000, { 'mortgage_insurance.premiums': 2000 }), 2025).warnings.join(' '), /starts with tax year 2026/);
});

test('limit on itemized deductions at the 37% bracket: 5.4% of the smaller of the itemized deductions and the income over 640,600', () => {
  const r = calc(f('single', 1000000, { 'charity.cash': 100000, 'salt.state_estimated': 20000 }), 2026);
  // SALT 10,000 (floor) + charity 100,000 - 5,000 = 105,000; income over 640,600 is 359,400; 5.4% x 105,000 = 5,670
  assert.deepEqual([v(r, 'Sch A'), v(r, '12'), v(r, '15')], ['105000', '99330', '900670']);
  const low = calc(f('single', 600000, { 'charity.cash': 100000, 'salt.state_estimated': 20000 }), 2026);
  assert.equal(v(low, '12'), v(low, 'Sch A')); // under the start of the 37% bracket: no limit
  assert.equal(v(calc(f('single', 1000000, { 'charity.cash': 100000, 'salt.state_estimated': 20000 }), 2025), '12'), '110000');
});

test('Form 1040 rows follow the real form of 2025 and 2026', () => {
  const facts = f('single', 100000, { 'taxpayer.ssn_valid': 1, 'tips.taxpayer': 10000, 'charity.nonitemizer_cash': 500 });
  const r26 = calc(facts, 2026), r25 = calc(facts, 2025);
  const get = (rs: ReturnType<typeof rows>, ln: string) => rs.find((x) => x.line === ln);
  const a = rows(r26.lines, {}, 2026), b = rows(r25.lines, {}, 2025);
  assert.deepEqual([get(a, '12f')?.value?.toString(), get(a, '13a')?.label, get(a, '13a')?.value?.toString(), get(a, '14')?.value?.toString(), get(a, '15')?.value?.toString()],
    ['500', 'Additional deductions (Schedule 1-A, line 44)', '10000', String(16100 + 500 + 10000), '73400']);
  assert.deepEqual([get(b, '13b')?.label, get(b, '13b')?.value?.toString(), get(b, '14')?.value?.toString(), get(b, '15')?.value?.toString(), get(b, '12f')], ['Additional deductions (Schedule 1-A, line 38)', '10000', String(15750 + 10000), '74250', undefined]);
  assert.ok(get(a, '11b') && get(a, '12e') && get(a, '25d'));
});

test('minimum qualified business income deduction of 400 from 2026 (Form 8995 lines 16 and 17)', () => {
  const biz = (profit: number, more: Record<string, unknown> = {}, year = 2026) => calc(f('single', 50000, { 'bus.receipts.taxpayer': profit, 'bus.expenses.taxpayer': 0, ...more }), year);
  const a = biz(1100, { 'qbi.active.taxpayer': 1 });
  assert.equal(v(a, '13'), '400'); // 20% of about 1,022 is 204, lower than the minimum
  assert.equal(v(a, '15'), D2(v(a, '11')!, v(a, '12')!, 400)); // taxable income = AGI - standard deduction - 400
  assert.notEqual(v(biz(1100), '13'), '400'); // not marked as materially participating
  assert.notEqual(v(biz(900, { 'qbi.active.taxpayer': 1 }), '13'), '400'); // under 1,000 of qualified income
  assert.notEqual(v(biz(1100, { 'qbi.active.taxpayer': 1 }, 2025), '13'), '400'); // not before 2026
  assert.equal(v(biz(20000, { 'qbi.active.taxpayer': 1 }), '13') !== '400', true); // the ordinary 20% is larger
});
const D2 = (agi: string, ded: string, extra: number) => String(Number(agi) - Number(ded) - extra);
