// A checking statement printed in two sections (OTHER CREDITS, OTHER DEBITS, both with plain amounts), where one debit is "CREDIT CRD AUTOPAY" for ".32"
// (no leading zero) and others are paid to "AMEX" and "DISCOVER". Three things went wrong with such a statement: the ".32" was not read as an amount, the
// line with "CREDIT" in it was taken for a credits heading so the debits after it read as credits, and the words AMEX and DISCOVER in the transactions
// made it look like a card statement. Everything here is SYNTHETIC: made-up names and amounts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readStatementLines } from '../src/pdf-lines.ts';
import { readHints } from '../src/bank-detect.ts';

const LINES = [
  'Statement Date: 03/15/2026', 'Primary Account: XXXXXXXXXXX1234',
  'Platinum Plus - XX Region ACCOUNT XXXXXXXXXXX1234',
  'MINIMUM BALANCE 900.00 LAST STATEMENT 02/15/26 1,000.00',
  'AVG AVAILABLE BALANCE 950.00 2 CREDITS 300.00',
  'AVERAGE BALANCE 950.00 4 DEBITS 191.65',
  'THIS STATEMENT 03/15/26 1,108.35',
  'TOTAL DAYS IN STATEMENT PERIOD 02/16/26 THROUGH 03/15/26: 28',
  'OTHER CREDITS', 'DESCRIPTION DATE AMOUNT',
  'TEST PAYROLL 0AB12 03/01 250.00',
  'INTEREST 03/15 50.00',
  'OTHER DEBITS', 'DESCRIPTION DATE AMOUNT',
  'AMEX EPAYMENT ACH PMT 03/03 100.00',
  'TEST SHOP PURCHASE 03/05 20.50',
  'OTHER DEBITS (continued)', 'DESCRIPTION DATE AMOUNT',
  'CHASE CREDIT CRD AUTOPAY 03/10 .32',
  'DISCOVER E-PAYMENT 03/12 70.83',
  'TOTAL OVERDRAFT FEES: $.00 $.00',
];

test('every line is read with the right sign, including an amount printed without a leading zero, and the statement agrees with its own totals', () => {
  const r = readStatementLines(LINES);
  const sum = (f: (n: number) => boolean) => r.rows.map((x) => Number(x[2])).filter(f).reduce((a, b) => a + b, 0);
  assert.equal(r.rows.length, 6);
  assert.deepEqual(r.rows.map((x) => x[2]), ['250.00', '50.00', '-100.00', '-20.50', '-0.32', '-70.83']);
  assert.equal(r.rows.filter((x) => Number(x[2]) > 0).length, 2, 'the debits after "CREDIT CRD AUTOPAY" are not credits');
  assert.equal(Math.round(sum((n) => n < 0) * 100) / 100, -191.65);
  assert.deepEqual(r.unplaced, []);
});

test('a line that ends in a date and something number-like but cannot be read is reported, and does not turn a heading on', () => {
  const r = readStatementLines(['LAST STATEMENT 02/15/26 1,000.00', 'THIS STATEMENT 03/15/26 900.00', 'TOTAL DAYS IN STATEMENT PERIOD 02/16/26 THROUGH 03/15/26: 28',
    'OTHER DEBITS', 'TEST SHOP PURCHASE 03/05 20.50', 'CREDIT CARD FEE 03/06 1,2x', 'TEST CAFE 03/07 4.50']);
  assert.deepEqual(r.rows.map((x) => x[2]), ['-20.50', '-4.50'], 'the unreadable line neither became a credits heading nor was guessed');
  assert.equal(r.unplaced.length, 1);
});

test('a checking statement that paid a card company is still a bank statement: the transactions\' words do not count, the statement\'s own do', () => {
  const text = [...LINES].join('\n');
  const h = readHints(text, '2026 2026-03-15 Checking Account Statements-document.pdf');
  assert.equal(h.kind, 'bank');
  assert.equal(h.institution, null, 'AMEX and DISCOVER are payees here, not the bank');
  assert.equal(h.last4, '1234');
  // a real card statement is still a card
  assert.equal(readHints('Visa credit card statement\nCard ending in 7777\nMinimum Payment Due 25.00 New Balance 400.00', 'card.pdf').kind, 'card');
});

test('a CHECKS section (number, date, amount, up to three to a line, the number sometimes missing) is read as debits and agrees with the statement\'s totals', () => {
  const r = readStatementLines([
    'LAST STATEMENT 03/15/26 1,000.00', '1 CREDITS 100.00', '5 DEBITS 177.00', 'THIS STATEMENT 04/15/26 923.00',
    'TOTAL DAYS IN STATEMENT PERIOD 03/16/26 THROUGH 04/15/26: 31',
    'OTHER CREDITS', 'DESCRIPTION DATE AMOUNT', 'TEST PAYROLL 0AB12 04/01 100.00',
    'CHECKS', 'CHECK # DATE AMOUNT CHECK # DATE AMOUNT CHECK # DATE AMOUNT',
    '04/03 7.00', '1001 04/05 20.00 1002 04/06 30.00 1003* 04/07 40.00',
    'OTHER DEBITS', 'DESCRIPTION DATE AMOUNT', 'TEST SHOP PURCHASE 04/09 80.00',
  ]);
  assert.deepEqual(r.rows.map((x) => [x[1], x[2]]), [['TEST PAYROLL 0AB12', '100.00'], ['Check', '-7.00'], ['Check 1001', '-20.00'], ['Check 1002', '-30.00'], ['Check 1003', '-40.00'], ['TEST SHOP PURCHASE', '-80.00']]);
  assert.equal(r.rows.filter((x) => Number(x[2]) < 0).reduce((a, x) => a + Math.abs(Number(x[2])), 0), 177);
  assert.deepEqual(r.unplaced, []);
});

test('when the lines read do not agree with the statement\'s own printed counts and totals, the import says so in plain words', () => {
  const head = ['LAST STATEMENT 03/15/26 1,000.00', '1 CREDITS 100.00', '2 DEBITS 80.00', 'THIS STATEMENT 04/15/26 1,020.00', 'TOTAL DAYS IN STATEMENT PERIOD 03/16/26 THROUGH 04/15/26: 31',
    'OTHER CREDITS', 'DESCRIPTION DATE AMOUNT', 'TEST PAYROLL 0AB12 04/01 100.00', 'OTHER DEBITS', 'DESCRIPTION DATE AMOUNT', 'TEST SHOP PURCHASE 04/09 30.00'];
  const short = readStatementLines(head);
  assert.equal(short.notes.length, 1);
  assert.match(short.notes[0]!, /The statement says 2 debits totalling 80\.00, but 1 totalling 30\.00 were read/);
  const whole = readStatementLines([...head, 'TEST CAFE 04/10 50.00']);
  assert.deepEqual(whole.notes, [], 'nothing to say when everything agrees');
});

test('a DEPOSITS table (date and amount only, the number missing) is read as credits, the same way as a CHECKS table, and the daily-balance table is never read as entries', () => {
  const r = readStatementLines([
    'LAST STATEMENT 05/15/26 1,000.00', '2 CREDITS 600.00', '1 DEBITS 80.00', 'THIS STATEMENT 06/15/26 1,520.00', 'TOTAL DAYS IN STATEMENT PERIOD 05/16/26 THROUGH 06/15/26: 31',
    'DEPOSITS', 'DEPOSIT # DATE AMOUNT DEPOSIT # DATE AMOUNT DEPOSIT # DATE AMOUNT', '06/03 500.00',
    'OTHER CREDITS', 'DESCRIPTION DATE AMOUNT', 'TEST PAYROLL 0AB12 06/05 100.00',
    'OTHER DEBITS', 'DESCRIPTION DATE AMOUNT', 'TEST SHOP PURCHASE 06/09 80.00',
    'DAILY BALANCE', 'DATE BALANCE DATE BALANCE DATE BALANCE', '05/16 1,000.00 06/03 1,500.00 06/09 1,520.00',
  ]);
  assert.deepEqual(r.rows.map((x) => [x[1], x[2]]), [['Deposit', '500.00'], ['TEST PAYROLL 0AB12', '100.00'], ['TEST SHOP PURCHASE', '-80.00']]);
  assert.deepEqual(r.notes, []);
});
