// LP-4: a tax return file has no "New" menu: its Books items (invoice, bill, journal entry...) would make records a return file cannot hold.
// Checked in Tax (where the return opens) and in Books (where the open return file waits behind the "choose a company" dialog).
// (A company file in Books does have the menu: create-files.test.tsx uses it throughout, so it is the control for these.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, startEngine } from './harness.tsx';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App.tsx';
import { appAdmin } from '../src/appAdmin.ts';
import { Toaster } from '../src/Toast.tsx';
import { StepUpHost } from '../src/StepUp.tsx';

async function openReturn(t: any, app: 'books' | 'tax') {
  const e = await startEngine((ws) => { ws.create({ name: 'Doe 2025', kind: 'return', taxYear: 2025, filerName: 'Pat Doe', owner: ADMIN }); ws.close(); });
  localStorage.setItem('app', app);
  t.after(async () => { localStorage.removeItem('app'); cleanup(); appAdmin.clear(); sessionStorage.clear(); await e.close(); });
  const user = userEvent.setup({ delay: null });
  render(<><App /><Toaster /><StepUpHost /></>);
  await user.type(await screen.findByLabelText('Username'), ADMIN.username);
  await user.type(screen.getByLabelText('Password'), ADMIN.password);
  await user.click(screen.getByText('Sign in', { selector: 'button' }));
  await user.click(await screen.findByText('Open', { selector: 'button' }));
}
const settle = () => new Promise((r) => setTimeout(r, 400));

test('a tax return open in Tax has no New menu', async (t) => {
  await openReturn(t, 'tax');
  await screen.findAllByTitle('Tax return');
  await settle();
  assert.equal(screen.queryAllByTitle('New').length, 0);
});

test('a tax return file open while Books is showing has no New menu either', async (t) => {
  await openReturn(t, 'books');
  await screen.findByText('Go to Tax', { selector: 'button' }); // the dialog that says this file belongs to the other application
  await settle();
  assert.equal(screen.queryAllByTitle('New').length, 0);
});
