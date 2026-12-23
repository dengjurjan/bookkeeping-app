import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatCode, parseCode } from '../src/AccountCodeInput.tsx';

test('an eight-digit account code is shown as ####-#### and stored without the hyphen', () => {
  assert.equal(formatCode('10000001'), '1000-0001');
  assert.equal(formatCode('10000'), '1000-0');
  assert.equal(formatCode('1000'), '1000');
  assert.equal(formatCode('A-12'), 'A-12');
  assert.equal(parseCode('1000-0001'), '10000001');
  assert.equal(parseCode('1000-'), '1000');
  assert.equal(parseCode('AB-12'), 'AB-12');
  assert.equal(parseCode(formatCode('20000002')), '20000002');
});

import { suggestCode } from '../src/StatementDrop.tsx';

const chart = [
  { code: '10000001', name: 'Checking SYB', type: 'asset' },
  { code: '60000020', name: 'Fuel - WAWA', type: 'expense' },
  { code: '60000040', name: 'Shopping - Target', type: 'expense' },
  { code: '60000041', name: 'Shopping - Costco', type: 'expense' },
  { code: '60000050', name: 'Travel', type: 'expense' },
];

test('a new account named "Family - Entity" goes right after its family; a new family gets the next free step of ten in the type\'s block', () => {
  assert.equal(suggestCode('Fuel - QT', 'expense', chart), '60000021');
  assert.equal(suggestCode('shopping - Bass Pro Shops', 'expense', chart), '60000042');
  assert.equal(suggestCode('Sports - Zach', 'expense', chart), '60000000');
  assert.equal(suggestCode('Gifts', 'revenue', chart), '40000000');
  assert.equal(suggestCode('Savings', 'asset', chart), '10000000');
});

test('with no type chosen an existing family still shows its place, otherwise nothing is offered; a full family falls back to the block', () => {
  assert.equal(suggestCode('Fuel - QT', '', chart), '60000021');
  assert.equal(suggestCode('Sports - Zach', '', chart), null);
  const full = Array.from({ length: 10 }, (_, i) => ({ code: String(60000030 + i), name: `Dining - R${i}`, type: 'expense' }));
  assert.equal(suggestCode('Dining - New', 'expense', [...chart, ...full]), '60000000');
});

import { typeForCode } from '../src/StatementDrop.tsx';

test('the first digit of a code names its type', () => {
  assert.equal(typeForCode('10000001'), 'asset');
  assert.equal(typeForCode('2300'), 'liability');
  assert.equal(typeForCode('30000000'), 'equity');
  assert.equal(typeForCode('40000000'), 'revenue');
  assert.equal(typeForCode('60000020'), 'expense');
  assert.equal(typeForCode('5000'), 'expense');
  assert.equal(typeForCode('6'), null);
  assert.equal(typeForCode('A600'), null);
});
