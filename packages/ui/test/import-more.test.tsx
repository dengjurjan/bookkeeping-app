// The Import screen offers the newer kinds (tax rates, customer and vendor payments, credit memos, vendor credits): Check the file lists each
// problem by row in plain words and changes nothing, a clean file is imported through the engine, and the example file can be downloaded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, startEngine } from './harness.tsx';
import { render, screen, waitFor, cleanup, within, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App.tsx';
import { api } from '../src/api.ts';
import { appAdmin } from '../src/appAdmin.ts';
import { Toaster } from '../src/Toast.tsx';
import { StepUpHost } from '../src/StepUp.tsx';

const shown = (text: string | RegExp) => waitFor(() => { if (!screen.queryByText(text)) throw new Error(`"${String(text)}" is not on screen`); }, { timeout: 8000 });

test('payments can be checked and imported from a CSV file, with problems listed by row', async (t) => {
  const e = await startEngine((ws) => { ws.create({ name: 'Import Co', owner: ADMIN }); ws.close(); });
  t.after(async () => { cleanup(); appAdmin.clear(); sessionStorage.clear(); await e.close(); });
  const user = userEvent.setup({ delay: null });
  const { container } = render(<><App /><Toaster /><StepUpHost /></>);
  await user.type(await screen.findByLabelText('Username'), ADMIN.username);
  await user.type(screen.getByLabelText('Password'), ADMIN.password);
  await user.click(screen.getByText('Sign in', { selector: 'button' }));
  await shown('Choose a company');
  await user.click(await screen.findByText('Open', { selector: 'button' }));
  await screen.findAllByTitle('Dashboard');
  await api('POST', '/api/customers', { name: 'Acme Ltd' });
  const seeded = await api<any>('POST', '/api/import/open_invoices/run', { csv: 'customer,issue_date,reference,amount\r\nAcme Ltd,2026-05-01,A-1,100\r\n' });
  assert.equal(seeded.committed, true);

  await user.click((await screen.findAllByTitle('Administration'))[0]);
  await user.click((await within(document.querySelector('main')!).findAllByText('Import & export'))[0]);
  await user.click(await screen.findByRole('tab', { name: 'Import from CSV' }));
  const kind = await screen.findByRole('combobox');
  await user.click(kind);
  const names = (await screen.findAllByRole('option')).map((o) => o.textContent);
  for (const n of ['Sales tax rates', 'Customer payments (against open invoices)', 'Vendor payments (against open bills)', 'Credit memos (owed to customers)', 'Vendor credits (owed by vendors)']) assert.ok(names.includes(n), `${n} is offered; got ${JSON.stringify(names)}`);
  await user.click(screen.getByRole('option', { name: 'Customer payments (against open invoices)' }));
  await shown(/Columns: customer \(required\), date \(required\), amount \(required\), account \(required\)/);
  assert.ok(screen.getByText('Download an example file', { selector: 'button' }));

  const upload = async (text: string) => {
    const input = container.querySelector('input[type=file]') as HTMLInputElement;
    await user.upload(input, new File([text], 'payments.csv', { type: 'text/csv' }));
    await user.click(await screen.findByText('Check the file', { selector: 'button' }));
  };
  // a file with a problem: named by row, nothing imported, the Import button stays off
  await upload('customer,date,invoice,amount,account,method\r\nAcme Ltd,2026-06-01,A-1,40,1200,check\r\nAcme Ltd,2026-06-02,Z-9,5,1000,check\r\n');
  await shown(/2 problems found\. Nothing was imported\./);
  await shown(/must be a bank or cash account/);
  await shown(/No invoice "Z-9" for Acme Ltd/);
  assert.equal((screen.getByText(/^Import/, { selector: 'button.primary' }) as HTMLButtonElement).disabled, true);
  assert.equal((await api<any[]>('GET', '/api/payments')).length, 0);

  // a clean file: checked, then imported through the engine
  await upload('customer,date,invoice,amount,account,method,reference\r\nAcme Ltd,2026-06-01,A-1,40,1000,check,CHK-1\r\n');
  await shown(/All 1 rows are fine \(1 would be created\)\. Nothing has been changed yet\./);
  assert.equal((await api<any[]>('GET', '/api/payments')).length, 0, 'checking changed nothing');
  await user.click(await screen.findByText(/^Import 1 row$/, { selector: 'button' }));
  await shown('Imported 1 row.');
  const pays = await api<any[]>('GET', '/api/payments');
  assert.equal(pays.length, 1);
  assert.equal(pays[0].reference, 'CHK-1');
  assert.equal(pays[0].applied, '40');
  void fireEvent;
});
