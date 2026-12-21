// Dropping a statement on the Bank page when several accounts could be the one: a drop-down offers the likely accounts first, then every other
// bank, cash, card and liability account in groups, so a statement read as the wrong kind can still go to the right account. (Synthetic file.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { api } from '../src/api.ts';
import { start, shown, btn } from './flow.tsx';

process.env.BOOKS_NO_AI = '1';
const CSV = ['Date,Description,Amount,Balance', '2026-05-02,Opening deposit,1000.00,1000.00', '2026-05-09,SHELL OIL 5512,-80.50,919.50'].join('\n');

test('the chooser is a drop-down: likely accounts first, then the other assets and the liabilities; a card can be picked for a file read as a bank statement', async (t) => {
  const w = await start(t, { name: 'Drop Co' });
  await api('POST', '/api/accounts', { code: '1050', name: 'Second checking', type: 'asset', cashFlow: 'cash' });
  await api('POST', '/api/accounts', { code: '2310', name: 'Test Card 4444', type: 'liability' });
  await w.go('Accounting', 'Bank');
  const zone = await waitFor(() => { const z = document.querySelector('.billdrop'); if (!z) throw new Error('no drop zone'); return z as HTMLElement; });
  const file = new File([CSV], 'checking_x1234.csv', { type: 'text/csv' });
  fireEvent.drop(zone, { dataTransfer: { files: [file], types: ['Files'] } });
  const dlg = await screen.findByRole('dialog', { name: 'Which account is this statement for?' });
  assert.equal(within(dlg).queryAllByRole('radio').length, 0, 'no radio buttons any more');
  const box = within(dlg).getByRole('combobox', { name: 'Account' });
  await w.user.click(box);
  const list = await screen.findByRole('listbox');
  const text = list.textContent ?? '';
  assert.match(text, /Likely bank accounts/);
  assert.match(text, /Credit cards and other liabilities/);
  assert.match(text, /2310 · Test Card 4444/, 'a card is offered although the file reads as a bank statement');
  assert.ok(text.indexOf('Likely bank accounts') < text.indexOf('Credit cards and other liabilities'));
  await w.user.click(within(list).getByText(/2310 · Test Card 4444/));
  await w.user.click(btn('Continue'));
  await shown('Import a statement');
  assert.deepEqual(w.seenErrors, []);
});
