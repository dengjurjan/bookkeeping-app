// Column widths a person sets are kept, and come back the next time the table is drawn.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { SortTable } from '../src/SortTable.tsx';

afterEach(() => { cleanup(); localStorage.clear(); });
const table = () => <SortTable widthKey="t"><thead><tr><th>Name</th><th>Amount</th></tr></thead><tbody><tr><td>a</td><td>1</td></tr></tbody></SortTable>;
const widths = () => [...document.querySelectorAll('col')].map((c) => (c as HTMLElement).style.width);

test('a column set by the arrow keys stays that wide the next time, and sorting is left alone', () => {
  render(table());
  assert.equal(widths().length, 0, 'nothing is fixed until a column is changed');
  fireEvent.keyDown(screen.getByRole('separator', { name: 'Width of Name' }), { key: 'ArrowRight' });
  assert.deepEqual(widths(), ['76px', '60px']); // the test page has no layout, so every column starts at the least width
  cleanup();
  render(table());
  assert.deepEqual(widths(), ['76px', '60px'], 'kept for the next session');
  fireEvent.click(screen.getByRole('separator', { name: 'Width of Name' }));
  assert.ok(!document.querySelector('th[aria-sort="ascending"]'), 'the edge is not the sort button');
});

test('a double-click on the edge fits that column and leaves the others', () => {
  localStorage.setItem('cols.t', '[300,120]');
  render(table());
  fireEvent.doubleClick(screen.getByRole('separator', { name: 'Width of Name' }));
  assert.deepEqual(widths(), ['60px', '120px']); // no layout in the test page: what it holds measures as the least width
});

test('a damaged saved value is ignored', () => {
  localStorage.setItem('cols.t', '{"not":"a list"}');
  render(table());
  assert.equal(widths().length, 0);
});
