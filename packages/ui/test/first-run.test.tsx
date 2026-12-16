// First start, through the real wizard and engine: the Administrator is made with a password that passes the rules, the recovery seed is shown once and must be
// typed back from the copy (two groups), and only then is the company made, encrypted with the Administrator password, with that person signed in.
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
/** The field under a label. (Many labels in the program are not tied to their field with `for`, so a screen reader announces the field without its name: an accessibility finding, E5.) */
const field = (label: string): HTMLInputElement => {
  const l = [...document.querySelectorAll('label')].find((x) => x.textContent === label);
  const input = l?.parentElement?.querySelector('input');
  if (!input) throw new Error(`no field under "${label}"`);
  return input as HTMLInputElement;
};
const next = (): HTMLButtonElement => screen.getByText('Next', { selector: 'button' }) as HTMLButtonElement;

test('first run: a weak or mismatched Administrator password cannot continue; the seed must be typed back; then the company is made and encrypted', async (t) => {
  const e = await startEngine();
  t.after(async () => { cleanup(); appAdmin.clear(); sessionStorage.clear(); await e.close(); });
  const user = userEvent.setup({ delay: null });
  render(<><App /><Toaster /><StepUpHost /></>);
  await shown('Administrator account');
  const [first, last] = [field('First name'), field('Last name')];
  await user.type(first, ADMIN.firstName); await user.type(last, ADMIN.lastName);
  await user.type(field('Sign-in name'), ADMIN.username);
  const pw = field('Password (12 or more characters)');
  const again = field('Password again');
  await user.type(pw, 'short'); await user.type(again, 'short');
  assert.ok(next().disabled, 'a short password cannot continue');
  await user.clear(pw); await user.clear(again);
  await user.type(pw, ADMIN.password); await user.type(again, 'something else entirely 1');
  assert.ok(next().disabled, 'two different passwords cannot continue');
  await shown('The two passwords do not match.');
  await user.clear(again); await user.type(again, ADMIN.password);
  assert.ok(!next().disabled, 'blocked: ' + next().title);
  await user.click(next());
  // the seed is shown once
  await shown('Making your seed…').catch(() => undefined);
  const group = await waitFor(() => { const g = document.querySelector('[role=group][aria-label="Recovery seed"]'); const w = [...(g?.children ?? [])].map((c) => c.lastChild?.textContent ?? '').filter((x) => /^[A-Z2-7]{4}$/.test(x)); if (w.length !== 8) throw new Error('seed not shown yet'); return w; }, { timeout: 8000 });
  await user.click(next());
  await waitFor(() => { if (!document.querySelector('input[aria-label="Group 3"]')) throw new Error('no check step'); }, { timeout: 8000 });
  assert.ok(!document.body.textContent!.includes(group.join('-')), 'the seed is not on screen or in the page while it is being checked');
  assert.ok(next().disabled, 'cannot continue without the groups');
  await user.type(screen.getByLabelText('Group 3'), 'AAAA'); await user.type(screen.getByLabelText('Group 6'), group[5]!);
  assert.ok(next().disabled, 'a wrong group does not pass');
  await user.clear(screen.getByLabelText('Group 3')); await user.type(screen.getByLabelText('Group 3'), group[2]!);
  assert.ok(!next().disabled);
  await user.click(next());
  await user.type(await waitFor(() => field('Company name')), 'First Co');
  await user.click(next());
  await shown('Use the Administrator password (recommended)');
  await user.click(screen.getByText('Create company', { selector: 'button' }));
  await waitFor(() => { if (!e.workspace.info().open) throw new Error('not created yet'); }, { timeout: 10000 });
  const info = e.workspace.info();
  assert.equal(info.name, 'First Co');
  assert.equal(info.encrypted, true, 'the file is encrypted with the Administrator password');
  assert.equal(e.workspace.hasAdministrator(), true);
  assert.equal(e.workspace.hasRecovery(), true);
  // the seed that was shown really is the one that recovers: it opens the sealed key
  assert.doesNotThrow(() => e.workspace.newRecoverySeed({ oldSeed: group.join('-'), dryRun: true }));
});
