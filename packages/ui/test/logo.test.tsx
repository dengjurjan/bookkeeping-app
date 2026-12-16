// The logo setting, through the real screens and engine: choose a picture, see it in the top bar, refuse a wrong kind of file, remove it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crc32, deflateSync } from 'node:zlib';
import { ADMIN, startEngine } from './harness.tsx';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App.tsx';
import { appAdmin } from '../src/appAdmin.ts';
import { Toaster } from '../src/Toast.tsx';
import { StepUpHost } from '../src/StepUp.tsx';

const shown = (text: string) => waitFor(() => { if (!screen.queryByText(text)) throw new Error(`"${text}" is not on screen`); }, { timeout: 8000 });
const chunk = (type: string, data: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const body = Buffer.concat([Buffer.from(type, 'latin1'), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body)); return Buffer.concat([len, body, crc]); };
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])), chunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0]))), chunk('IEND', Buffer.alloc(0))]);

test('the logo is chosen on the Settings screen, appears in the top bar, and a wrong kind of file is refused', async (t) => {
  const e = await startEngine((ws) => { ws.create({ name: 'Logo Co', owner: ADMIN }); ws.close(); });
  t.after(async () => { cleanup(); appAdmin.clear(); sessionStorage.clear(); await e.close(); });
  const user = userEvent.setup({ delay: null, applyAccept: false });
  render(<><App /><Toaster /><StepUpHost /></>);
  await user.type(await screen.findByLabelText('Username'), ADMIN.username);
  await user.type(screen.getByLabelText('Password'), ADMIN.password);
  await user.click(screen.getByText('Sign in', { selector: 'button' }));
  await shown('Choose a company');
  await user.click(await screen.findByText('Open', { selector: 'button' }));
  await user.click(await screen.findByText('Administration', { selector: 'span' }));
  await user.click(await screen.findByText('Settings'));
  await shown('Logo');
  assert.ok(!document.querySelector('img.companylogo'), 'no logo yet');
  const input = screen.getByLabelText('Logo file') as HTMLInputElement;
  await user.upload(input, new File([Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')], 'logo.svg', { type: 'image/svg+xml' }));
  await shown('Use a PNG or JPEG picture.');
  assert.ok(!document.querySelector('img.companylogo'), 'nothing was stored');
  await user.upload(input, new File([PNG], 'logo.png', { type: 'image/png' }));
  await waitFor(() => { if (!document.querySelector('img.companylogo')) throw new Error('the logo is not shown yet'); }, { timeout: 8000 });
  await user.click(await screen.findByText('Remove logo'));
  await waitFor(() => { if (document.querySelector('img.companylogo')) throw new Error('the logo is still shown'); }, { timeout: 8000 });
});
