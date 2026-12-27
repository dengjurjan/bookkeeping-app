// Savings statements that print "DESCRIPTION amount date balance" under a DEBITS CREDITS DATE BALANCE heading. Everything here is SYNTHETIC.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readStatementLines } from '../src/pdf-lines.ts';

const STATEMENT = [
  'PERSONAL SAVINGS ACCOUNT XXXX0000', 'DESCRIPTION DEBITS CREDITS DATE BALANCE', 'BALANCE LAST STATEMENT 12/31/26 1,000.00',
  'MOBILE DEPOSIT 100.00 02/02/27 1,100.00', 'WITHDRAWAL 600.00 02/03/27 500.00', 'INTEREST .13 03/01/27 500.13',
  'BALANCE THIS STATEMENT 03/01/27 500.13', 'TOTAL DAYS IN STATEMENT PERIOD 01/01/27 THROUGH 03/01/27: 60',
];

test('the running balance says which way each amount went', () => {
  const r = readStatementLines(STATEMENT);
  assert.deepEqual(r.rows, [['2027-02-02', 'MOBILE DEPOSIT', '100.00'], ['2027-02-03', 'WITHDRAWAL', '-600.00'], ['2027-03-01', 'INTEREST', '0.13']]);
  assert.deepEqual([r.hints.opening?.amount, r.hints.closing?.amount, r.unplaced], ['1000.00', '500.13', []]);
});

test('a line the balance does not agree with is left out and said so', () => {
  const r = readStatementLines(STATEMENT.map((l) => l.replace('100.00 02/02/27', '90.00 02/02/27')));
  assert.equal(r.rows.length, 2);
  assert.equal(r.unplaced.length, 1);
  assert.match(r.notes[0]!, /running balance/);
});
