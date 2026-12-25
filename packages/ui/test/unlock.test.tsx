// Opening an encrypted company from the picker: the file's own password is asked, a wrong one is refused and opens nothing, the right one opens it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, startEngine } from './harness.tsx';
import { render, screen, waitFor, cleanup, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App.tsx';
import { appAdmin } from '../src/appAdmin.ts';
import { Toaster } from '../src/Toast.tsx';
import { StepUpHost } from '../src/StepUp.tsx';

const FILE_PW = 'the file phrase of words 63';
const shown = (text: string) => waitFor(() => { if (!screen.queryByText(text)) throw new Error(`"${text}" is not on screen`); }, { timeout: 8000 });
const goneSoon = (text: string) => waitFor(() => { if (screen.queryByText(text)) throw new Error(`"${text}" is still on screen`); }, { timeout: 8000 });

test('an encrypted company asks for its password: a wrong one is refused, the right one opens it', async (t) => {
  const e = await startEngine((ws) => {
    ws.create({ name: 'Locked Co', owner: ADMIN, password: FILE_PW });
    ws.close();
  });
  t.after(async () => { cleanup(); appAdmin.clear(); sessionStorage.clear(); await e.close(); });
  const user = userEvent.setup({ delay: null });
  render(<><App /><Toaster /><StepUpHost /></>);
  await user.type(await screen.findByLabelText('Username'), ADMIN.username);
  await user.type(screen.getByLabelText('Password'), ADMIN.password);
  await user.click(screen.getByText('Sign in', { selector: 'button' }));
  await shown('Choose a company');
  await shown('🔒 encrypted');
  assert.ok(!screen.queryByText('Locked Co'), 'the name of an encrypted file is not readable before it is unlocked');
  // it is the only file, so it is opened without being asked: the password dialog is there
  const dialog = await screen.findByLabelText(/^Unlock /);
  const pw = within(dialog).getByLabelText('Password');
  await user.type(pw, 'a wrong file password 99');
  await user.click(within(dialog).getByText('Unlock', { selector: 'button' }));
  await shown('Wrong password for this company file.');
  assert.ok(!!screen.queryByText('Choose a company'), 'still on the picker');
  await user.clear(pw);
  await user.type(pw, FILE_PW);
  await user.click(within(dialog).getByText('Unlock', { selector: 'button' }));
  await goneSoon('Choose a company');
  assert.equal(e.workspace.info().open, true);
  assert.equal(e.workspace.info().name, 'Locked Co');
});
