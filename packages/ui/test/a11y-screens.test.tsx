// Phase E5, the scan: the real screens (the 29 the date test opens (and Settings with its six tabs), with data on every list) are checked against the accessibility rules a program can check
// (a11y.ts): names on every control, alt text, table headers, heading order with one h1, ids, errors tied to fields, messages announced. Then dialogs that
// the screens open are opened and checked, and each must close on Escape (or be one that deliberately does not) and give the keyboard back to the button that opened it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, startEngine } from './harness.tsx';
import { render, screen, waitFor, cleanup, within, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App.tsx';
import { api as rawApi } from '../src/api.ts';
import { appAdmin } from '../src/appAdmin.ts';
import { Toaster } from '../src/Toast.tsx';
import { StepUpHost } from '../src/StepUp.tsx';
import { scan } from './a11y.ts';

const shown = (text: string | RegExp) => waitFor(() => { if (!screen.queryByText(text)) throw new Error(`"${String(text)}" is not on screen`); }, { timeout: 8000 });
const api = async <T,>(m: string, p: string, b?: unknown): Promise<T> => { try { return await rawApi<T>(m, p, b); } catch (e: any) { throw new Error(`${m} ${p}: ${e.message} ${JSON.stringify(e.issues ?? e.body ?? '')}`); } };
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

const SCREENS: [string, string][] = [
  ['Dashboard', 'Dashboard'], ['Sales', 'Customers'], ['Sales', 'Invoices'], ['Sales', 'Payments'], ['Sales', 'Credit memos'],
  ['Purchases', 'Vendors'], ['Purchases', 'Bills'], ['Purchases', 'Bill payments'], ['Purchases', 'Vendor credits'],
  ['Accounting', 'Journal'], ['Accounting', 'Bank'], ['Accounting', 'Recurring'], ['Accounting', 'Accounts'], ['Accounting', 'Periods'],
  ['Reports', 'All reports'], ['Reports', 'Receivables aging'], ['Reports', 'Payables aging'], ['Reports', 'Trial balance'], ['Reports', 'Income statement'], ['Reports', 'Balance sheet'],
  ['Reports', 'General ledger'], ['Reports', 'Sales tax'],
  ['Administration', 'Overview'], ['Administration', 'Health'], ['Administration', 'Audit trail'], ['Administration', 'Import & export'], ['Administration', 'Users'], ['Administration', 'Company'], ['Administration', 'Settings'],
];

test('every screen passes the accessibility scan, and the dialogs they open are modal, named, closable and give focus back', async (t) => {
  const e = await startEngine((ws) => { ws.create({ name: 'Access Co', owner: ADMIN }); ws.close(); });
  t.after(async () => { cleanup(); appAdmin.clear(); sessionStorage.clear(); await e.close(); });
  const user = userEvent.setup({ delay: null });
  render(<><App /><Toaster /><StepUpHost /></>);
  await user.type(await screen.findByLabelText('Username'), ADMIN.username);
  await user.type(screen.getByLabelText('Password'), ADMIN.password);
  await user.click(screen.getByText('Sign in', { selector: 'button' }));
  await shown('Choose a company');
  await user.click(await screen.findByText('Open', { selector: 'button' }));
  await screen.findByText('Dashboard', { selector: 'span' });

  const accounts = await api<any[]>('GET', '/api/accounts');
  const id = (c: string) => accounts.find((a) => a.code === c).id;
  const cust = await api<any>('POST', '/api/customers', { name: 'Acme Ltd' });
  const inv = await api<any>('POST', '/api/invoices', { customerId: cust.id, issueDate: '2026-05-01', lines: [{ description: 'Service', quantity: '1', unitPrice: '500', revenueAccountId: id('4000'), taxRateId: null }] });
  await api('POST', `/api/invoices/${inv.id}/post`);
  await api('POST', '/api/payments', { customerId: cust.id, date: '2026-05-20', method: 'check', accountId: id('1000'), amount: '200', allocations: [{ invoiceId: inv.id, amount: '200' }] });
  const vend = await api<any>('POST', '/api/vendors', { name: 'Bolt Supplies' });
  const bill = await api<any>('POST', '/api/bills', { vendorId: vend.id, billDate: '2026-05-10', vendorRef: 'V-1', lines: [{ description: 'Goods', quantity: '1', unitPrice: '200', accountId: id('6100') }] });
  await api('POST', `/api/bills/${bill.id}/post`);
  const cm = await api<any>('POST', '/api/credit-memos', { customerId: cust.id, date: '2026-05-25', lines: [{ description: 'Credit', quantity: '1', unitPrice: '30', revenueAccountId: id('4000'), taxRateId: null }] });
  await api('POST', `/api/credit-memos/${cm.id}/post`);
  const draft = await api<any>('POST', '/api/entries', { date: '2026-05-12', memo: 'Opening', lines: [{ accountId: id('1000'), debit: '50', credit: '0' }, { accountId: id('3000'), debit: '0', credit: '50' }] });
  await api('POST', `/api/entries/${draft.id}/post`);
  cleanup();
  render(<><App /><Toaster /><StepUpHost /></>);
  await screen.findAllByTitle('Dashboard');

  const problems: string[] = [];
  const dialogs = new Set<string>();
  let scanned = 0;
  /** Clicks a button that opens a dialog (if it does), checks the dialog and closes it the way a keyboard user would. */
  const checkDialogFrom = async (b: HTMLElement, name: string) => {
    b.focus();
    fireEvent.click(b); await pause(300);
    const d = document.querySelector<HTMLDialogElement>('dialog[open]');
    if (!d) return;
    dialogs.add(name);
    problems.push(...scan(d, name));
    if (d.getAttribute('aria-modal') !== 'true') problems.push(`${name}: dialog is not modal`);
    fireEvent(d, new Event('cancel', { cancelable: true, bubbles: false })); await pause(250); // Escape in a real browser
    if (document.contains(d)) {
      // allowed only when the dialog is deliberately not dismissible and has its own Cancel/Close button
      const own = [...d.querySelectorAll('button')].find((x) => /^(Cancel|Close|Done)$/i.test((x.textContent ?? '').trim()));
      if (!own) problems.push(`${name}: Escape does not close it and it has no Cancel or Close button`);
      else { fireEvent.click(own); await pause(250); }
    } else if (document.activeElement !== b && b.isConnected) problems.push(`${name}: focus did not return to the button that opened it`);
    if (document.querySelector('dialog[open]')) { problems.push(`${name}: a dialog is still open after closing`); document.querySelectorAll('dialog[open]').forEach((x) => x.remove()); }
  };
  const scanDialogs = async (where: string) => {
    const openers = [...document.querySelectorAll<HTMLButtonElement>('.addbtn, main button, .slideout button')].filter((b) => (b.classList.contains('addbtn') || /^(New|Add|Create|Record|Import|Edit|Switch on|Reconcile|Matching|Close|Full export)\b/.test((b.textContent ?? '').trim())) && !b.disabled).slice(0, 3);
    for (const b of openers) await checkDialogFrom(b, `${where} > ${(b.textContent ?? '').trim()}`);
  };

  // a list row opens a side panel from the keyboard (Enter on the focused row), the panel takes the keyboard, Escape closes it and the row gets the keyboard back
  const panels = new Set<string>();
  const scanPanel = async (where: string) => {
    const row = document.querySelector<HTMLElement>('main tr.click');
    if (!row) return;
    row.focus();
    if (document.activeElement !== row) { problems.push(`${where}: a clickable row cannot take the keyboard`); return; }
    fireEvent.keyDown(row, { key: 'Enter' }); await pause(600);
    const a = document.querySelector<HTMLElement>('aside.slideout');
    if (!a) return; // some rows go to another page
    panels.add(where);
    problems.push(...scan(a, `${where} (panel)`));
    if (!a.contains(document.activeElement)) problems.push(`${where}: the panel opened and the keyboard was left behind (it is on <${document.activeElement?.tagName.toLowerCase()} ${document.activeElement?.className}>)`);
    // the dialogs the panel's own buttons open (Email, Write off, Void, Record payment …)
    for (const b of [...a.querySelectorAll<HTMLButtonElement>('button')].filter((x) => /(…|^Void|^Reverse|^Delete|^Record|^Apply)/.test((x.textContent ?? '').trim()) && !x.disabled).slice(0, 5)) {
      await checkDialogFrom(b, `${where} (panel) > ${(b.textContent ?? '').trim()}`);
      if (!document.contains(a)) return;
    }
    fireEvent.keyDown(a, { key: 'Escape', bubbles: true }); await pause(300);
    if (document.querySelector('aside.slideout')) problems.push(`${where}: Escape does not close the panel`);
    else if (document.activeElement !== row && row.isConnected) problems.push(`${where}: focus did not return to the row that opened the panel`);
  };

  for (const [group, item] of SCREENS) {
    if (group === 'Administration') {
      await user.click((await screen.findAllByTitle('Administration'))[0]);
      if (item !== 'Overview') { const hit = await within(document.querySelector('main')!).findAllByText(item).catch(() => []); if (!hit.length) { problems.push(`could not open Administration / ${item}`); continue; } await user.click(hit[0]); }
    } else if (group !== 'Dashboard') {
      for (let k = 0; k < 2 && !screen.queryByRole('group', { name: group }); k++) { await user.click((await screen.findAllByTitle(group))[0]); await pause(50); }
      await user.click(within(await screen.findByRole('group', { name: group })).getByText(item));
    } else await user.click((await screen.findAllByTitle('Dashboard'))[0]);
    await pause(400);
    problems.push(...scan(document.body, `${group} / ${item}`, { page: true }));
    scanned++;
    if (item === 'Settings') {
      for (const tab of screen.getAllByRole('tab', { name: /^(Numbers and dates|Special accounts|Documents|Tax rates|AI)$/ })) {
        await user.click(tab); await pause(400);
        problems.push(...scan(document.body, `Settings / ${tab.textContent}`, { page: true })); scanned++;
      }
      await user.click(screen.getAllByRole('tab', { name: 'Company' })[0]!); await pause(300);
    }
    if (item === 'Invoices') { await user.click(screen.getAllByText('INV-0001')[0]); await pause(400); problems.push(...scan(document.body, 'Invoice detail', { page: true })); scanned++; }
    if (group !== 'Reports') await scanPanel(`${group} / ${item}`);
    if (!['Dashboard', 'Overview', 'Health', 'Audit trail', 'All reports'].includes(item) && group !== 'Reports') await scanDialogs(`${group} / ${item}`);
    // anything the screen left open
    if (document.querySelector('dialog[open]')) { document.querySelectorAll('dialog[open]').forEach((x) => x.remove()); }
  }
  assert.ok(scanned >= 34, `${scanned} screens scanned`);
  assert.ok(panels.size >= 5, `${panels.size} side panels opened by keyboard: ${[...panels].join('; ')}`);
  assert.ok(dialogs.size >= 10, `${dialogs.size} dialogs opened: ${[...dialogs].join('; ')}`);
  console.log(`a11y scan: ${scanned} screens, ${dialogs.size} dialogs (${[...dialogs].join('; ')}), ${panels.size} panels (${[...panels].join('; ')})`);
  const unique = [...new Set(problems)];
  assert.deepEqual(unique, []);
});
