// "Filters" on the Accounts screen: a button left of the search opens a slide-out with an accordion (Type, Cash Flow, Tax Category, Status, Archived);
// ticking a box narrows the list at once, and the default still hides archived accounts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screen, waitFor, within } from '@testing-library/react';
import { start } from './flow.tsx';

test('Filters opens an accordion slide-out and narrows the account list', async (t) => {
  const w = await start(t, { name: 'Filter Co' });
  await w.go('Accounting', 'Accounts');
  const open = await screen.findByRole('button', { name: /^Filters/ });
  const search = screen.getByRole('searchbox', { name: 'Search accounts' });
  assert.equal(open.compareDocumentPosition(search) & Node.DOCUMENT_POSITION_FOLLOWING, Node.DOCUMENT_POSITION_FOLLOWING, 'the button is left of the search');
  await w.user.click(open);
  const panel = await screen.findByRole('complementary', { name: 'Filters' });
  const heads = within(panel).getAllByRole('button', { expanded: false }).map((b) => b.textContent?.replace(/[▸\d]/g, '').trim());
  assert.deepEqual(heads, ['Type', 'Cash Flow', 'Tax Category', 'Status', 'Archived']);

  await w.user.click(within(panel).getByRole('button', { name: /^Type/ }));
  await w.user.click(within(panel).getByLabelText('Revenue'));
  await waitFor(() => { assert.ok(screen.queryByText('Sales Revenue')); assert.equal(screen.queryByText('Cash and Bank'), null); });
  assert.match(screen.getByRole('button', { name: /^Filters/ }).textContent ?? '', /1$/);

  await w.user.click(within(panel).getByRole('button', { name: /^Archived/ }));
  assert.equal(within(panel).queryByLabelText('Revenue'), null, 'opening another section closed Type');
  await w.user.click(within(panel).getByLabelText('Only archived'));
  await waitFor(() => assert.equal(screen.queryByText('Sales Revenue'), null));
  await w.user.click(within(panel).getByRole('button', { name: 'Clear filters' }));
  await waitFor(() => assert.equal(within(panel).getByRole('button', { name: 'Clear filters' }).hasAttribute('disabled'), true));
  assert.deepEqual(w.seenErrors, []);
});
