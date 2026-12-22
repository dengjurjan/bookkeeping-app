// "Filters" on the Journal: the list shows From (credited) and To (debited) accounts, and a slide-out narrows it by status, date, From account, To account, kind and source.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screen, waitFor, within } from '@testing-library/react';
import { api } from '../src/api.ts';
import { start, shown, type Flow } from './flow.tsx';

const entry = (w: Flow, date: string, memo: string, to: string, from: string) =>
  api('POST', '/api/entries', { date, memo, lines: [{ accountId: w.acct(to), debit: '10', credit: '0', memo: '' }, { accountId: w.acct(from), debit: '0', credit: '10', memo: '' }] });
const rows = () => [...document.querySelectorAll('tbody tr')].map((r) => r.textContent ?? '');

test('the Journal shows From and To accounts and the filters narrow the list', async (t) => {
  const w = await start(t, { name: 'Journal Filter Co' });
  await entry(w, '2026-03-01', 'rent march', '6100', '1000');
  await entry(w, '2026-04-01', 'supplies april', '1200', '3000');
  const posted = (await api<any[]>('GET', '/api/entries')).find((e) => e.memo === 'rent march');
  await api('POST', `/api/entries/${posted.id}/post`);
  await w.go('Accounting', 'Journal');
  await shown('supplies april');
  const header = [...document.querySelectorAll('thead th')].map((h) => h.textContent);
  assert.ok(header.some((h) => /^From/.test(h ?? '')) && header.some((h) => /^To/.test(h ?? '')), 'From and To columns');
  const rent = () => rows().find((r) => r.includes('rent march'));
  assert.match(rent()!, /Cash and Bank/, 'From is the credited account');

  await w.user.click(screen.getByRole('button', { name: /^Filters/ }));
  const panel = await screen.findByRole('complementary', { name: 'Filters' });
  const heads = within(panel).getAllByRole('button', { expanded: false }).map((b) => b.textContent?.replace(/[▸\d]/g, '').trim());
  assert.deepEqual(heads, ['Status', 'Date', 'From account', 'To account', 'Kind', 'Source']);

  await w.user.click(within(panel).getByRole('button', { name: /^Status/ }));
  await w.user.click(within(panel).getByLabelText('Posted'));
  await waitFor(() => { assert.ok(rent()); assert.equal(rows().some((r) => r.includes('supplies april')), false); });

  // untick Posted, then narrow by the account debited
  await w.user.click(within(panel).getByLabelText('Posted'));
  await waitFor(() => assert.ok(rows().some((r) => r.includes('supplies april'))));
  await w.user.click(within(panel).getByRole('button', { name: /^To account/ }));
  assert.equal(within(panel).queryByLabelText('Posted'), null, 'one section open at a time');
  await w.user.click(within(panel).getByLabelText('1200 · Inventory'));
  await waitFor(() => { assert.ok(rows().some((r) => r.includes('supplies april'))); assert.equal(rows().some((r) => r.includes('rent march')), false); });
  // From account: the one credited by the other entry leaves nothing
  await w.user.click(within(panel).getByRole('button', { name: /^From account/ }));
  await w.user.click(within(panel).getByLabelText('1000 · Cash and Bank'));
  await waitFor(() => assert.equal(rows().some((r) => r.includes('supplies april') || r.includes('rent march')), false));
  await w.user.click(within(panel).getByRole('button', { name: 'Clear filters' }));
  await waitFor(() => assert.ok(rent() && rows().some((r) => r.includes('supplies april'))));
  assert.deepEqual(w.seenErrors, []);
});
