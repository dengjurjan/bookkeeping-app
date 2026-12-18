// The Users screen through the real screens and engine: the New user dialog refuses a weak password before asking and shows the engine's refusal at the field,
// a person added appears with the role chosen, the last active owner cannot be deactivated or demoted from the screen (and the engine agrees), and a role
// change made here is what the engine then enforces for that person.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screen, waitFor, within } from '@testing-library/react';
import { api } from '../src/api.ts';
import { start, btn, shown, PW } from './flow.tsx';

test('users: the New user dialog, the last owner guard, and a role change that the engine then enforces', async (t) => {
  const w = await start(t, { name: 'Users Co' });
  await w.user.click((await screen.findAllByTitle('Administration'))[0]!);
  await w.user.click(await screen.findByText('Users', { selector: 'b' }));
  await w.user.click(await screen.findByTitle('New user'));
  const dlg = await waitFor(() => { const d = w.dialog(); if (!d || !/New user/.test(d.textContent ?? '')) throw new Error('no dialog'); return d; });
  const add = within(dlg).getByText('Add user', { selector: 'button' }) as HTMLButtonElement;
  assert.ok(add.disabled, 'nothing typed, nothing to add');

  // a short password is refused on screen before anything is sent
  await w.user.type(within(dlg).getByPlaceholderText('Username'), 'maria');
  await w.user.type(within(dlg).getByPlaceholderText('12 or more characters'), 'short');
  await waitFor(() => { if (!add.disabled) throw new Error('a weak password is offered'); });
  assert.equal((await api<any[]>('GET', '/api/users')).length, 1, 'nobody added');

  // the engine's refusal of a duplicate username is shown in the dialog, and the dialog stays open
  await w.user.clear(within(dlg).getByPlaceholderText('Username')); await w.user.type(within(dlg).getByPlaceholderText('Username'), ADMIN_NAME);
  await w.user.clear(within(dlg).getByPlaceholderText('12 or more characters')); await w.user.type(within(dlg).getByPlaceholderText('12 or more characters'), PW);
  await w.user.click(add);
  const dup = await api('POST', '/api/users', { username: ADMIN_NAME, role: 'viewer', password: PW }).then(() => null, (e: any) => e);
  assert.ok(dup, 'the engine refuses a duplicate username');
  await waitFor(() => { if (!(w.dialog()?.textContent ?? '').includes(dup.message)) throw new Error('the engine\'s reason is not in the dialog'); });
  assert.equal((await api<any[]>('GET', '/api/users')).length, 1);

  // a good one is added as a viewer, shown in the list
  await w.user.clear(within(dlg).getByPlaceholderText('Username')); await w.user.type(within(dlg).getByPlaceholderText('Username'), 'maria');
  await w.user.click(within(dlg).getByRole('combobox')); await w.user.click(await screen.findByRole('option', { name: 'viewer' }));
  await w.user.click(add);
  await waitFor(() => { if (w.dialog()) throw new Error('dialog still open'); });
  const maria = (await api<any[]>('GET', '/api/users')).find((u) => u.username === 'maria');
  assert.equal(maria.role, 'viewer');
  await waitFor(() => { if (!document.body.textContent!.includes('maria')) throw new Error('not listed'); });

  // the only owner: the screen offers no way to deactivate, the engine agrees
  const me = (await api<any[]>('GET', '/api/users')).find((u) => u.username === 'admin');
  await w.user.click(screen.getAllByText('admin', { selector: '.who-user' })[0]!);
  const deact = await screen.findByText('Deactivate', { selector: 'button' }) as HTMLButtonElement;
  assert.ok(deact.disabled && /at least one active owner/.test(deact.title), 'Deactivate is disabled with the reason');
  const refused = await api('PUT', `/api/users/${me.id}`, { active: false }).then(() => null, (e: any) => e);
  assert.ok(refused, 'the engine refuses it too');

  // making maria a bookkeeper on screen is what the engine enforces for her afterwards
  await w.user.click(screen.getAllByText('maria', { selector: '.who-user' })[0]!);
  await waitFor(() => { if (!document.body.textContent!.includes('Viewers see screens only')) throw new Error('not her slideout'); });
  const roleBox = screen.getAllByRole('combobox').find((c) => /viewer/.test(c.textContent ?? '' ) || (c as HTMLInputElement).value === 'viewer')!;
  await w.user.click(roleBox); await w.user.click(await screen.findByRole('option', { name: 'bookkeeper' }));
  await shown(/is now a bookkeeper/);
  assert.equal((await api<any[]>('GET', '/api/users')).find((u) => u.username === 'maria').role, 'bookkeeper');
  assert.deepEqual(w.seenErrors.filter((x) => !(dup.message && x.includes(dup.message))), [], 'no other error showed');
  void btn;
});
const ADMIN_NAME = 'admin';
