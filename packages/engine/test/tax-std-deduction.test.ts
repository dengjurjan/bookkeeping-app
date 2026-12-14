// The standard deduction and the rules around it, worked by hand from the Instructions for Form 1040 (2025): the Standard Deduction Chart
// for people born before January 2, 1961 or blind, the Standard Deduction Worksheet for Dependents, and the rule for a separate return
// whose spouse itemizes. 2026 uses the same rules with the amounts of Rev. Proc. 2025-32.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calc } from '../src/tax-calc/calc.ts';
import * as params from '../src/tax-calc/params.ts';
import { PACKS } from '../src/tax-calc/packs.ts';

const v = (r: ReturnType<typeof calc>, k: string) => r.lines.get(k)?.value.toString();
const f = (status: string, wages: number, more: Record<string, unknown> = {}) => ({ 'taxpayer.filing_status': status, 'w2.0.box1': wages, ...more });
const std = (facts: Record<string, unknown>, year = 2025) => { const r = calc(facts, year); return [v(r, '12'), v(r, '15')]; };

test('age 65 or older: a person reaches 65 the day before the birthday, so born before January 2 of the year minus 64', () => {
  assert.deepEqual(std(f('single', 60000, { 'taxpayer.dob': '1950-05-05' })), ['17750', '42250']); // chart: single, 1 box
  assert.deepEqual(std(f('single', 60000, { 'taxpayer.dob': '1961-01-01' })), ['17750', '42250']);
  assert.deepEqual(std(f('single', 60000, { 'taxpayer.dob': '1961-01-02' })), ['15750', '44250']);
  assert.deepEqual(std(f('single', 60000, { 'taxpayer.dob': '1962-01-01' }), 2026), ['18150', '41850']); // 2026: 16,100 + 2,050
  assert.deepEqual(std(f('single', 60000, { 'taxpayer.dob': '1962-01-02' }), 2026), ['16100', '43900']);
});

test('blind, and both conditions: the chart amounts for every number of boxes', () => {
  assert.equal(std(f('single', 60000, { 'taxpayer.blind': 1 }))[0], '17750');
  assert.equal(std(f('single', 60000, { 'taxpayer.blind': 1, 'taxpayer.dob': '1950-01-01' }))[0], '19750'); // single, 2 boxes
  const j = (n: Record<string, unknown>) => std(f('mfj', 100000, n))[0];
  assert.equal(j({ 'taxpayer.dob': '1950-01-01' }), '33100');
  assert.equal(j({ 'taxpayer.dob': '1950-01-01', 'spouse.dob': '1950-01-01' }), '34700');
  assert.equal(j({ 'taxpayer.dob': '1950-01-01', 'spouse.dob': '1950-01-01', 'spouse.blind': 1 }), '36300');
  assert.equal(j({ 'taxpayer.dob': '1950-01-01', 'spouse.dob': '1950-01-01', 'spouse.blind': 1, 'taxpayer.blind': 1 }), '37900');
  assert.equal(std(f('mfj', 132200, { 'spouse.dob': '1950-01-01', 'taxpayer.dob': '1950-01-01' }), 2026)[0], '35500'); // 32,200 + 2 x 1,650
});

test('separate returns count the spouse only when the spouse had no income, files no return and is no one\'s dependent', () => {
  const me = { 'taxpayer.dob': '1950-01-01', 'spouse.dob': '1950-01-01' };
  assert.equal(std(f('mfs', 50000, me))[0], '17350'); // chart: separate, 1 box
  assert.equal(std(f('mfs', 50000, { ...me, 'spouse.no_income_no_return_not_dependent': 1 }))[0], '18950'); // 2 boxes
});

test('head of household never counts the spouse, and gets the unmarried amount', () => {
  assert.equal(std(f('hoh', 60000, { 'taxpayer.dob': '1950-01-01' }))[0], '25625');
  assert.equal(std(f('hoh', 60000, { 'taxpayer.dob': '1950-01-01', 'spouse.dob': '1950-01-01', 'spouse.blind': 1 }))[0], '25625');
});

test('a separate return whose spouse itemizes has no standard deduction, even when 65 or blind', () => {
  assert.deepEqual(std(f('mfs', 50000, { 'taxpayer.spouse_itemizes': 1 })), ['0', '50000']);
  assert.deepEqual(std(f('mfs', 50000, { 'taxpayer.spouse_itemizes': 1, 'taxpayer.dob': '1950-01-01', 'taxpayer.blind': 1 })), ['0', '50000']);
  assert.equal(std(f('single', 50000, { 'taxpayer.spouse_itemizes': 1 }))[0], '15750'); // only a married person filing separately
});

test('a person who can be claimed as a dependent: the worksheet for line 12e', () => {
  const dep = { 'taxpayer.dependent': 1 };
  assert.deepEqual(std(f('single', 600, dep)), ['1350', '0']); // earned income not over 900: 1,350
  assert.deepEqual(std(f('single', 5000, dep)), ['5450', '0']); // 5,000 + 450
  assert.deepEqual(std(f('single', 20000, dep)), ['15750', '4250']); // never more than the regular amount
  assert.deepEqual(std(f('single', 5000, { ...dep, 'taxpayer.dob': '1950-01-01' })), ['7450', '0']); // line 4a 5,450 + 1 x 2,000
  assert.deepEqual(std(f('mfj', 20000, { 'spouse.dependent': 1 }))[0], '20450');
  assert.equal(std(f('single', 5000, dep), 2026)[0], '5450');
});

test('2026 figures worked from Rev. Proc. 2025-32', () => {
  const r = calc(f('single', 66100), 2026);
  assert.deepEqual([v(r, '12'), v(r, '15'), v(r, '16')], ['16100', '50000', '5755']); // 1,240 + 12% x (50,025 - 12,400) for the band midpoint
  const j = calc(f('mfj', 132200), 2026);
  assert.deepEqual([v(j, '15'), v(j, '16')], ['100000', '11504']); // 2,480 + 12% x (100,000 - 24,800)
});

test('the 2026 pack is provisional until the IRS publishes the 2026 forms, and says which parts are unchecked', () => {
  const st = params.status(2026);
  assert.equal(st.ok, true);
  assert.equal(st.verified, false);
  assert.match(st.provisional ?? '', /not yet published/);
  assert.deepEqual(st.unverified.sort(), ['credits', 'high_income', 'sch1a']);
  assert.match(st.text, /PROVISIONAL/);
  assert.equal(params.status(2025).provisional, null);
  assert.equal(PACKS[2026].verified.brackets.startsWith('2026-'), true);
  const withMissing = calc(f('single', 60000), 2026);
  assert.ok(withMissing.lines.has('16'));
});
