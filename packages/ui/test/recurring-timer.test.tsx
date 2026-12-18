// The automatic run on the Recurring screen (KP-9): off until an owner switches it on (after being told what it does), then the screen shows the
// last run: what it made, what it could not, and when. The engine does the running; the test makes the host's timer tick by hand.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, startEngine } from './harness.tsx';
import { render, screen, waitFor, cleanup, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App.tsx';
import { api } from '../src/api.ts';
import { appAdmin } from '../src/appAdmin.ts';
import { Toaster } from '../src/Toast.tsx';
import { StepUpHost } from '../src/StepUp.tsx';

const shown = (text: string | RegExp) => waitFor(() => { if (!screen.queryByText(text)) throw new Error(`"${String(text)}" is not on screen`); }, { timeout: 8000 });

test('the automatic run is off by default, is switched on after a plain warning, and shows what the last run made and what failed', async (t) => {
  const e = await startEngine((ws) => { ws.create({ name: 'Timer Co', owner: ADMIN }); ws.close(); });
  t.after(async () => { cleanup(); appAdmin.clear(); sessionStorage.clear(); await e.close(); });
  const user = userEvent.setup({ delay: null });
  render(<><App /><Toaster /><StepUpHost /></>);
  await user.type(await screen.findByLabelText('Username'), ADMIN.username);
  await user.type(screen.getByLabelText('Password'), ADMIN.password);
  await user.click(screen.getByText('Sign in', { selector: 'button' }));
  await shown('Choose a company');
  await user.click(await screen.findByText('Open', { selector: 'button' }));
  await screen.findAllByTitle('Dashboard');

  const accounts = await api<any[]>('GET', '/api/accounts');
  const good = await api<any>('POST', '/api/customers', { name: 'Acme Ltd' });
  const bad = await api<any>('POST', '/api/customers', { name: 'Gone Ltd' });
  const line = { description: 'Retainer', quantity: '1', unitPrice: '100', revenueAccountId: accounts.find((a) => a.code === '4000').id, taxRateId: null };
  await api('POST', '/api/recurring', { kind: 'invoice', name: 'Acme retainer', frequency: 'monthly', startDate: '2026-01-01', mode: 'draft', payload: { customerId: good.id, lines: [line] } });
  await api('POST', '/api/recurring', { kind: 'invoice', name: 'Gone retainer', frequency: 'monthly', startDate: '2026-01-01', mode: 'draft', payload: { customerId: bad.id, lines: [line] } });
  await api('PUT', `/api/customers/${bad.id}/archived`, { archived: true }).catch(() => api('POST', `/api/customers/${bad.id}/archive`, {}));

  const open = async () => {
    await user.click((await screen.findAllByTitle('Accounting'))[0]);
    await user.click(within(await screen.findByRole('group', { name: 'Accounting' })).getByText(/^Recurring/));
    return within(await screen.findByLabelText('Automatic run'));
  };
  let card = await open();
  await card.findByText('off');
  await card.findByText(/Nothing is created until someone presses Run what is due/);
  // nothing happens by itself while it is off
  assert.deepEqual(e.workspace.openServices()[0].service.recurringTimerTick(), { ran: false, reason: 'off' });
  assert.equal((await api<any[]>('GET', '/api/invoices?status=draft')).length, 0);

  await user.click(card.getByText('Switch on…', { selector: 'button' }));
  await shown(/templates set to post will post without anyone looking/);
  assert.ok(document.body.textContent!.includes('audit trail'));
  await user.click(screen.getByText('Switch on', { selector: 'button' }));
  await card.findByText('on');
  await card.findByText(/Not checked yet/);

  const out = e.workspace.openServices()[0].service.recurringTimerTick();
  assert.equal(out.ran, true);
  assert.ok(out.created! > 0 && out.failed === 1);
  // away and back, so the screen reads the answer again
  await user.click((await screen.findAllByTitle('Dashboard'))[0]);
  card = await open();
  await card.findByText(/Last checked/);
  await card.findByText(/Last run .*created \(0 posted, \d+ saved as drafts\); 1 could not be created/);
  await card.findByText(/Gone retainer/);
  await card.findByText(/stopped at/);
  assert.ok((await card.findAllByText(/Acme retainer .*: drafted/)).length >= 2);
  assert.ok(((await api<any[]>('GET', '/api/invoices?status=draft')).length) > 0);

  await user.click(card.getByText('Switch off', { selector: 'button' }));
  await card.findByText('off');
  assert.equal((await api<any>('GET', '/api/recurring/timer')).enabled, false);
});
