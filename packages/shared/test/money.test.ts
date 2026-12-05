import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAmount, toCanonical, roundToPlaces, formatAmount, formatCompact, allocate, isWithinPlaces, decimalsUsed, MoneyError } from '../src/money.ts';

test('parse and canonical round-trip', () => {
  for (const s of ['0', '1', '-1', '1234.56', '0.000001', '-0.5', '999999999999.999999']) {
    assert.equal(toCanonical(parseAmount(s)), s);
  }
  assert.equal(parseAmount('1.50'), 1_500_000n);
  assert.equal(toCanonical(parseAmount('1.500000')), '1.5');
});

test('rejects malformed amounts', () => {
  for (const s of ['', 'abc', '1.', '.5', '1,000', '1e3', '1.1234567', '--1', ' ', '1 2', '9999999999999']) {
    assert.throws(() => parseAmount(s), MoneyError, s);
  }
});

test('rounds half away from zero at every precision', () => {
  assert.equal(toCanonical(roundToPlaces(parseAmount('1.005'), 2)), '1.01');
  assert.equal(toCanonical(roundToPlaces(parseAmount('-1.005'), 2)), '-1.01');
  assert.equal(toCanonical(roundToPlaces(parseAmount('1.004999'), 2)), '1');
  assert.equal(toCanonical(roundToPlaces(parseAmount('2.5'), 0)), '3');
  assert.equal(toCanonical(roundToPlaces(parseAmount('0.123456'), 6)), '0.123456');
  assert.equal(toCanonical(roundToPlaces(parseAmount('0.123456'), 5)), '0.12346');
  assert.equal(toCanonical(roundToPlaces(parseAmount('0.000001'), 6)), '0.000001');
});

test('precision checks', () => {
  assert.equal(decimalsUsed('1.2300'), 2);
  assert.equal(isWithinPlaces(parseAmount('1.23'), 2), true);
  assert.equal(isWithinPlaces(parseAmount('1.234'), 2), false);
});

test('formatting is display only', () => {
  assert.equal(formatAmount('1234567.5', 2, 'us'), '1,234,567.50');
  assert.equal(formatAmount('1234567.5', 2, 'eu'), '1.234.567,50');
  assert.equal(formatAmount('-1234.5', 0, 'plain'), '-1235');
  assert.equal(formatAmount('0.000001', 6, 'us'), '0.000001');
});

test('allocate always sums exactly to the total', () => {
  for (let places = 0; places <= 6; places++) {
    const step = 10n ** BigInt(6 - places);
    for (const units of [1n, 2n, 3n, 7n, 100n, 99_999n]) {
      for (const weights of [[1n, 1n, 1n], [3n, 3n, 4n], [1n, 0n, 5n], [1n], [7n, 11n, 13n, 17n]]) {
        for (const sign of [1n, -1n]) {
          const total = units * step * sign;
          const parts = allocate(total, weights, places);
          assert.equal(parts.reduce((a, b) => a + b, 0n), total);
          for (const p of parts) assert.equal(p % step, 0n);
        }
      }
    }
  }
  assert.deepEqual(allocate(parseAmount('100'), [1n, 1n, 1n], 2).map(toCanonical), ['33.34', '33.33', '33.33']);
});

test('compact headline figures: two significant digits and a letter, with the number style\'s mark', () => {
  const us = (v: string) => formatCompact(v, 'us');
  assert.deepEqual(['0', '300', '300.4', '567', '999.4'].map(us), ['0', '300', '300', '567', '999']);
  assert.equal(us('1234.56'), '1.2K');
  assert.equal(us('5300'), '5.3K');
  assert.equal(us('23000'), '23K');
  assert.equal(us('12473'), '12K');
  assert.equal(us('12500'), '13K');            // half rounds away from zero
  assert.equal(us('567234.44'), '570K');
  assert.equal(us('99500'), '100K');
  assert.equal(us('9950'), '10K');
  assert.equal(us('1000'), '1K');
  assert.equal(us('999.6'), '1K');             // rounds up into thousands
  assert.equal(us('999949.99'), '1M');         // rounds up into the next unit
  assert.equal(us('1500000'), '1.5M');
  assert.equal(us('123456789'), '120M');
  assert.equal(us('3000000000'), '3B');
  assert.equal(us('999999999999.999999'), '1T');
  assert.equal(us('-1234.56'), '-1.2K');
  assert.equal(us('-567234.44'), '-570K');
  assert.equal(us('-0.4'), '0');               // never "-0"
  assert.equal(us('-0.5'), '-1');
  assert.equal(formatCompact('1234.56', 'eu'), '1,2K');
  assert.equal(formatCompact('1234.56', 'plain'), '1.2K');
  assert.equal(formatCompact(1_234_560_000n, 'us'), '1.2K');
  assert.throws(() => formatCompact('abc'), MoneyError);
});
