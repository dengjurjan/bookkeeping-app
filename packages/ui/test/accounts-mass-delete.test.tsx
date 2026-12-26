// Accounts screen: several accounts are picked (click, Ctrl-click, Shift-click) and deleted together, after one confirmation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { start } from './flow.tsx';
import { api } from '../src/api.ts';

test('several accounts are selected and deleted together', async (t) => {
  const w = await start(t, { name: 'Picking Co' });
  for (const [code, name] of [['8801', 'Zeta One'], ['8802', 'Zeta Two'], ['8803', 'Zeta Three']]) await api('POST', '/api/accounts', { code, name, type: 'expense' });
  await w.reload();
  await w.go('Accounting', 'Accounts');
  const search = await screen.findByRole('searchbox', { name: 'Search accounts' });
  await w.user.type(search, 'Zeta');
  await waitFor(() => assert.ok(screen.getByText('Zeta Three')));
  assert.equal(screen.getByRole('button', { name: /^Delete/ }).hasAttribute('disabled'), true, 'nothing selected yet');
  fireEvent.click(screen.getByText('Zeta One'), { ctrlKey: true });
  fireEvent.click(screen.getByText('Zeta Two'), { ctrlKey: true });
  await w.user.click(screen.getByRole('button', { name: 'Delete (2)' }));
  const sure = await screen.findByRole('dialog');
  assert.match(sure.textContent ?? '', /Delete 2 accounts\?/);
  await w.user.click(within(sure).getByRole('button', { name: 'Delete' }));
  await waitFor(() => { assert.ok(!screen.queryByText('Zeta One'), 'One is still there'); assert.ok(!screen.queryByText('Zeta Two'), 'Two is still there'); });
  assert.ok(screen.getByText('Zeta Three'), 'the unselected account stays');
  assert.deepEqual(w.seenErrors, []);
});
