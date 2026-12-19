// Launch at login (MI-109), through the real Settings screen and engine: the owner sees the switch only where the desktop shell can do it, it starts off, turning it on
// asks the shell exactly once, and in a browser (no shell) nothing is offered.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, startEngine } from './harness.tsx';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App.tsx';
import { appAdmin } from '../src/appAdmin.ts';
import { Toaster } from '../src/Toast.tsx';
import { StepUpHost } from '../src/StepUp.tsx';

const shown = (text: string) => waitFor(() => { if (!screen.queryByText(text)) throw new Error(`"${text}" is not on screen`); }, { timeout: 8000 });
async function toSettings(user: ReturnType<typeof userEvent.setup>) {
  await user.type(await screen.findByLabelText('Username'), ADMIN.username);
  await user.type(screen.getByLabelText('Password'), ADMIN.password);
  await user.click(screen.getByText('Sign in', { selector: 'button' }));
  await shown('Choose a company');
  await user.click(await screen.findByText('Open', { selector: 'button' }));
  await user.click(await screen.findByText('Administration', { selector: 'span' }));
  await user.click(await screen.findByText('Settings'));
  await shown('Logo');
}

test('the owner turns on "start when you sign in to this computer": it starts off, asks the shell once, and shows the answer', async (t) => {
  const calls: boolean[] = []; let on = false;
  const e = await startEngine((ws) => { ws.create({ name: 'Login Co', owner: ADMIN }); ws.close(); }, { loginItem: { supported: true, get: () => on, set: (v: boolean) => { calls.push(v); on = v; } } });
  t.after(async () => { cleanup(); appAdmin.clear(); sessionStorage.clear(); await e.close(); });
  const user = userEvent.setup({ delay: null });
  render(<><App /><Toaster /><StepUpHost /></>);
  await toSettings(user);
  const sw = await screen.findByRole('switch', { name: 'Launch at login' });
  assert.equal(sw.getAttribute('aria-checked'), 'false', 'off by default');
  assert.deepEqual(calls, [], 'looking at the screen asked the shell for nothing');
  await user.click(sw);
  await waitFor(() => { if (screen.getByRole('switch', { name: 'Launch at login' }).getAttribute('aria-checked') !== 'true') throw new Error('not on yet'); });
  assert.deepEqual(calls, [true]);
  await user.click(screen.getByRole('switch', { name: 'Launch at login' }));
  await waitFor(() => { if (screen.getByRole('switch', { name: 'Launch at login' }).getAttribute('aria-checked') !== 'false') throw new Error('not off yet'); });
  assert.deepEqual(calls, [true, false]);
});

test('where the program cannot do it (a browser, a program that is not installed) the switch is not offered', async (t) => {
  const e = await startEngine((ws) => { ws.create({ name: 'Browser Co', owner: ADMIN }); ws.close(); });
  t.after(async () => { cleanup(); appAdmin.clear(); sessionStorage.clear(); await e.close(); });
  const user = userEvent.setup({ delay: null });
  render(<><App /><Toaster /><StepUpHost /></>);
  await toSettings(user);
  await shown('Product name');
  assert.equal(screen.queryByText('Launch at login'), null);
  assert.equal(screen.queryByRole('switch', { name: 'Launch at login' }), null);
});
