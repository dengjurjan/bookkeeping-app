// Every list in the app is a DataTable (one look, sortable headers, the same empty message). A raw <table> is allowed only where the table is not a list,
// and each file that still has one is named here with how many and why. A new raw <table> fails this test until it is either a DataTable or named here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const PLAIN: Record<string, { count: number; why: string }> = {
  'DataTable.tsx': { count: 2, why: 'the shared component itself' },
  'SortTable.tsx': { count: 1, why: 'the other shared component: sorting for hand-written tables' },
  'Bank.tsx': { count: 1, why: 'the import summary: key and value, no header row' },
  'BillDrop.tsx': { count: 1, why: 'the result log of a drop: several lines of text per file, no header row' },
  'Company.tsx': { count: 1, why: 'key and value: the open company\u2019s name, file and folder' },
  'Purchases.tsx': { count: 2, why: 'key and value blocks with no header row' },
  'Reconcile.tsx': { count: 1, why: 'a key and value summary with no header row' },
  'Reports2.tsx': { count: 2, why: 'key and value proof blocks with no header row' },
  'Sales.tsx': { count: 1, why: 'a key and value block with no header row' },
};

test('a raw <table> is only in the files named here, as many as named, each with its reason', () => {
  const src = new URL('../src/', import.meta.url);
  const found: Record<string, number> = {};
  for (const f of readdirSync(src).filter((x) => x.endsWith('.tsx'))) {
    const n = (readFileSync(new URL(f, src), 'utf8').match(/<table[\s>]/g) ?? []).length;
    if (n > 0) found[f] = n;
  }
  const expected = Object.fromEntries(Object.entries(PLAIN).map(([f, p]) => [f, p.count]));
  assert.deepEqual(found, expected, 'a list belongs in a DataTable; if this one is not a list, name it in PLAIN with the reason');
  for (const [f, p] of Object.entries(PLAIN)) assert.ok(p.why.length > 20, `${f} needs a reason`);
});

test('no table with a header row is written by hand: it is a DataTable or a SortTable, so every table can be sorted', () => {
  const src = new URL('../src/', import.meta.url);
  for (const f of readdirSync(src).filter((x) => x.endsWith('.tsx') && x !== 'DataTable.tsx' && x !== 'SortTable.tsx'))
    for (const m of readFileSync(new URL(f, src), 'utf8').matchAll(/<table[\s>][\s\S]*?<\/table>/g)) assert.ok(!m[0].includes('<thead'), `${f} has a table with headers that cannot be sorted`);
});
