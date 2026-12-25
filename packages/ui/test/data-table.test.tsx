// The shared data table: how its columns sort (text, number, exact amounts, dates, empty values last, ties kept in order), what its headers say to a screen reader,
// and the Journal list (the first screen on it) sorting by a header, cycling back to the original order, and a Shift-click range following the order on screen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { render, cleanup, screen, waitFor } from '@testing-library/react';
import { api } from '../src/api.ts';
import { sortRows, compareBy, DataTable, useDataTable, type Column } from '../src/DataTable.tsx';
import { start, shown, btn, type Flow } from './flow.tsx';

type R = { id: string; name: string | null; n: number | null; amt: string | null; d: string | null };
const cols: Column<R>[] = [
  { key: 'name', cell: (r) => r.name, sort: 'text', value: (r) => r.name },
  { key: 'n', cell: (r) => r.n, sort: 'number', value: (r) => r.n },
  { key: 'amt', cell: (r) => r.amt, sort: 'amount', value: (r) => r.amt },
  { key: 'd', cell: (r) => r.d, sort: 'date', value: (r) => r.d },
  { key: 'act', cell: () => null },
];
const rows: R[] = [
  { id: 'a', name: 'beta', n: 10, amt: '1000.5', d: '2026-03-01' },
  { id: 'b', name: 'Alpha', n: 9, amt: '-5', d: '2025-12-31' },
  { id: 'c', name: null, n: null, amt: null, d: null },
  { id: 'd', name: 'alpha 10', n: 2, amt: '1000.25', d: '2026-03-01' },
  { id: 'e', name: 'alpha 9', n: 2, amt: '9', d: '2026-01-15' },
];
const ids = (sort: { key: string; dir: 'asc' | 'desc' } | null) => sortRows(rows, cols, sort).map((r) => r.id).join('');

test('columns sort by their own kind of value, empty values last either way, ties in the order they came', () => {
  assert.equal(ids(null), 'abcde', 'no sort keeps the order');
  assert.equal(ids({ key: 'name', dir: 'asc' }), 'bedac', 'text ignores case and reads numbers as numbers (9 before 10)');
  assert.equal(ids({ key: 'name', dir: 'desc' }), 'adebc', 'empty stays last when descending');
  assert.equal(ids({ key: 'n', dir: 'asc' }), 'debac', 'ties (d, e) keep their order');
  assert.equal(ids({ key: 'n', dir: 'desc' }), 'abdec', 'ties keep their order descending too');
  assert.equal(ids({ key: 'amt', dir: 'asc' }), 'bedac', 'amounts compare exactly, not as text ("1000.25" vs "9")');
  assert.equal(ids({ key: 'amt', dir: 'desc' }), 'adebc');
  assert.equal(ids({ key: 'd', dir: 'asc' }), 'beadc', 'dates in calendar order');
  assert.equal(ids({ key: 'act', dir: 'asc' }), 'abcde', 'a column that cannot sort leaves the order alone');
  assert.equal(ids({ key: 'nope', dir: 'asc' }), 'abcde');
  assert.ok(compareBy('amount', '0.000001', '0') > 0, 'the smallest unit is not lost');
});

const draft = (w: Flow, date: string, memo: string, amount: string) => api('POST', '/api/entries', { date, memo, lines: [{ accountId: w.acct('6100'), debit: amount, credit: '0', memo: '' }, { accountId: w.acct('1000'), debit: '0', credit: amount, memo: '' }] });
const memos = () => [...document.querySelectorAll('tbody tr td:nth-child(3)')].map((c) => c.textContent);
const head = (name: string) => screen.getByRole('button', { name: `Sort by ${name}` });
const sortOf = (name: string) => head(name).closest('th')!.getAttribute('aria-sort');

test('the Journal sorts by a header: ascending, descending, then back to the original order; the arrow and aria-sort say so', async (t) => {
  const w = await start(t, { name: 'Sort Co' });
  await draft(w, '2026-05-03', 'cherry', '300');
  await draft(w, '2026-05-01', 'apple', '1000');
  await draft(w, '2026-05-02', 'banana', '25.5');
  await w.go('Accounting', 'Journal');
  await shown('cherry');
  const original = memos();
  assert.equal(original.length, 3);
  assert.equal(sortOf('Memo'), 'none');

  await w.user.click(head('Memo'));
  assert.deepEqual(memos(), ['apple', 'banana', 'cherry']);
  assert.equal(sortOf('Memo'), 'ascending');
  assert.equal(sortOf('Date'), 'none', 'only the sorted column is marked');
  await w.user.click(head('Memo'));
  assert.deepEqual(memos(), ['cherry', 'banana', 'apple']);
  assert.equal(sortOf('Memo'), 'descending');
  await w.user.click(head('Memo'));
  assert.deepEqual(memos(), original, 'a third click returns to the original order');
  assert.equal(sortOf('Memo'), 'none');

  await w.user.click(head('Amount'));
  assert.deepEqual(memos(), ['banana', 'cherry', 'apple'], '25.5, 300, 1000 as amounts (as text 1000 would come first)');
  await w.user.click(head('Date'));
  assert.deepEqual(memos(), ['apple', 'banana', 'cherry'], 'choosing another column replaces the sort');
});

test('on the Journal, a Shift-click range follows the order on screen, and the search still filters a sorted list', async (t) => {
  const w = await start(t, { name: 'Range Co' });
  await draft(w, '2026-05-01', 'apple', '10');
  await draft(w, '2026-05-02', 'banana', '20');
  await draft(w, '2026-05-03', 'cherry', '30');
  await draft(w, '2026-05-04', 'date', '40');
  await w.go('Accounting', 'Journal');
  await shown('date');
  await w.user.click(head('Amount'));
  await w.user.click(head('Amount')); // largest first: date, cherry, banana, apple
  assert.deepEqual(memos(), ['date', 'cherry', 'banana', 'apple']);
  const row = (m: string) => screen.getByText(m, { selector: 'td' }).closest('tr') as HTMLElement;
  await w.user.click(row('date'));
  await w.user.keyboard('{Shift>}');
  await w.user.click(row('banana'));
  await w.user.keyboard('{/Shift}');
  const chosen = [...document.querySelectorAll('tr.selected td:nth-child(3)')].map((c) => c.textContent).sort();
  assert.deepEqual(chosen, ['banana', 'cherry', 'date'], 'the three rows between them on screen, not by date');
  await waitFor(() => { if (btn(/Change account/).textContent !== 'Change account (3)') throw new Error('count'); });
  // the search narrows a sorted list and keeps its order
  await w.user.type(screen.getByLabelText('Search journal entries'), 'banan');
  await waitFor(() => { if (memos().join() !== 'banana') throw new Error(memos().join()); });
});

const headed: Column<R>[] = cols.map((c) => ({ ...c, header: c.key }));
function Empty({ text, columns = headed, inline }: { text: string; columns?: Column<R>[]; inline?: boolean }) {
  const table = useDataTable<R>([], columns);
  return <DataTable table={table} rowKey={(r) => r.id} empty={text} inline={inline} />;
}

test('an empty list keeps its column headers and says why in one row that spans them', () => {
  render(<Empty text="Nothing here yet." />);
  try {
    assert.equal(document.querySelectorAll('thead th').length, cols.length, 'every header is still there');
    const rowsShown = document.querySelectorAll('tbody tr');
    assert.equal(rowsShown.length, 1);
    assert.equal(rowsShown[0]!.textContent, 'Nothing here yet.');
    assert.equal(rowsShown[0]!.querySelector('td')!.colSpan, cols.length);
    assert.ok(document.querySelector('.scrolltable'), 'a list screen is framed and scrolls');
  } finally { cleanup(); }
});

test('an inline list has no frame, and a table with no header text has no header row', () => {
  render(<Empty text="Nothing." columns={cols} inline />);
  try {
    assert.equal(document.querySelector('.scrolltable'), null, 'no frame of its own');
    assert.ok(document.querySelector('table.inlinetable'));
    assert.equal(document.querySelector('thead'), null, 'no column has header text, so there is no header row');
  } finally { cleanup(); }
});

function WithDetail({ open }: { open: string | null }) {
  const table = useDataTable<R>(rows, headed);
  return <DataTable table={table} rowKey={(r) => r.id} detail={(r) => (open === r.id ? <span>panel for {r.id}</span> : null)} />;
}

test('a row can have a panel under it that spans the columns, and only the row that asks for one has it', () => {
  render(<WithDetail open="c" />);
  try {
    const panels = [...document.querySelectorAll('tbody tr')].filter((tr) => tr.textContent === 'panel for c');
    assert.equal(panels.length, 1);
    assert.equal((panels[0]!.querySelector('td') as HTMLTableCellElement).colSpan, headed.length);
    assert.equal(document.querySelectorAll('tbody tr').length, rows.length + 1, 'one extra row, not one per line');
    assert.equal(panels[0]!.previousElementSibling!.querySelector('td')!.textContent, '', 'the panel follows its own line (c has no name)');
  } finally { cleanup(); }
});
