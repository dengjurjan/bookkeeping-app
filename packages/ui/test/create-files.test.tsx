// Attaching a file when a draft is first made (KP-9): the New dialog lets the person choose files, they go up right after the draft is saved,
// and if one cannot, the dialog says plainly that the draft was saved without it and stays open for another try. Invoices, bills and journal entries.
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

const shown = (text: string | RegExp) => waitFor(() => { if (!screen.queryByText(text)) throw new Error(`"${String(text)}" is not on screen`); }, { timeout: 8000 });
const PDF = '%PDF-1.4\n% a tiny test file\n%%EOF\n';

async function start(t: any) {
  const e = await startEngine((ws) => { ws.create({ name: 'Files Co', owner: ADMIN }); ws.close(); });
  const realFetch = globalThis.fetch;
  t.after(async () => { globalThis.fetch = realFetch; cleanup(); appAdmin.clear(); sessionStorage.clear(); await e.close(); });
  const user = userEvent.setup({ delay: null });
  render(<><App /><Toaster /><StepUpHost /></>);
  await user.type(await screen.findByLabelText('Username'), ADMIN.username);
  await user.type(screen.getByLabelText('Password'), ADMIN.password);
  await user.click(screen.getByText('Sign in', { selector: 'button' }));
  await shown('Choose a company');
  await user.click(await screen.findByText('Open', { selector: 'button' }));
  await screen.findAllByTitle('Dashboard');
  const accounts = await api<any[]>('GET', '/api/accounts');
  const acct = (c: string) => accounts.find((a) => a.code === c).id as string;
  /** The next upload of a file fails as if the network dropped, once. */
  const failNextUpload = () => {
    const real = globalThis.fetch;
    let done = false;
    globalThis.fetch = ((input: any, init?: any) => {
      if (!done && String(input).includes('/api/attachments') && init?.method === 'POST') { done = true; return Promise.reject(new TypeError('network')); }
      return real(input, init);
    }) as typeof fetch;
  };
  const newMenu = async (label: string) => { await user.click((await screen.findAllByTitle('New'))[0]); await user.click(await screen.findByRole('menuitem', { name: label })); };
  const pick = async (name: string, option: string) => { await user.click(await screen.findByRole('combobox', { name })); await user.click(await screen.findByRole('option', { name: option })); };
  const choose = async (file: File) => user.upload(await screen.findByLabelText('Choose files to attach'), file);
  const attachments = async (kind: string, id: string) => api<any[]>('GET', `/api/attachments?parentKind=${kind}&parentId=${id}`);
  return { e, user, acct, newMenu, pick, choose, attachments, failNextUpload };
}

async function fillInvoice(w: Awaited<ReturnType<typeof start>>) {
  await w.newMenu('Invoice');
  await screen.findByText('New invoice');
  await w.pick('Customer', 'Acme Ltd');
  await w.user.type(screen.getAllByPlaceholderText('Description')[0], 'Retainer');
  await w.user.type(screen.getAllByPlaceholderText('0.00')[0], '100');
  await waitFor(() => { if ((screen.getByText('Save draft', { selector: 'button' }) as HTMLButtonElement).disabled) throw new Error('not ready'); });
}

test('a file chosen in the New invoice dialog is attached as the draft is saved', async (t) => {
  const w = await start(t);
  await api('POST', '/api/customers', { name: 'Acme Ltd' });
  await fillInvoice(w);
  await w.choose(new File([PDF], 'order-77.pdf', { type: 'application/pdf' }));
  await screen.findByText('order-77.pdf');
  await w.user.click(screen.getByText('Save draft', { selector: 'button' }));
  await waitFor(async () => { if ((await api<any[]>('GET', '/api/invoices?status=draft')).length !== 1) throw new Error('no draft yet'); });
  const [draft] = await api<any[]>('GET', '/api/invoices?status=draft');
  await waitFor(async () => { if ((await w.attachments('invoice', draft.id)).length !== 1) throw new Error('no file yet'); });
  assert.equal((await w.attachments('invoice', draft.id))[0].filename, 'order-77.pdf');
  await waitFor(() => { if (screen.queryByText('New invoice')) throw new Error('the dialog is still open'); });
});

test('a file the engine refuses leaves the draft saved, says so plainly, keeps the dialog open, and saving again does not make a second draft', async (t) => {
  const w = await start(t);
  await api('POST', '/api/customers', { name: 'Acme Ltd' });
  await fillInvoice(w);
  await w.choose(new File(['this is not a pdf at all'], 'fake.pdf', { type: 'application/pdf' }));
  await w.user.click(screen.getByText('Post invoice', { selector: 'button' }));
  await shown(/The invoice was saved as a draft, but without its file\./);
  await shown(/It has not been posted\./);
  await screen.findByText('fake.pdf');
  assert.ok(!document.body.textContent!.includes('Unexpected error'), 'the engine\'s own reason is shown');
  const drafts = await api<any[]>('GET', '/api/invoices?status=all');
  assert.deepEqual(drafts.map((d) => d.status), ['draft'], 'one draft, not posted');
  assert.equal((await w.attachments('invoice', drafts[0].id)).length, 0);
  // trying again fails the same way, and still no second draft
  await w.user.click(screen.getByText('Try again', { selector: 'button' }));
  await screen.findByText(/The invoice was saved as a draft, but without its file\./);
  assert.equal((await api<any[]>('GET', '/api/invoices?status=all')).length, 1);
  // the other way out: open the draft and attach later
  await w.user.click(screen.getByText('Open the draft without the file', { selector: 'button' }));
  await waitFor(() => { if (screen.queryByText(/saved as a draft, but without/)) throw new Error('still showing the message'); });
  await screen.findByText('Files', { selector: 'button, [role=tab]' });
});

test('a dropped connection during the upload: try again attaches the file, then posts as first asked', async (t) => {
  const w = await start(t);
  await api('POST', '/api/customers', { name: 'Acme Ltd' });
  await fillInvoice(w);
  await w.choose(new File([PDF], 'po.pdf', { type: 'application/pdf' }));
  w.failNextUpload();
  await w.user.click(screen.getByText('Post invoice', { selector: 'button' }));
  await shown(/The invoice was saved as a draft, but without its file\./);
  await shown(/Cannot reach the engine/);
  const [d] = await api<any[]>('GET', '/api/invoices?status=all');
  assert.equal(d.status, 'draft');
  await w.user.click(screen.getByText('Try again', { selector: 'button' }));
  await waitFor(async () => { const [x] = await api<any[]>('GET', '/api/invoices?status=all'); if (x.status !== 'posted') throw new Error('not posted yet'); });
  const [after] = await api<any[]>('GET', '/api/invoices?status=all');
  assert.equal(after.id, d.id);
  assert.equal((await w.attachments('invoice', d.id)).length, 1);
  assert.equal((await api<any[]>('GET', '/api/invoices?status=all')).length, 1);
});

test('files the engine would refuse are turned away at once, in plain words, and never chosen', async (t) => {
  const w = await start(t);
  await api('POST', '/api/customers', { name: 'Acme Ltd' });
  await w.newMenu('Invoice');
  await screen.findByText('New invoice');
  await w.choose(new File(['MZ'], 'setup.exe'));
  await screen.findByText(/setup\.exe is not a kind of file that can be attached/);
  await w.choose(new File([new Uint8Array(10 * 1024 * 1024 + 1)], 'huge.pdf'));
  await screen.findByText(/huge\.pdf is larger than 10 MB\./);
  assert.ok(!screen.queryByLabelText('Remove huge.pdf'), 'nothing was chosen');
  await w.choose(new File([PDF], 'ok.pdf'));
  await screen.findByLabelText('Remove ok.pdf');
  await w.user.click(screen.getByLabelText('Remove ok.pdf'));
  await waitFor(() => { if (screen.queryByLabelText('Remove ok.pdf')) throw new Error('still chosen'); });
});

test('a bill takes a file the same way', async (t) => {
  const w = await start(t);
  await api('POST', '/api/vendors', { name: 'Bolt Supplies' });
  await w.newMenu('Bill');
  await screen.findByText('New bill');
  await w.pick('Vendor', 'Bolt Supplies');
  await w.user.type(screen.getAllByPlaceholderText('Description')[0], 'Bolts');
  await w.user.type(screen.getAllByPlaceholderText('0.00')[0], '40');
  const accountBox = screen.getAllByRole('combobox').find((c) => /Choose/.test((c as HTMLInputElement).placeholder ?? '') && c !== screen.getByRole('combobox', { name: 'Vendor' }));
  if (accountBox && !(accountBox as HTMLInputElement).value) { await w.user.click(accountBox); await w.user.click((await screen.findAllByRole('option'))[0]); }
  await w.choose(new File([PDF], 'bolts-invoice.pdf'));
  await waitFor(() => { if ((screen.getByText('Save draft', { selector: 'button' }) as HTMLButtonElement).disabled) throw new Error('not ready'); });
  await w.user.click(screen.getByText('Save draft', { selector: 'button' }));
  await waitFor(async () => { const b = await api<any[]>('GET', '/api/bills?status=draft'); if (b.length !== 1) throw new Error('no draft'); if ((await w.attachments('bill', b[0].id)).length !== 1) throw new Error('no file'); });
});

test('a journal entry takes a file, and if it cannot the entry stays a saved draft with the message', async (t) => {
  const w = await start(t);
  await w.newMenu('Journal entry');
  await screen.findByText('New journal entry');
  // New opens over the page the person was on (the Dashboard, with its own Period box), so the fields are looked for inside the dialog
  const dlg = () => within(screen.getByRole('dialog'));
  await w.user.click(dlg().getAllByRole('combobox')[0]!); await w.user.click(await screen.findByRole('option', { name: /6100/ }));
  await w.user.click(dlg().getAllByRole('combobox')[1]!); await w.user.click(await screen.findByRole('option', { name: /^1000 · / }));
  const money = screen.getAllByPlaceholderText('0.00');
  await w.user.type(money[0], '25');     // debit of line 1
  await w.user.type(money[3], '25');     // credit of line 2
  await w.choose(new File([PDF], 'receipt.pdf'));
  w.failNextUpload();
  await waitFor(() => { if ((screen.getByText('Save draft', { selector: 'button' }) as HTMLButtonElement).disabled) throw new Error('not ready'); });
  await w.user.click(screen.getByText('Save draft', { selector: 'button' }));
  await shown(/The journal entry was saved as a draft, but without its file\./);
  const [d] = await api<any[]>('GET', '/api/entries?status=draft');
  assert.ok(d);
  await w.user.click(screen.getByText('Try again', { selector: 'button' }));
  await waitFor(async () => { if ((await w.attachments('journal_entry', d.id)).length !== 1) throw new Error('no file yet'); });
  assert.equal((await api<any[]>('GET', '/api/entries?status=draft')).length, 1);
  await waitFor(() => { if (screen.queryByText('New journal entry')) throw new Error('the dialog is still open'); });
});
