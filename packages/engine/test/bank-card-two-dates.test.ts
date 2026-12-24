// A card statement whose entries print TWO dates (transaction, then posting) and no year, that lists payments and credits in one section, splits its
// transactions per card holder (each with "Total Transactions"), and calls its closing figure "Statement Balance" instead of "New Balance". Three things
// went wrong with such a statement: it was not taken for a card (so purchases read as money in), a charge made before the cycle began but posted inside it
// was dropped because the transaction date was used, and the posting date was left inside the description. Everything here is SYNTHETIC.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readStatementLines, textLines } from '../src/pdf-lines.ts';

const LINES = [
  'TEST HOLDER ONE', 'Billing Period: 12/27/2025 - 01/26/2026', 'Test Visa credit card statement',
  'Statement Balance Minimum Payment Due Payment Due Date Previous Balance $1,000.00',
  'Payments -$1,000.00',
  '$150.00 $25.00 02/23/2026 Credits -$10.00',
  'Purchases +$160.00',
  'Fees +$0.00',
  'Late Payment Warning: if we do not receive your minimum payment by the date listed above, you Interest +$0.00',
  'may have to pay a late fee. Statement Balance $150.00',
  'Payments, Credits and Adjustments', 'TEST HOLDER ONE-Card Ending 1111', 'Transaction Date Post Date Description Amount',
  '12/31 01/05 Test Airline Fee Credit 00 -$10.00',
  '01/20 01/20 PAYMENT THANK YOU -$1,000.00',
  'TEST HOLDER ONE Total Payments, Credits and Adjustments -$1,010.00',
  'Transactions', 'TEST HOLDER ONE-Card Ending 1111', 'Transaction Date Post Date Description Merchant Category Amount',
  '12/26 12/29 TEST BOOKSTORE SEATTLE WA RETAIL PURCHASES $20.00',
  '01/02 01/05 TEST CAFE OHIO OH RESTAURANTS $30.00',
  'TEST HOLDER ONE Total Transactions $50.00',
  'TEST HOLDER TWO-Card Ending 2222', 'Transaction Date Post Date Description Merchant Category Amount',
  '12/28 12/29 TEST HOTEL HI VEHICLE RENTALS $100.00',
  'Check In Date: 12/27/25 Check Out Date:',
  '01/19 01/20 TEST SOFTWARE 800-0000000 WA RETAIL PURCHASES $10.00',
  'TEST HOLDER TWO Total Transactions $110.00',
  'Fees', 'Transaction Date Post Date Fees Amount', 'No fees charged for this period',
  'Interest Charged', 'No interest charged for this period',
  'Interest Charge Calculation 31 Days in Billing Cycle',
];

test('a two-date card statement is read as a card: posting dates, right signs, every charge, and all three of its own proofs agree', () => {
  const r = readStatementLines(LINES);
  assert.equal(r.rows.length, 6, 'two credits and four charges, the one made before the cycle began included');
  const by = (frag: string) => r.rows.find((x) => x[1]!.includes(frag))!;
  assert.deepEqual(by('BOOKSTORE'), ['2025-12-29', 'TEST BOOKSTORE SEATTLE WA RETAIL PURCHASES', '-20.00'], 'a charge is minus, dated by its posting date, with no date left in the description');
  assert.equal(by('PAYMENT THANK YOU')[0], '2026-01-20');
  assert.equal(by('PAYMENT THANK YOU')[2], '1000.00', 'a payment is plus');
  assert.equal(by('Airline Fee Credit')[2], '10.00', 'a credit is plus');
  assert.equal(by('Airline Fee Credit')[0], '2026-01-05');
  assert.deepEqual(r.notes, []);
  const proofs = r.hints.proofs!;
  assert.equal(proofs.length, 3);
  for (const p of proofs) assert.equal(p.read, p.printed, `${p.what} agrees with the statement`);
  assert.deepEqual(proofs.map((p) => p.printed), ['-1010.00', '160.00', '150.00']);
});

// A "Cash/ATM Transactions" section holds the advance taken (printed plus, on one card) and what repaid it (printed minus, on another). The summary counts
// the repayment among its Credits and the advance on its own "Cash Advances" line, and the closing figure only adds up with all of it. SYNTHETIC.
const CASH = [
  'TEST HOLDER ONE', 'Billing Period: 02/27/2026 - 03/26/2026', 'Test Visa credit card statement',
  'Statement Balance Minimum Payment Due Payment Due Date Previous Balance $500.00',
  'Payments -$500.00',
  '$290.00 $25.00 04/23/2026 Credits -$80.00',
  'Purchases +$170.00',
  'Cash Advances +$200.00',
  'Fees +$0.00', 'Interest +$0.00', 'Statement Balance $290.00',
  'Payments, Credits and Adjustments', 'TEST HOLDER ONE-Card Ending 1111', 'Transaction Date Post Date Description Amount',
  '03/20 03/20 PAYMENT THANK YOU -$500.00',
  'TEST HOLDER ONE Total Payments, Credits and Adjustments -$500.00',
  'Cash/ATM Transactions', 'TEST HOLDER ONE-Card Ending 1111', 'Transaction Date Post Date Description Merchant Category Amount',
  '03/14 03/17 CASHCONNECT CASHCONNECT -$80.00',
  'TEST HOLDER TWO-Card Ending 2222', 'Transaction Date Post Date Description Merchant Category Amount',
  '03/14 03/16 1 TEST ST TESTVILLE FL CASH TRANSACTION $200.00',
  'Transactions', 'TEST HOLDER ONE-Card Ending 1111', 'Transaction Date Post Date Description Merchant Category Amount',
  '03/02 03/03 TEST SHOP OH RETAIL PURCHASES $170.00',
  'TEST HOLDER ONE Total Transactions $170.00',
  'Fees', 'No fees charged for this period', 'Interest Charged', 'No interest charged for this period',
];

test('cash advances and their repayment are read, and the statement still agrees with its own totals', () => {
  const r = readStatementLines(CASH);
  assert.equal(r.rows.length, 4);
  const by = (frag: string) => r.rows.find((x) => x[1]!.includes(frag))!;
  assert.equal(by('CASHCONNECT')[2], '80.00', 'a repayment is plus');
  assert.equal(by('CASH TRANSACTION')[2], '-200.00', 'an advance is minus');
  for (const p of r.hints.proofs!) assert.equal(p.read, p.printed, `${p.what} agrees with the statement`);
  assert.deepEqual(r.hints.proofs!.map((p) => p.what), ['Payments', 'Cash Advances', 'New Charges', 'Account summary']);
});

// A page code printed down the side of the page (digits joined by " - ") can land on the same row as a transaction, after its amount, so the row no
// longer ends in an amount and the charge was left out. SYNTHETIC.
test('a page code after the amount does not hide the transaction', () => {
  const rows = textLines([['01/02', '01/05', 'TEST CAFE OHIO OH RESTAURANTS', '$30.00', '00000000', '-', '123456', '-', '0002', '-', '0005', '-', '2'], ['01/03', '01/05', 'TEST SHOP OH RETAIL PURCHASES', '$5.00']]);
  assert.deepEqual(rows, ['01/02 01/05 TEST CAFE OHIO OH RESTAURANTS $30.00', '01/03 01/05 TEST SHOP OH RETAIL PURCHASES $5.00']);
});

// Suggestions for a card: money into a card is a payment toward it (from a bank account) or a refund, never income. SYNTHETIC.
import { suggest, type AcctRef } from '../src/bank-suggest.ts';
test('a payment into a card is proposed against a bank account, a plain credit against an expense, never income', () => {
  const acct = (id: string, code: string, name: string, type: string): AcctRef => ({ id, code, name, type, archived: false, control: false });
  const accounts = [acct('card', '20000010', 'Test Card', 'liability'), acct('bank', '10000001', 'Test Bank', 'asset'), acct('inc', '40000010', 'Uncategorized income', 'revenue'), acct('exp', '60000010', 'Uncategorized expense', 'expense')];
  const line = (id: string, description: string) => ({ id, date: '2026-01-20', description, amount: 100000000n, accountId: 'card' });
  const r = suggest({ lines: [line('a', 'PAYMENT THANK YOU'), line('b', 'ZZQ Adjustment Credit')], accounts, matches: new Map(), history: [] });
  assert.equal(r.proposals[0]!.accountId, 'bank');
  assert.match(r.proposals[0]!.reason, /not income/);
  assert.equal(r.proposals[1]!.accountId, 'exp');
});

test('a transfer already in the books from the other statement is flagged as a possible duplicate', () => {
  const acct = (id: string, code: string, name: string, type: string): AcctRef => ({ id, code, name, type, archived: false, control: false });
  const accounts = [acct('bank', '10000001', 'Test Bank', 'asset'), acct('card', '20000010', 'Test Card', 'liability'), acct('exp', '60000010', 'Uncategorized expense', 'expense')];
  const line = { id: 'a', date: '2026-01-20', description: 'TEST EPAYMENT ACH PMT', amount: -5000000000n, accountId: 'bank' };
  const twins = new Map([['a', { number: 70, date: '2026-01-18', between: '20000010 Test Card and 10000000 Checking Account' , entryId: 'e1', same: false, otherAccountId: 'bank' }]]);
  const withTwin = suggest({ lines: [line], accounts, matches: new Map(), history: [], twins }).proposals[0]!;
  assert.match(withTwin.reason, /^Possibly a duplicate: entry #70 of 2026-01-18/);
  assert.equal(withTwin.confidence, 'low');
  assert.doesNotMatch(suggest({ lines: [line], accounts, matches: new Map(), history: [] }).proposals[0]!.reason, /duplicate/);
});
