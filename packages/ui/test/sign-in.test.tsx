// The start-up sign-in, through the real screen and engine: a wrong password is refused with a message and opens nothing; the right one opens the picker;
// the error is taken back once the person tries again and succeeds (LP-1).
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
const goneSoon = (text: string) => waitFor(() => { if (screen.queryByText(text)) throw new Error(`"${text}" is still on screen`); }, { timeout: 8000 });

test('a wrong password is refused with a message and the right one opens the picker, taking the message back', async (t) => {
  const e = await startEngine((ws) => { ws.create({ name: 'Keep Me Co', owner: ADMIN }); ws.create({ name: 'Second Co' }); for (const f of ws.listFiles()) if (f.open && !f.current) ws.closeBackground({ file: f.file }); ws.close(); });
  t.after(async () => { cleanup(); appAdmin.clear(); sessionStorage.clear(); await e.close(); });
  const user = userEvent.setup({ delay: null });
  render(<><App /><Toaster /><StepUpHost /></>);
  await user.type(await screen.findByLabelText('Username'), ADMIN.username);
  const pw = screen.getByLabelText('Password');
  await user.type(pw, 'not the right password at all');
  await user.click(screen.getByText('Sign in', { selector: 'button' }));
  await shown('Wrong username or password');
  assert.ok(!screen.queryByText('Choose a company'), 'nothing opened');
  assert.ok(!!screen.queryByLabelText('Username'), 'still on the sign-in screen');
  await user.clear(pw);
  await user.type(pw, ADMIN.password);
  await user.click(screen.getByText('Sign in', { selector: 'button' }));
  await shown('Choose a company');
  await goneSoon('Wrong username or password');
});
