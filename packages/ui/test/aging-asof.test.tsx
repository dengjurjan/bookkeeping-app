// The aging screens take any earlier date: pick one and the screen asks the engine for that day; "Today" goes back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, startEngine } from './harness.tsx';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App.tsx';
import { appAdmin } from '../src/appAdmin.ts';
import { Toaster } from '../src/Toast.tsx';
import { StepUpHost } from '../src/StepUp.tsx';

const shown = (text: string | RegExp) => waitFor(() => { if (!screen.queryByText(text)) throw new Error(`"${String(text)}" is not on screen`); }, { timeout: 8000 });

test('receivables and payables aging can be read as of an earlier day', async (t) => {
  const e = await startEngine((ws) => { ws.create({ name: 'Aging Co', owner: ADMIN }); ws.close(); });
  t.after(async () => { cleanup(); appAdmin.clear(); sessionStorage.clear(); await e.close(); });
  const user = userEvent.setup({ delay: null });
  render(<><App /><Toaster /><StepUpHost /></>);
  await user.type(await screen.findByLabelText('Username'), ADMIN.username);
  await user.type(screen.getByLabelText('Password'), ADMIN.password);
  await user.click(screen.getByText('Sign in', { selector: 'button' }));
  await shown('Choose a company');
  await user.click(await screen.findByText('Open', { selector: 'button' }));
  for (const [title, party] of [['Receivables aging', 'Customer'], ['Payables aging', 'Vendor']]) {
    if (!screen.queryByText('All reports')) await user.click(await screen.findByTitle('Reports'));
    await user.click(await screen.findByText('All reports'));
    await user.click(await screen.findByText(title, { selector: 'b' }));
    await shown(party);
    const input = await screen.findByLabelText('Aging as of date') as HTMLInputElement;
    await user.clear(input); await user.type(input, '01/31/2026'); await user.tab();
    await waitFor(() => { if (!screen.queryByText('Today', { selector: 'button' })) throw new Error('the Today button is not there'); }, { timeout: 8000 });
    assert.match(input.value, /2026/);
    await user.click(screen.getByText('Today', { selector: 'button' }));
    await waitFor(() => { if (screen.queryByText('Today', { selector: 'button' })) throw new Error('still showing an earlier day'); }, { timeout: 8000 });
  }
});
