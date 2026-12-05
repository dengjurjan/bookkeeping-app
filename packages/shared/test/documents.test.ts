import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeDocument, addDays, daysBetween, formatDocNumber } from '../src/documents.ts';
import { parseAmount, toCanonical, scaleRound, parsePercentToPpm, formatPpmAsPercent, MoneyError } from '../src/money.ts';

const line = (q: string, p: string, rate: string | null = null, id: string | null = rate ? 'r' + rate : null) =>
  ({ quantity: parseAmount(q), unitPrice: parseAmount(p), taxRateId: id, ratePpm: rate ? parsePercentToPpm(rate) : 0n });
const c = (n: bigint) => toCanonical(n);

test('scaleRound rounds half away from zero at every precision', () => {
  assert.equal(c(scaleRound(parseAmount('1.005') * 1_000_000n, 1_000_000n, 2)), '1.01');
  assert.equal(c(scaleRound(-parseAmount('1.005') * 1_000_000n, 1_000_000n, 2)), '-1.01');
  assert.equal(c(scaleRound(parseAmount('1.004999') * 1_000_000n, 1_000_000n, 2)), '1');
  assert.equal(c(scaleRound(7n, 2n, 6)), '0.000004'); // 3.5 units of 1e-6 rounds up to 4
  assert.throws(() => scaleRound(1n, 0n, 2), MoneyError);
});

test('percentages convert exactly', () => {
  assert.equal(parsePercentToPpm('8.25'), 82_500n);
  assert.equal(parsePercentToPpm('100'), 1_000_000n);
  assert.equal(parsePercentToPpm('0.0001'), 1n);
  for (const bad of ['', 'abc', '100.0001', '101', '-1', '1.23456', '8,25', ' ']) assert.throws(() => parsePercentToPpm(bad), MoneyError, bad);
  assert.equal(formatPpmAsPercent(82_500n), '8.25');
  assert.equal(formatPpmAsPercent(0n), '0');
  assert.equal(formatPpmAsPercent(1n), '0.0001');
});

test('line math: quantity times price, rounded to the company precision', () => {
  const d = computeDocument([line('3', '19.99'), line('0.5', '9.99')], 2, 'line');
  assert.deepEqual(d.lines.map((l) => c(l.net)), ['59.97', '5']); // 4.995 rounds up
  assert.equal(c(d.total), '64.97');
  // more decimals on the price, fewer on the total
  assert.equal(c(computeDocument([line('1000', '0.003333')], 2, 'line').subtotal), '3.33');
  assert.equal(c(computeDocument([line('1000', '0.003333')], 6, 'line').subtotal), '3.333');
  assert.equal(c(computeDocument([line('1000', '0.003333')], 0, 'line').subtotal), '3');
});

test('the two tax methods can differ by a cent, and both always add up', () => {
  const three = [line('1', '0.33', '10'), line('1', '0.33', '10'), line('1', '0.33', '10')];
  const perLine = computeDocument(three, 2, 'line');
  const perDoc = computeDocument(three, 2, 'document');
  assert.equal(c(perLine.taxTotal), '0.09'); // 0.033 rounds to 0.03, three times
  assert.equal(c(perDoc.taxTotal), '0.1');   // 0.99 x 10% = 0.099 rounds to 0.10
  assert.equal(c(perDoc.lines.reduce((a, l) => a + l.tax, 0n)), '0.1'); // the parts add up to the whole
  assert.equal(perDoc.total, perDoc.subtotal + perDoc.taxTotal);
});

test('document method works per tax rate and ignores untaxed lines', () => {
  const d = computeDocument([line('1', '100', '8.25'), line('1', '50'), line('1', '10.01', '5'), line('1', '20', '8.25')], 2, 'document');
  // the two 8.25% lines (100 and 20) are taxed together: 120 x 8.25% = 9.90, shared as 8.25 and 1.65; the 5% line stands alone
  assert.deepEqual(d.lines.map((l) => c(l.tax)), ['8.25', '0', '0.5', '1.65']);
  assert.equal(c(d.taxTotal), '10.4');
});

test('allocation across lines always sums to the group tax, at every precision', () => {
  for (let places = 0; places <= 6; places++) {
    for (const rate of ['0', '0.0001', '1', '7.5', '8.25', '19.9999', '100']) {
      const lines = [line('3', '1.11', rate), line('7', '0.07', rate), line('1', '333.33', rate), line('2', '0', rate)];
      const d = computeDocument(lines, places, 'document');
      const group = scaleRound((d.subtotal) * parsePercentToPpm(rate), 1_000_000n, places);
      assert.equal(d.lines.reduce((a, l) => a + l.tax, 0n), group, `places ${places} rate ${rate}`);
      const step = 10n ** BigInt(6 - places);
      for (const l of d.lines) { assert.equal(l.net % step, 0n); assert.equal(l.tax % step, 0n); }
      assert.equal(d.total, d.subtotal + d.taxTotal);
    }
  }
});

test('zero-value and zero-rate cases do not crash', () => {
  assert.equal(computeDocument([line('0', '5', '10')], 2, 'document').total, 0n);
  assert.equal(computeDocument([line('1', '0', '10'), line('1', '0', '10')], 2, 'document').total, 0n);
  assert.equal(computeDocument([line('1', '10', '0')], 2, 'line').taxTotal, 0n);
  assert.equal(computeDocument([], 2, 'line').total, 0n);
});

test('dates and numbers', () => {
  assert.equal(addDays('2026-01-31', 30), '2026-03-02');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(daysBetween('2026-01-01', '2026-03-01'), 59);
  assert.equal(daysBetween('2026-03-01', '2026-01-01'), -59);
  assert.equal(formatDocNumber('INV-', 7), 'INV-0007');
  assert.equal(formatDocNumber('INV-', 12345), 'INV-12345');
  assert.equal(formatDocNumber('', 3), '0003');
  assert.equal(formatDocNumber('INV-', null), 'Draft');
});
