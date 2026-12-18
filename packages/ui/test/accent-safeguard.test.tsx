// The brand colour is the owner's choice (decision 38), but a colour that white button text and links cannot be read in is refused, in plain words, before it is saved,
// and the engine refuses it too. The dark theme gets a lightened copy of a good colour for text, so any colour that passes is readable in both themes.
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

test('Settings: a brand colour that cannot be read is refused with a plain message and is not saved; a readable one is saved', async (t) => {
  const e = await startEngine((ws) => { ws.create({ name: 'Brand Co', owner: ADMIN }); ws.close(); });
  t.after(async () => { cleanup(); appAdmin.clear(); sessionStorage.clear(); await e.close(); });
  const user = userEvent.setup({ delay: null });
  render(<><App /><Toaster /><StepUpHost /></>);
  await user.type(await screen.findByLabelText('Username'), ADMIN.username);
  await user.type(screen.getByLabelText('Password'), ADMIN.password);
  await user.click(screen.getByText('Sign in', { selector: 'button' }));
  await waitFor(() => { if (!screen.queryByText('Choose a company')) throw new Error('no list'); });
  await user.click(await screen.findByText('Open', { selector: 'button' }));
  await screen.findByText('Dashboard', { selector: 'span' });
  await user.click((await screen.findAllByTitle('Administration'))[0]);
  await user.click((await within(document.querySelector('main')!).findAllByText('Settings'))[0]);
  const box = await screen.findByPlaceholderText('#2563eb') as HTMLInputElement;

  await user.clear(box); await user.type(box, '#ffcc00'); await user.tab();
  await screen.findByText(/too light to read/);
  assert.equal(document.getElementById('set-accentColor')!.getAttribute('aria-invalid'), 'true', 'the field is marked as wrong');
  assert.ok(document.getElementById('set-accentColor')!.getAttribute('aria-describedby'));
  assert.equal((await api<any>('GET', '/api/settings')).accentColor, '#2563eb', 'nothing was saved');

  await user.clear(box); await user.type(box, '#0b5cad'); await user.tab();
  await waitFor(async () => { assert.equal((await api<any>('GET', '/api/settings')).accentColor, '#0b5cad'); });
  assert.ok(!screen.queryByText(/too light to read/));
  // the engine refuses it too, whatever the screen does
  await assert.rejects(api('PUT', '/api/settings', { ...(await api<any>('GET', '/api/settings')), accentColor: '#ffee00' }), (e: any) => /too light to read/.test(JSON.stringify(e.issues ?? [])));
});
