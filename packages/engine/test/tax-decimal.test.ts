// The decimal type must behave like Python's Decimal: the tax calculation is ported from taxapp and is checked against it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D, r0, max2, min2 } from '../src/tax-calc/decimal.ts';

test('parsing and printing follow Python (exponent kept, scientific only when Python uses it)', () => {
  assert.equal(D('100000').toString(), '100000');
  assert.equal(D('8549.92').toString(), '8549.92');
  assert.equal(D('0.0000001').toString(), '1E-7');
  assert.equal(D('0.000001').toString(), '0.000001');
  assert.equal(D('1.10').toString(), '1.10');
  assert.equal(D('-0.5').toString(), '-0.5');
  assert.equal(D('1e3').toString(), '1E+3');
  assert.equal(D(3000).toString(), '3000');
  assert.throws(() => D(0.1), /text/);
  assert.throws(() => D('abc'));
});

test('add, subtract and multiply keep the right exponent', () => {
  assert.equal(D('1.5').add(D('2.25')).toString(), '3.75');
  assert.equal(D('10').sub(D('0.5')).toString(), '9.5');
  assert.equal(D('0.9235').mul(D('100')).toString(), '92.3500');
  assert.equal(D('2').mul(D('3')).toString(), '6');
  assert.equal(D(0).sub(D('5')).toString(), '-5');
});

test('division is exact when it can be and 28 digits half even when not', () => {
  assert.equal(D('1').div(D('4')).toString(), '0.25');
  assert.equal(D('10').div(D('2')).toString(), '5');
  assert.equal(D('1').div(D('3')).toString(), '0.3333333333333333333333333333');
  assert.equal(D('2').div(D('3')).toString(), '0.6666666666666666666666666667');
  assert.equal(D('1000').div(D('8')).toString(), '125');
  assert.equal(D('-1').div(D('3')).toString(), '-0.3333333333333333333333333333');
  assert.equal(D('4.00').div(D('2')).toString(), '2.00');
});

test('r0 rounds half up to whole dollars; quantize and formatting match', () => {
  assert.equal(r0('13454.5').toString(), '13455');
  assert.equal(r0('0.5').toString(), '1');
  assert.equal(r0('-0.5').toString(), '-1');
  assert.equal(r0('2.4999').toString(), '2');
  assert.equal(D('11303.64').quantize(0, 'half_up').toString(), '11304');
  assert.equal(D('2.5').toFixed(0), '2', 'format() rounds half even');
  assert.equal(D('3.5').toFixed(0), '4');
  assert.equal(D('1234.5').toFixed(2), '1234.50');
  assert.equal(D('-0.001').toFixed(2), '-0.00', 'Python keeps the sign');
});

test('ceiling, floor division and comparisons', () => {
  assert.equal(D('10.1').ceil().toString(), '11');
  assert.equal(D('10').ceil().toString(), '10');
  assert.equal(D('-0.5').ceil().toString(), '0');
  assert.equal(D('7').floorDiv(D('2')).toString(), '3');
  assert.equal(D('9500').floorDiv(D('50')).toString(), '190');
  assert.ok(D('1.0').eq(D('1')));
  assert.ok(D('2').gt(D('1.99')));
  assert.equal(max2(D('1.0'), D('1')).toString(), '1.0', 'first stays on a tie, as Python max');
  assert.equal(min2(D('2'), D('1')).toString(), '1');
});

test('28 significant digits are kept, not more', () => {
  assert.equal(D('1234567890123456789012345678').add(D('1')).toString(), '1234567890123456789012345679');
  assert.equal(D('12345678901234567890123456789').add(D('0')).toString(), '1.234567890123456789012345679E+28');
});
