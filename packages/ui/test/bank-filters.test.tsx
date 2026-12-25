// "Filters" on the Bank screen: a slide-out narrows the statements list by status, date, account and file type, together with the search.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screen, waitFor, within } from '@testing-library/react';
import { api } from '../src/api.ts';
import { start, shown } from './flow.tsx';

process.env.BOOKS_NO_AI = '1';
const MAP = { skipRows: 1, dateColumn: 0, dateFormat: 'ymd', descriptionColumns: [1], amount: { kind: 'signed', column: 2, positiveIs: 'in' }, balanceColumn: null, numberStyle: 'us' };

test('the Bank filters narrow the statements by date, account and status, and Clear filters brings them back', async (t) => {
  const w = await start(t, { name: 'Bank Filter Co' });
  await api('POST', '/api/accounts', { code: '1010', name: 'Savings', type: 'asset', subtype: 'cash' });
  const savings = (await api<any[]>('GET', '/api/accounts')).find((a) => a.code === '1010').id;
  const load = (accountId: string, filename: string, date: string) => api('POST', '/api/bank/statements', { accountId, filename, csv: `Date,Description,Amount\n${date},Deposit ${filename},10.00`, mapping: MAP, openingBalance: '0.00', closingBalance: '10.00' });
  await load(w.acct('1000'), 'march.csv', '2026-03-05');
  await load(savings, 'april.csv', '2026-04-05');
  const line = (await api<any>('GET', '/api/bank/lines')).lines.find((l: any) => l.description.includes('march'));
  await api('POST', `/api/bank/lines/${line.id}/ignore`, { reason: 'not ours' });
  await w.go('Accounting', 'Bank');
  await shown('april.csv');
  const files = () => [...document.querySelectorAll('tbody tr td:nth-child(2)')].map((c) => c.textContent).sort().join();
  assert.equal(files(), 'april.csv,march.csv');

  await w.user.click(screen.getByRole('button', { name: /^Filters/ }));
  const panel = await screen.findByRole('complementary', { name: 'Filters' });
  const open = (title: string) => w.user.click(within(panel).getByRole('button', { name: new RegExp(`^▸?${title}`) }));
  const heads = within(panel).getAllByRole('button', { expanded: false }).map((b) => b.textContent?.replace(/[▸\d]/g, '').trim());
  assert.deepEqual(heads, ['Status', 'Date', 'Account', 'File type']);

  await open('Status');
  await w.user.click(within(panel).getByLabelText('Waiting'));
  await waitFor(() => assert.equal(files(), 'april.csv'));
  await w.user.click(within(panel).getByLabelText('Waiting'));
  await w.user.click(within(panel).getByLabelText('All decided'));
  await waitFor(() => assert.equal(files(), 'march.csv'));
  await open('Account');
  await w.user.click(within(panel).getByLabelText(/Savings/));
  await shown('No statements match the filters.');
  await w.user.click(within(panel).getByRole('button', { name: 'Clear filters' }));
  await waitFor(() => assert.equal(files(), 'april.csv,march.csv'));
  await open('Date');
  await w.user.type(within(panel).getByLabelText('From'), '04/01/2026');
  await waitFor(() => assert.equal(files(), 'april.csv'));
  // the choice is kept: leave the page and come back, and it is still on
  await w.go('Accounting', 'Periods');
  await w.go('Accounting', 'Bank');
  await shown('april.csv');
  assert.equal(files(), 'april.csv');
  assert.ok(Object.keys(localStorage).some((k) => k.endsWith(':Bank Filter Co:bank')), 'saved on this computer, so it outlasts the session');
  assert.deepEqual(w.seenErrors, []);
});
