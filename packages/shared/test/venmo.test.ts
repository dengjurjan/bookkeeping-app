import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readVenmo } from '../src/venmo.ts';

const HEAD = ',ID,Datetime,Type,Status,Note,From,To,Amount (total),Funding Source,Destination,Beginning Balance,Ending Balance';
const file = ['Account Statement - (@sample) ,,,,,,,,,,,,', 'Account Activity,,,,,,,,,,,,', HEAD,
  ',,,,,,,,,,,$20.00,',
  ',1,2026-01-03T10:00:00,Payment,Complete,Lunch,Pat Sample,Lee Example,- $12.50,Sample Card,,,',
  ',2,2026-01-04T10:00:00,Payment,Complete,"Gift, again",Pat Sample,Kim Example,- $5.00,Venmo balance,,,',
  ',3,2026-01-05T10:00:00,Charge,Complete,Rent,Ari Example,Pat Sample,"- $1,000.00",Sample Card,,,',
  ',4,2026-01-06T10:00:00,Payment,Failed,Nope,Pat Sample,Kim Example,- $9.00,Sample Card,,,',
  ',,,,,,,,,,,,$15.00'].join('\n');

test('a Venmo statement: every payment, a funding line for each one paid from outside, and it adds up', () => {
  const v = readVenmo(file)!;
  assert.deepEqual([v.opening, v.closing, v.funded, v.skipped], ['20.00', '15.00', 2, 1]);
  assert.deepEqual(v.csv.split('\n').slice(1), [
    '2026-01-03,"Venmo funding from Sample Card",12.50',
    '2026-01-03,"Payment · Lee Example · Lunch",-12.50',
    '2026-01-04,"Payment · Kim Example · Gift, again",-5.00',
    '2026-01-05,"Venmo funding from Sample Card",1000.00',
    '2026-01-05,"Charge · Ari Example · Rent",-1000.00',
  ]);
});

test('any other file is left alone', () => {
  assert.equal(readVenmo('Date,Description,Amount\n2026-01-03,Coffee,-4.00'), null);
});
