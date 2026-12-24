// The accounts list groups 8-digit codes by thousand: xxxx-x000 is the header, the rest of the thousand its items; a group starts collapsed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupRows, isHeaderCode } from '../src/accountGroups.ts';

const rows = ['1000', '60000000', '60000001', '60000002', '60001000', '60001001', '60002001'].map((code) => ({ code }));

test('a header stands for its items until it is opened', () => {
  const g = groupRows(rows, new Set(), false);
  assert.deepEqual(g.rows.map((r) => r.code), ['1000', '60000000', '60001000', '60002001']); // 60002001 has no header: a plain row
  assert.equal(g.items.get('60000'), 2);
  assert.equal(g.items.get('60001'), 1);
  assert.deepEqual(groupRows(rows, new Set(['60000']), false).rows.map((r) => r.code), ['1000', '60000000', '60000001', '60000002', '60001000', '60002001']);
});

test('while searching every matching row shows; short codes never group', () => {
  assert.equal(groupRows(rows, new Set(), true).rows.length, rows.length);
  assert.equal(isHeaderCode('6000'), false);
  assert.equal(isHeaderCode('60001000'), true);
  assert.equal(isHeaderCode('60001001'), false);
});
