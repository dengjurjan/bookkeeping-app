// The personal starter chart (MI-39), through the real "New company" dialog and engine: the choice is offered, and the file that comes out has household accounts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, startEngine } from './harness.tsx';
import { render, screen, waitFor, cleanup, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App.tsx';
import { appAdmin } from '../src/appAdmin.ts';
import { Toaster } from '../src/Toast.tsx';
import { StepUpHost } from '../src/StepUp.tsx';

const shown = (text: string | RegExp) => waitFor(() => { if (!screen.queryByText(text)) throw new Error(`"${String(text)}" is not on screen`); }, { timeout: 8000 });

test('the New company dialog offers a personal chart, and the company made with it has household accounts', async (t) => {
  const e = await startEngine((ws) => { ws.create({ name: 'Work Co', owner: ADMIN }); ws.create({ name: 'Second Co' }); for (const f of ws.listFiles()) if (f.open && !f.current) ws.closeBackground({ file: f.file }); ws.close(); });
  t.after(async () => { cleanup(); appAdmin.clear(); sessionStorage.clear(); await e.close(); });
  const user = userEvent.setup({ delay: null });
  render(<><App /><Toaster /><StepUpHost /></>);
  await user.type(await screen.findByLabelText('Username'), ADMIN.username);
  await user.type(screen.getByLabelText('Password'), ADMIN.password);
  await user.click(screen.getByText('Sign in', { selector: 'button' }));
  await shown('Choose a company');
  await user.click(await screen.findByTitle('New company'));
  const dlg = await screen.findByRole('dialog');
  await user.type(within(dlg).getByPlaceholderText('Name'), 'Our Home');
  await user.click(within(dlg).getByRole('combobox', { name: 'Chart of accounts' }));
  const options = (await screen.findAllByRole('option')).map((o) => o.textContent);
  assert.deepEqual(options, ['Standard small business', 'Personal (household)', 'Empty (I will add my own)']);
  await user.click(await screen.findByRole('option', { name: 'Personal (household)' }));
  await user.click(within(dlg).getByRole('checkbox'));                   // no password: this test is about the chart
  await user.click(within(dlg).getByText('Create company', { selector: 'button' }));
  await waitFor(() => { if (e.workspace.service?.getSettings().name !== 'Our Home') throw new Error('not made yet'); }, { timeout: 10000 });
  const names = e.workspace.service.listAccounts().map((a: any) => a.name);
  assert.ok(names.includes('Groceries') && names.includes('Checking Account'));
  assert.ok(!names.includes('Sales Revenue'));
});
