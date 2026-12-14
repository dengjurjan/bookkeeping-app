// Schedule 1-A (qualified tips, overtime, passenger vehicle loan interest, deduction for seniors), worked by hand from the 2025 form's
// lines 1 to 38. The total goes on Form 1040 line 13b and lowers taxable income, never AGI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calc } from '../src/tax-calc/calc.ts';

const v = (r: ReturnType<typeof calc>, k: string) => r.lines.get(k)?.value.toString();
const f = (status: string, wages: number, more: Record<string, unknown> = {}) => ({ 'taxpayer.filing_status': status, 'w2.0.box1': wages, ...more });
const row = (facts: Record<string, unknown>, year = 2025) => { const r = calc(facts, year); return { b: v(r, '13b'), ti: v(r, '15'), agi: v(r, '11'), w: r.warnings.join(' | ') }; };
const ok = { 'taxpayer.ssn_valid': 1, 'spouse.ssn_valid': 1 };

test('qualified tips: 25,000 at most, reduced 100 for every whole 1,000 of income over 150,000 (300,000 joint)', () => {
  assert.deepEqual(row(f('single', 100000, { ...ok, 'tips.taxpayer': 10000 })), { b: '10000', ti: '74250', agi: '100000', w: '' }); // 100,000 - 15,750 - 10,000
  assert.equal(row(f('single', 160500, { ...ok, 'tips.taxpayer': 30000 })).b, '24000'); // 25,000 cap; excess 10,500 -> 10 x 100 = 1,000
  assert.equal(row(f('single', 160999, { ...ok, 'tips.taxpayer': 25000 })).b, '24000'); // excess 10,999 rounds down to 10
  assert.equal(row(f('single', 175000, { ...ok, 'tips.taxpayer': 25000 })).b, '22500'); // excess 25,000 -> 25 x 100 = 2,500
  assert.equal(row(f('mfj', 320000, { ...ok, 'tips.taxpayer': 20000, 'tips.spouse': 20000 })).b, '23000'); // joint cap 25,000 for both; excess 20,000 -> 2,000
});

test('qualified overtime: 12,500 (25,000 joint, both spouses together), same reduction', () => {
  assert.equal(row(f('single', 100000, { ...ok, 'overtime.taxpayer': 20000 })).b, '12500');
  assert.equal(row(f('mfj', 320000, { ...ok, 'overtime.taxpayer': 15000, 'overtime.spouse': 15000 })).b, '23000'); // 30,000 -> 25,000; minus 20 x 100
  assert.equal(row(f('mfj', 100000, { ...ok, 'overtime.taxpayer': 8000, 'overtime.spouse': 7000 })).b, '15000');
});

test('vehicle loan interest: 10,000 at most, reduced 200 for every 1,000 or part of income over 100,000 (200,000 joint)', () => {
  const car = { 'vehicle_loan.qualifies': 1, 'vehicle_loan.vin': '1HGBH41JXMN109186' };
  assert.equal(row(f('single', 90000, { ...car, 'vehicle_loan.interest': 3200 })).b, '3200');
  assert.equal(row(f('single', 120000, { ...car, 'vehicle_loan.interest': 12000 })).b, '6000'); // excess 20,000 -> 20 x 200 = 4,000
  assert.equal(row(f('single', 120001, { ...car, 'vehicle_loan.interest': 12000 })).b, '5800'); // excess 20,001 rounds UP to 21 -> 4,200
  assert.equal(row(f('mfs', 50000, { ...car, 'vehicle_loan.interest': 2000 })).b, '2000'); // allowed on a separate return
  const noVin = row(f('single', 90000, { 'vehicle_loan.qualifies': 1, 'vehicle_loan.interest': 3200 }));
  assert.equal(noVin.b, undefined); assert.match(noVin.w, /vehicle_loan\.vin is missing/);
  assert.match(row(f('single', 90000, { 'vehicle_loan.interest': 3200 })).w, /vehicle_loan\.qualifies/);
});

test('deduction for seniors: 6,000 each, less 6% of income over 75,000 (150,000 joint), needs a valid SSN', () => {
  const a = row(f('single', 100000, { ...ok, 'taxpayer.dob': '1950-05-05' }));
  assert.deepEqual([a.b, a.ti], ['4500', '77750']); // 6,000 - 6% x 25,000 = 4,500; 100,000 - 17,750 - 4,500
  const b = row(f('mfj', 160000, { ...ok, 'taxpayer.dob': '1950-01-01', 'spouse.dob': '1950-01-01' }));
  assert.deepEqual([b.b, b.ti], ['10800', '114500']); // 2 x (6,000 - 600); 160,000 - 34,700 - 10,800
  assert.equal(row(f('single', 40000, { ...ok, 'taxpayer.dob': '1950-05-05' })).b, '6000');
  assert.equal(row(f('single', 200000, { ...ok, 'taxpayer.dob': '1950-05-05' })).b, '0'); // fully phased out: 6% of 125,000 is more than 6,000
  const noSsn = row(f('single', 40000, { 'taxpayer.dob': '1950-05-05' }));
  assert.equal(noSsn.b, undefined); assert.match(noSsn.w, /ssn_valid/);
  assert.equal(row(f('single', 40000, { ...ok, 'taxpayer.dob': '1961-01-02' })).b, undefined); // not yet 65 at the end of 2025
});

test('separate returns: no tips, overtime or seniors deduction; and the pieces add up on line 13b', () => {
  const mfs = row(f('mfs', 50000, { ...ok, 'tips.taxpayer': 5000, 'overtime.taxpayer': 3000, 'taxpayer.dob': '1950-01-01' }));
  assert.equal(mfs.b, undefined); assert.match(mfs.w, /separate return/);
  const all = row(f('single', 100000, { ...ok, 'tips.taxpayer': 10000, 'overtime.taxpayer': 4000, 'taxpayer.dob': '1950-05-05', 'vehicle_loan.qualifies': 1, 'vehicle_loan.vin': 'X', 'vehicle_loan.interest': 2000 }));
  assert.equal(all.b, String(10000 + 4000 + 2000 + 4500)); // 20,500; taxable 100,000 - 17,750 - 20,500
  assert.equal(all.ti, '61750');
  assert.equal(all.agi, '100000'); // AGI is not changed
});

test('2026 uses the same Schedule 1-A amounts and the 2026 age cutoff; the figures are provisional', () => {
  assert.equal(row(f('single', 100000, { ...ok, 'tips.taxpayer': 10000 }), 2026).b, '10000');
  assert.equal(row(f('single', 60000, { ...ok, 'taxpayer.dob': '1962-01-01' }), 2026).b, '6000'); // 60,000 is under 75,000
  assert.equal(row(f('single', 60000, { ...ok, 'taxpayer.dob': '1962-01-02' }), 2026).b, undefined);
});
