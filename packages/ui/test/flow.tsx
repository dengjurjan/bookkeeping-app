// Shared set-up for the flow tests (sales, purchases, journal and periods, roles, reports, data, users, settings): the real engine on a temporary folder,
// the Administrator signed in through the real screen, and a few helpers that go where a person goes. Not a test file itself.
import { ADMIN, startEngine, type Engine } from './harness.tsx';
import { render, screen, waitFor, cleanup, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App.tsx';
import { api, setToken } from '../src/api.ts';
import { appAdmin } from '../src/appAdmin.ts';
import { Toaster } from '../src/Toast.tsx';
import { StepUpHost } from '../src/StepUp.tsx';

export const PW = 'a fine long passphrase for tests';
export const shown = (text: string | RegExp) => waitFor(() => { if (!screen.queryByText(text)) throw new Error(`"${String(text)}" is not on screen`); }, { timeout: 8000 });
export const gone = (text: string | RegExp) => waitFor(() => { if (screen.queryByText(text)) throw new Error(`"${String(text)}" is still on screen`); }, { timeout: 8000 });
export const btn = (label: string | RegExp) => screen.getByText(label, { selector: 'button' }) as HTMLButtonElement;
export const btnIn = (root: HTMLElement, label: string | RegExp) => within(root).getByText(label, { selector: 'button' }) as HTMLButtonElement;
export const enabled = (b: HTMLButtonElement, why = '') => waitFor(() => { if (b.disabled) throw new Error(`${why || b.textContent} is still switched off`); }, { timeout: 8000 });
export const money = (s: string | number) => String(s);

const App3 = () => <><App /><Toaster /><StepUpHost /></>;

export type Flow = Awaited<ReturnType<typeof start>>;

/** The Administrator signs in and opens the company; `accounts` is the chart as the engine has it. */
export async function start(t: { after: (f: () => Promise<void> | void) => void }, opts: { name?: string; seed?: (ws: any) => void; /** filled in after the engine is up and before any screen starts (for what needs waiting for, such as mail read by the capture rules) */ seedLater?: (ws: any) => Promise<void>; /** a tax return file for this tax year, opened in the Tax application */ taxYear?: number } = {}) {
  const e: Engine = await startEngine((ws) => { ws.create(opts.taxYear ? { name: opts.name ?? 'Doe 2025', kind: 'return', taxYear: opts.taxYear, filerName: 'Pat Doe', owner: ADMIN } : { name: opts.name ?? 'Flow Co', owner: ADMIN }); opts.seed?.(ws); ws.close(); });
  await opts.seedLater?.(e.workspace);
  if (opts.taxYear) localStorage.setItem('app', 'tax');
  const realOpen = window.open; const realCreate = URL.createObjectURL; const realPrompt = (globalThis as any).prompt;
  const downloads: { name: string; blob: Blob }[] = [];
  const opened: string[] = [];
  (window as any).open = (u: string) => { opened.push(u); return null; };
  (URL as any).createObjectURL = (b: Blob) => { downloads.push({ name: '', blob: b }); return 'blob:test'; };
  const realClick = (window as any).HTMLAnchorElement.prototype.click;
  (window as any).HTMLAnchorElement.prototype.click = function (this: any) { if (this.href === 'blob:test' && downloads.length) downloads[downloads.length - 1]!.name = this.download; else realClick.call(this); };
  t.after(async () => { (window as any).HTMLAnchorElement.prototype.click = realClick; localStorage.removeItem('app'); window.open = realOpen; URL.createObjectURL = realCreate; (globalThis as any).prompt = realPrompt; cleanup(); appAdmin.clear(); sessionStorage.clear(); await e.close(); });
  const user = userEvent.setup({ delay: null });
  // every error banner that ever shows, even for a moment (a screen can mend itself a second later and hide that it broke)
  const seenErrors: string[] = [];
  const watch = new MutationObserver((records) => {
    for (const r of records) for (const n of r.addedNodes) {
      if (!(n instanceof Element)) continue;
      for (const b of [n, ...n.querySelectorAll('.toast.err, .banner.err, [role=alert]')]) if (b.matches?.('.toast.err, .banner.err, [role=alert]')) { const x = (b.textContent ?? '').replace(/\s+/g, ' ').trim(); if (x && !seenErrors.includes(x)) seenErrors.push(x); }
    }
  });
  watch.observe(document.body, { childList: true, subtree: true, characterData: true });
  t.after(() => watch.disconnect());
  render(<App3 />);
  await user.type(await screen.findByLabelText('Username'), ADMIN.username);
  await user.type(screen.getByLabelText('Password'), ADMIN.password);
  await user.click(btn('Sign in'));
  await shown('Choose a company');
  await user.click(await screen.findByText('Open', { selector: 'button' }));
  const home = opts.taxYear ? 'Tax return' : 'Dashboard';
  await screen.findAllByTitle(home, {}, { timeout: 10000 });
  const accounts = opts.taxYear ? [] : await api<any[]>('GET', '/api/accounts');
  const acct = (code: string): string => accounts.find((a) => a.code === code)?.id;
  const go = async (group: string, item: string) => {
    await user.click((await screen.findAllByTitle(group))[0]!);
    await user.click(within(await screen.findByRole('group', { name: group })).getByText(item));
  };
  /** Start the screens again, as the same person (they read the lists afresh). */
  const reload = async () => { cleanup(); render(<App3 />); await screen.findAllByTitle(home, {}, { timeout: 10000 }); };
  /** Make a person with a role through the engine, and start the screens as them. */
  const tokens: Record<string, string> = {};
  const addUser = async (username: string, role: 'bookkeeper' | 'viewer' | 'owner') => {
    await api('POST', '/api/users', { username, name: username, role, password: PW });
    const r = await api<{ token: string }>('POST', '/api/session/login', { username, password: PW });
    tokens[username] = r.token;
  };
  const adminToken = sessionStorage.getItem('books.session');
  const asUser = async (username: string) => {
    cleanup();
    setToken(tokens[username]!);
    appAdmin.markPicked();
    render(<App3 />);
    await screen.findAllByTitle(home, {}, { timeout: 10000 });
  };
  const asAdmin = async () => { cleanup(); setToken(adminToken); appAdmin.markPicked(); render(<App3 />); await screen.findAllByTitle(home, {}, { timeout: 10000 }); };
  const pick = async (name: string, option: string | RegExp) => { await user.click(await screen.findByRole('combobox', { name })); await user.click(await screen.findByRole('option', { name: option })); };
  const prompts: string[] = [];
  (globalThis as any).prompt = (q: string) => { prompts.push(q); return answer.value; };
  const answer = { value: 'a good reason' as string | null };
  /** Switch off the engine's change feed, so a screen can only know a change happened if it reads again itself (the feed would hide a screen that forgot to). */
  const liveOff = () => {
    const real = globalThis.fetch;
    globalThis.fetch = ((input: any, init?: any) => (/\/api\/(events|changes)/.test(String(input)) ? Promise.reject(new TypeError('feed off')) : real(input, init))) as typeof fetch;
    t.after(() => { globalThis.fetch = real; });
  };
  const dialog = () => document.querySelector('dialog[open]') as HTMLElement;
  return { liveOff, seenErrors, e, user, accounts, acct, go, reload, addUser, asUser, asAdmin, pick, downloads, opened, prompts, answer, dialog };
}

/** Today's date as the screens write it for the test company (ISO is what the engine takes). */
export const D = { may: '2026-05-01', jun: '2026-06-10' };
