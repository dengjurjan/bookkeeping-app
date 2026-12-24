import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupNames, matchingGroups } from '../src/GroupNameInput.tsx';

const accts = [['60000000', 'Groceries'], ['60000001', 'Groceries - Walmart'], ['60001000', 'Shopping'], ['60001001', 'Shopping - Ulta'], ['6100', 'Fuel - QT'], ['1000', 'Cash']].map(([code, name]) => ({ code: code!, name: name! }));

test('group names are the headers and the first part of "Group - Entity" names, once each', () => {
  assert.deepEqual(groupNames(accts), ['Fuel', 'Groceries', 'Shopping']);
});

test('typing matches group names until the dash is typed', () => {
  const g = groupNames(accts);
  assert.deepEqual(matchingGroups('sh', g), ['Shopping']);
  assert.deepEqual(matchingGroups('o', g), ['Groceries', 'Shopping']);
  assert.deepEqual(matchingGroups('', g), []);
  assert.deepEqual(matchingGroups('Shopping - ', g), []);
});
