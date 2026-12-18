// The amount on a check, in words, must be exact (KP-7). Proved over the edge cases and, for the rest, against an independent count.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { amountInWords, MAX_CHECK_AMOUNT } from '../src/check-words.ts';

const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };

test('whole amounts, cents, zero and the teens read the way a check is written', () => {
  const cases: [string, string][] = [
    ['0', 'Zero and 00/100'], ['0.00', 'Zero and 00/100'], ['0.01', 'Zero and 01/100'], ['0.5', 'Zero and 50/100'], ['0.99', 'Zero and 99/100'],
    ['1', 'One and 00/100'], ['10', 'Ten and 00/100'], ['11', 'Eleven and 00/100'], ['13', 'Thirteen and 00/100'], ['19.19', 'Nineteen and 19/100'],
    ['20', 'Twenty and 00/100'], ['21', 'Twenty-one and 00/100'], ['99.99', 'Ninety-nine and 99/100'],
    ['100', 'One hundred and 00/100'], ['101', 'One hundred one and 00/100'], ['110', 'One hundred ten and 00/100'], ['999', 'Nine hundred ninety-nine and 00/100'],
    ['1000', 'One thousand and 00/100'], ['1001', 'One thousand one and 00/100'], ['1234.56', 'One thousand two hundred thirty-four and 56/100'],
    ['10000', 'Ten thousand and 00/100'], ['100000', 'One hundred thousand and 00/100'], ['100001.1', 'One hundred thousand one and 10/100'],
    ['1000000', 'One million and 00/100'], ['1000001', 'One million one and 00/100'], ['1001000', 'One million one thousand and 00/100'],
    ['12345678.9', 'Twelve million three hundred forty-five thousand six hundred seventy-eight and 90/100'],
    ['100000000', 'One hundred million and 00/100'], ['999000000', 'Nine hundred ninety-nine million and 00/100'],
    ['999999999.99', 'Nine hundred ninety-nine million nine hundred ninety-nine thousand nine hundred ninety-nine and 99/100'],
  ];
  for (const [amount, words] of cases) assert.equal(amountInWords(amount), words, amount);
  assert.equal(MAX_CHECK_AMOUNT, '999999999.99');
});

test('amounts that cannot be written exactly are refused: too big, negative, more than cents, not a number', () => {
  for (const bad of ['1000000000', '1000000000.00', '999999999.995', '-1', '-0.01', '1.234', '0.001', '', 'abc', '1e3', '1,000', ' 5', '1.', '.5', '12345678901234567890'])
    assert.equal(code(() => amountInWords(bad)), 'check_amount_invalid', `refused "${bad}"`);
  assert.equal(amountInWords('5.100000'), 'Five and 10/100', 'trailing zeros beyond cents are not extra precision');
  assert.equal(amountInWords('5.000'), 'Five and 00/100');
});

test('every whole number from 0 to 20,000 reads back to the same number', () => {
  const ones: Record<string, number> = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
  const back = (text: string) => {
    let total = 0; let current = 0;
    for (const w of text.toLowerCase().split(/[\s-]+/)) {
      if (w === 'and') break;
      if (w in ones) current += ones[w];
      else if (w === 'hundred') current *= 100;
      else if (w === 'thousand') { total += current * 1000; current = 0; }
      else throw new Error(`unknown word ${w}`);
    }
    return total + current;
  };
  for (let n = 0; n <= 20000; n++) assert.equal(back(amountInWords(String(n))), n, String(n));
});
