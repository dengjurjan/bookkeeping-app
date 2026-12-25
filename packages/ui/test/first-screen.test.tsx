// The first screen after the start-up login, against the real engine: the list of companies and deleting them. (Deleting from here once failed
// because the engine refused it while no company was open; only a test through the real screen and engine could have shown that.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, startEngine } from './harness.tsx';
import { render, screen, waitFor, cleanup, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App.tsx';
import { appAdmin } from '../src/appAdmin.ts';
import { Toaster } from '../src/Toast.tsx';
import { StepUpHost } from '../src/StepUp.tsx';

/** Waits until the screen no longer shows `text`. (Not assert.equal on the element: a failed assert prints the whole page object, which takes seconds each time.) */
const goneSoon = (text: string) => waitFor(() => { if (screen.queryByText(text)) throw new Error(`${text} is still listed`); }, { timeout: 8000 });
const shell = () => render(<><App /><Toaster /><StepUpHost /></>);

async function signInAtStart(user: ReturnType<typeof userEvent.setup>) {
  await user.type(await screen.findByLabelText('Username'), ADMIN.username);
  await user.type(screen.getByLabelText('Password'), ADMIN.password);
  await user.click(screen.getByText('Sign in', { selector: 'button' }));
  await screen.findByText('Choose a company', {}, { timeout: 8000 });
}

test('the first screen lists the companies, and ticking two and deleting them removes just those two', async (t) => {
  const e = await startEngine((ws) => {
    ws.create({ name: 'Keep Me Co', owner: ADMIN });
    ws.create({ name: 'Scratch One' });
    ws.create({ name: 'Scratch Two' });
    for (const f of ws.listFiles()) if (f.open && !f.current) ws.closeBackground({ file: f.file });
    ws.close(); // nothing open, as at a program start
  });
  t.after(async () => { cleanup(); appAdmin.clear(); sessionStorage.clear(); await e.close(); });
  const user = userEvent.setup({ delay: null });
  shell();
  await signInAtStart(user);
  for (const n of ['Keep Me Co', 'Scratch One', 'Scratch Two']) assert.ok(await screen.findByText(n));
 
  await user.click(screen.getByLabelText('Select Scratch One'));
  await user.click(screen.getByLabelText('Select Scratch Two'));
  await user.click(screen.getByText('Delete selected (2)'));
 
  const dialog = await screen.findByLabelText('Delete 2 companies?');
  const confirm = within(dialog).getByText('Delete 2', { selector: 'button' }) as HTMLButtonElement;
  assert.ok(confirm.disabled, 'nothing happens until DELETE is typed');
  await user.type(within(dialog).getByPlaceholderText('Type DELETE'), 'DELETE');
  await user.click(confirm);
  await goneSoon('Scratch One');
 
  assert.ok(!screen.queryByText('Scratch Two'));
  assert.ok(!!screen.queryByText('Keep Me Co'), 'the one that was not ticked is still there');
  assert.deepEqual((e.workspace.listFiles() as any[]).map((f) => f.name), ['Keep Me Co']);
});

test('the single Delete on a row asks for the exact name and then deletes just that company', async (t) => {
  const e = await startEngine((ws) => {
    ws.create({ name: 'Keep Me Co', owner: ADMIN });
    ws.create({ name: 'Delete Me Co' });
    for (const f of ws.listFiles()) if (f.open && !f.current) ws.closeBackground({ file: f.file });
    ws.close();
  });
  t.after(async () => { cleanup(); appAdmin.clear(); sessionStorage.clear(); await e.close(); });
  const user = userEvent.setup({ delay: null });
  shell();
  await signInAtStart(user);
  const row = (await screen.findByText('Delete Me Co')).closest('tr') as HTMLElement;
  await user.click(within(row).getByText('Delete', { selector: 'button' }));
  const dialog = await screen.findByLabelText('Delete this company?');
  const go = within(dialog).getByText('Delete company', { selector: 'button' }) as HTMLButtonElement;
  assert.ok(go.disabled);
  await user.type(within(dialog).getByPlaceholderText('Type it exactly to confirm'), 'Delete Me Co');
  await user.click(go);
  await goneSoon('Delete Me Co');
  assert.deepEqual((e.workspace.listFiles() as any[]).map((f) => f.name), ['Keep Me Co']);
});

test('when there is only one company file it opens without being asked', async (t) => {
  const e = await startEngine((ws) => { ws.create({ name: 'Only Co', owner: ADMIN }); ws.close(); });
  t.after(async () => { cleanup(); appAdmin.clear(); sessionStorage.clear(); await e.close(); });
  const user = userEvent.setup({ delay: null });
  shell();
  await user.type(await screen.findByLabelText('Username'), ADMIN.username);
  await user.type(screen.getByLabelText('Password'), ADMIN.password);
  await user.click(screen.getByText('Sign in', { selector: 'button' }));
  await waitFor(() => { if (!document.body.textContent!.includes('Posted figures as of')) throw new Error('not on the Dashboard yet'); }, { timeout: 8000 });
  assert.equal(e.workspace.info().name, 'Only Co');
  assert.ok(!screen.queryByText('Choose a company'), 'no list to pick from');
});
