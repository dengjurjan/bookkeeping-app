// "Filters" on the Journal: the list shows From (credited) and To (debited) accounts, and a slide-out narrows it by date, From account, To account, kind and source.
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
  await entry(w, '2026-04-02', 'cash april', '6100', '1000');
  const posted = (await api<any[]>('GET', '/api/entries')).find((e) => e.memo === 'rent march');
  await api('POST', `/api/entries/${posted.id}/post`);
  await w.go('Accounting', 'Journal');
  await shown('supplies april');
  const header = [...document.querySelectorAll('thead th')].map((h) => h.textContent);
  assert.ok(header.some((h) => /^From/.test(h ?? '')) && header.some((h) => /^To/.test(h ?? '')), 'From and To columns');
  const rent = () => rows().find((r) => r.includes('rent march'));
  assert.match(rent()!, /Cash and Bank/, 'From is the credited account');

  await w.user.click(screen.getByRole('tab', { name: 'Drafts (2)' }));
  await waitFor(() => assert.equal(rows().some((r) => r.includes('rent march')), false, 'the posted entry is not among the drafts'));
  const has = (memo: string) => rows().some((r) => r.includes(memo));
  await w.user.click(screen.getByRole('button', { name: /^Filters/ }));
  assert.ok(document.querySelector('main')!.classList.contains('filtering'), 'the list makes room for the panel');
  const panel = await screen.findByRole('complementary', { name: 'Filters' });
  const heads = within(panel).getAllByRole('button', { expanded: false }).map((b) => b.textContent?.replace(/[▸\d]/g, '').trim());
  assert.deepEqual(heads, ['Date', 'From account', 'To account', 'Kind', 'Source'], 'status is chosen by the tabs, not here');

  await w.user.click(within(panel).getByRole('button', { name: /^To account/ }));
  await w.user.click(within(panel).getByLabelText('1200 · Inventory'));
  await waitFor(() => { assert.ok(has('supplies april')); assert.equal(has('cash april'), false); });
  for (const n of ['All (1)', 'Drafts (1)', 'Posted (0)']) assert.ok(screen.getByRole('tab', { name: n }), `the tabs follow the filter: ${n}`);
  // From account: the one credited by the other draft leaves nothing
  await w.user.click(within(panel).getByRole('button', { name: /^From account/ }));
  assert.equal(within(panel).queryByLabelText('1200 · Inventory'), null, 'one section open at a time');
  await w.user.click(within(panel).getByLabelText('1000 · Cash and Bank'));
  await waitFor(() => assert.equal(has('supplies april') || has('cash april'), false));
  await w.user.click(within(panel).getByRole('button', { name: 'Clear filters' }));
  await waitFor(() => assert.ok(has('supplies april') && has('cash april')));
  // the choices offered come from every entry, not only the ones the tab or the filters leave showing
  await w.user.click(within(panel).getByRole('button', { name: /^To account/ }));
  await w.user.click(within(panel).getByLabelText('1200 · Inventory'));
  await w.user.click(within(panel).getByRole('button', { name: 'Close' }));
  assert.equal(document.querySelector('main')!.classList.contains('filtering'), false);
  await w.user.click(screen.getByRole('tab', { name: 'Posted (0)' })); // the filter is still on, so the count says so
  await w.user.click(screen.getByRole('button', { name: /^Filters/ }));
  const again = await screen.findByRole('complementary', { name: 'Filters' });
  await w.user.click(within(again).getByRole('button', { name: /^To account/ }));
  for (const label of ['1200 · Inventory', /^6100 · /]) assert.ok(within(again).getByLabelText(label), `${label} is still offered`);
  assert.deepEqual(w.seenErrors, []);
});
