// The allowance for doubtful accounts, through the real screens and engine: set it up in Settings, see it under the receivables aging.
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

test('the allowance is created and its percentages saved in Settings', async (t) => {
  const e = await startEngine((ws) => { ws.create({ name: 'Allowance Co', owner: ADMIN }); ws.close(); });
  t.after(async () => { cleanup(); appAdmin.clear(); sessionStorage.clear(); await e.close(); });
  const user = userEvent.setup({ delay: null });
  render(<><App /><Toaster /><StepUpHost /></>);
  await user.type(await screen.findByLabelText('Username'), ADMIN.username);
  await user.type(screen.getByLabelText('Password'), ADMIN.password);
  await user.click(screen.getByText('Sign in', { selector: 'button' }));
  await shown('Choose a company');
  await user.click(await screen.findByText('Open', { selector: 'button' }));
  await user.click(await screen.findByText('Administration', { selector: 'span' }));
  await user.click(await screen.findByText('Settings'));
  await user.click(await screen.findByRole('tab', { name: 'Special accounts' }));
  await shown('Allowance for doubtful accounts');
  await waitFor(() => { if ((screen.getByText('Save allowance settings') as HTMLButtonElement).disabled) throw new Error('the settings are not loaded yet'); }, { timeout: 8000 });
  await user.click(screen.getByLabelText('Allowance account'));
  await user.click(await screen.findByText('Create “Allowance for Doubtful Accounts”'));
  const over90 = screen.getByLabelText('Over 90 days late percent');
  await user.clear(over90); await user.type(over90, '40');
  await user.click(screen.getByText('Save allowance settings'));
  await waitFor(() => { const v = (screen.getByLabelText('Allowance account') as HTMLInputElement).value; if (!/1190 · Allowance for Doubtful Accounts/.test(v)) throw new Error('the new account is not chosen yet: ' + v); }, { timeout: 8000 });
  assert.equal((screen.getByLabelText('Over 90 days late percent') as HTMLInputElement).value, '40');
});
