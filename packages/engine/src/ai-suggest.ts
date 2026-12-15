// Account suggestions from Apple's on-device language model (Apple Intelligence), through a small helper program, books-suggest
// (native/books-suggest.swift). The model runs on this computer and nothing leaves it. It is asked only about bank lines the plain rules
// could not place, and it sees the account names plus each line's description and direction, never an amount or a date.
// Its answers are untrusted: only an account that was offered, is not the bank account itself and fits the direction of the money is
// accepted, anything else is dropped and the line keeps the rules' answer. The person reviews every proposal before anything is created.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AcctRef, WaitingLine } from './bank-suggest.ts';
import { runHelper } from './helpers.ts';
import { askCloud, type CloudFailure, type CloudProvider, type CloudRoute, failureText } from './ai-cloud.ts';

const MAX_LINES = 60;           // per request: the model answers about one line a second, and the engine waits for it
const TIME_LIMIT_MS = 120_000;
const here = dirname(fileURLToPath(import.meta.url));
const SOURCE = join(here, '..', 'native', 'books-suggest.swift');
const DEV_BUILD = join(here, '..', '..', '..', '.build', 'books-suggest');

export type AiPick = { accountId: string; why: string };
/** Who may be asked, decided by the caller from the company's setting and this computer's keys: nobody, Apple's on-device model, an outside service, or nobody because the chosen one cannot be used here. */
export type AiRoute = { kind: 'off' } | { kind: 'apple' } | { kind: 'unavailable'; provider: CloudProvider; reason: string } | ({ kind: 'cloud' } & CloudRoute);
export type AiOutcome = {
  picks: Map<string, AiPick>;
  status: 'used' | 'unavailable' | 'off' | 'nothing_to_ask';
  /** who answered (or was meant to), so the screen can say so */
  provider?: 'apple' | CloudProvider;
  /** why an outside service could not be used, in words for the person */
  reason?: string;
};

function helperPath(): string | null {
  if (process.env.BOOKS_SUGGEST_BIN && existsSync(process.env.BOOKS_SUGGEST_BIN)) return process.env.BOOKS_SUGGEST_BIN;
  const installed = join(here, 'books-suggest').replace('app.asar', 'app.asar.unpacked');
  if (existsSync(installed)) return installed;
  if (existsSync(SOURCE)) {
    const stale = !existsSync(DEV_BUILD) || statSync(DEV_BUILD).mtimeMs < statSync(SOURCE).mtimeMs;
    if (stale) {
      mkdirSync(dirname(DEV_BUILD), { recursive: true });
      const r = spawnSync('swiftc', ['-O', SOURCE, '-o', DEV_BUILD], { shell: false, timeout: 300_000, stdio: 'ignore' });
      if (r.status !== 0) return null;
    }
    return DEV_BUILD;
  }
  return null;
}

const env = () => ({ PATH: process.env.PATH ?? '' });

/** Apple's on-device model exists only on a Mac (the environment can name a stand-in helper, which is how tests run anywhere). */
export const appleSupported = () => process.platform === 'darwin' || !!process.env.BOOKS_SUGGEST_BIN || !!process.env.BOOKS_BILL_BIN;

let appleChecked: { at: number; bin: string | null; value: { available: boolean; reason: string | null } } | null = null;
/** The kept answer, if it is under a minute old and was found for the helper in use now (another helper is asked again). */
const keptReady = () => (appleChecked && Date.now() - appleChecked.at < 60_000 && appleChecked.bin === (appleSupported() ? helperPath() : null) ? appleChecked.value : null);
function readyVerdict(status: number | null, stdout: string): { available: boolean; reason: string | null } {
  const said = stdout.replace(/[\u0000-\u001f]/g, ' ').replace(/^unavailable:\s*/i, '').trim().slice(0, 200);
  return status === 0 ? { available: true, reason: null } : { available: false, reason: said ? `Apple Intelligence is not ready on this Mac: ${said}` : 'Apple Intelligence is not ready on this Mac.' };
}

/** The same check without holding the engine still: the helper is awaited, and the answer is kept for a minute, so a call made right after finds it ready. */
export async function appleReadyAsync(): Promise<{ available: boolean; reason: string | null }> {
  const kept = keptReady(); if (kept) return kept;
  if (!appleSupported()) return appleReady();
  const bin = helperPath();
  if (!bin) return appleReady();
  const r = await runHelper(bin, ['--check'], { timeoutMs: 20_000, maxBuffer: 10_000, env: env() });
  const value = readyVerdict(r.timedOut || r.failed ? null : r.status, r.stdout.toString('utf8'));
  appleChecked = { at: Date.now(), bin: appleSupported() ? helperPath() : null, value };
  return value;
}
/** Whether Apple's on-device model can be used on this computer right now and, if not, why in words for the person. Cached for a minute. */
export function appleReady(): { available: boolean; reason: string | null } {
  const kept = keptReady(); if (kept) return kept;
  let value: { available: boolean; reason: string | null };
  if (!appleSupported()) value = { available: false, reason: 'Apple Intelligence is only available on a Mac.' };
  else {
    const bin = helperPath();
    if (!bin) value = { available: false, reason: 'The Apple Intelligence helper is not part of this build.' };
    else {
      const r = spawnSync(bin, ['--check'], { shell: false, timeout: 20_000, env: env(), encoding: 'utf8' });
      value = readyVerdict(r.status, r.stdout ?? '');
    }
  }
  appleChecked = { at: Date.now(), bin: appleSupported() ? helperPath() : null, value };
  return value;
}

/** The account types a line can reasonably go to, by direction. Equity and the control accounts are never offered: those are decisions for a person. */
function fits(a: AcctRef, inbound: boolean): boolean {
  return inbound ? ['revenue', 'asset', 'liability'].includes(a.type) : ['expense', 'asset', 'liability'].includes(a.type);
}

/** Reads the model's answers (one JSON object per line, possibly cut short by the time limit) and keeps only the acceptable ones. */
export function parseAnswers(stdout: string, offered: Map<number, AcctRef>, lines: Map<string, WaitingLine>): Map<string, AiPick> {
  const picks = new Map<string, AiPick>();
  for (const row of stdout.split('\n')) {
    let o: { id?: unknown; n?: unknown; why?: unknown };
    try { o = JSON.parse(row); } catch { continue; }
    if (typeof o.id !== 'string' || typeof o.n !== 'number' || !Number.isInteger(o.n)) continue;
    const line = lines.get(o.id);
    const acct = offered.get(o.n);
    if (!line || !acct || acct.id === line.accountId || !fits(acct, line.amount > 0n)) continue;
    picks.set(o.id, { accountId: acct.id, why: typeof o.why === 'string' ? o.why.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 80) : '' });
  }
  return picks;
}

type Prepared = { bin: string; asked: WaitingLine[]; offered: Map<number, AcctRef>; body: string };

const offeredAccounts = (accounts: AcctRef[]) => new Map<number, AcctRef>(accounts.filter((a) => !a.archived && !a.control && a.type !== 'equity').map((a, i) => [i + 1, a]));

/** Everything needed to ask, or the reason it cannot be asked: switched off, nothing to ask, no helper, or the model is not ready on this Mac. */
function prepare(lines: WaitingLine[], accounts: AcctRef[], route: AiRoute): Prepared | AiOutcome['status'] {
  if (route.kind !== 'apple' || process.env.BOOKS_NO_AI === '1') return 'off'; // the company's choice decides; the environment switch is a second, hard off
  if (lines.length === 0) return 'nothing_to_ask';
  if (process.platform !== 'darwin' && !process.env.BOOKS_SUGGEST_BIN) return 'unavailable';
  const bin = helperPath();
  if (!bin) return 'unavailable';
  if (!appleReady().available) return 'unavailable'; // the answer is kept for a minute; askModelLive has already asked for it without holding the engine still
  const asked = lines.slice(0, MAX_LINES);
  const offered = offeredAccounts(accounts);
  const body = JSON.stringify({
    accounts: [...offered].map(([n, a]) => ({ n, label: `${a.code} ${a.name} (${a.type})` })),
    lines: asked.map((l) => ({ id: l.id, text: l.description, dir: l.amount > 0n ? 'in' : 'out' })),
  });
  return { bin, asked, offered, body };
}

/** The direct, waiting form. It only ever uses Apple's on-device model: an outside service is reached only through askModelLive, which does not hold the engine still. */
export function askModel(lines: WaitingLine[], accounts: AcctRef[], route: AiRoute): AiOutcome {
  if (route.kind === 'cloud' || route.kind === 'unavailable') return { picks: new Map(), status: 'unavailable', provider: route.kind === 'cloud' ? route.provider : route.provider, reason: 'This direct call never sends text to an outside service.' };
  const p = prepare(lines, accounts, route);
  if (typeof p === 'string') return { picks: new Map(), status: p, ...(route.kind === 'apple' ? { provider: 'apple' as const } : {}) };
  const r = spawnSync(p.bin, [], { input: p.body, timeout: TIME_LIMIT_MS, maxBuffer: 5_000_000, shell: false, env: env() });
  // a run cut short by the time limit still counts for the lines it finished
  return { picks: parseAnswers(r.stdout?.toString('utf8') ?? '', p.offered, new Map(p.asked.map((l) => [l.id, l]))), status: 'used', provider: 'apple' };
}

/** The same question, answered in the background so the screen can show progress: onProgress(done, total, next) after each line the model finishes. */
export function askModelLive(lines: WaitingLine[], accounts: AcctRef[], route: AiRoute, onProgress: (done: number, total: number, next: WaitingLine | null) => void): Promise<AiOutcome> {
  if (route.kind === 'unavailable') return Promise.resolve({ picks: new Map(), status: 'unavailable', provider: route.provider, reason: route.reason });
  if (route.kind === 'cloud') return askOutside(lines, accounts, route, onProgress);
  // the readiness of the on-device model is found out first without holding the engine still; prepare below then finds it already known
  const warm = route.kind === 'apple' && lines.length > 0 && process.env.BOOKS_NO_AI !== '1' ? appleReadyAsync() : Promise.resolve(null);
  return warm.then(() => runLive(lines, accounts, route, onProgress));
}

function runLive(lines: WaitingLine[], accounts: AcctRef[], route: AiRoute, onProgress: (done: number, total: number, next: WaitingLine | null) => void): Promise<AiOutcome> {
  const p = prepare(lines, accounts, route);
  if (typeof p === 'string') return Promise.resolve({ picks: new Map(), status: p, ...(route.kind === 'apple' ? { provider: 'apple' as const } : {}) });
  const byId = new Map(p.asked.map((l) => [l.id, l]));
  return new Promise((resolve) => {
    let out = '';
    let answered = 0;
    const finish = () => resolve({ picks: parseAnswers(out, p.offered, byId), status: 'used', provider: 'apple' });
    const child = spawn(p.bin, [], { shell: false, env: env(), stdio: ['pipe', 'pipe', 'ignore'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), TIME_LIMIT_MS);
    onProgress(0, p.asked.length, p.asked[0] ?? null);
    child.stdout.on('data', (d: Buffer) => {
      out += d.toString('utf8');
      if (out.length > 5_000_000) { child.kill('SIGKILL'); return; }
      answered = out.split('\n').filter((r) => r.trim().startsWith('{')).length;
      onProgress(Math.min(answered, p.asked.length), p.asked.length, p.asked[answered] ?? null);
    });
    child.on('error', () => { clearTimeout(timer); finish(); });
    child.on('close', () => { clearTimeout(timer); finish(); });
    child.stdin.on('error', () => { /* the helper ended early; what it answered still counts */ });
    child.stdin.end(p.body);
  });
}

/** An outside service: one request per batch of lines. A failure keeps the answers already received, and the screen is told why it stopped. */
async function askOutside(lines: WaitingLine[], accounts: AcctRef[], route: Extract<AiRoute, { kind: 'cloud' }>, onProgress: (done: number, total: number, next: WaitingLine | null) => void): Promise<AiOutcome> {
  if (process.env.BOOKS_NO_AI === '1') return { picks: new Map(), status: 'off', provider: route.provider };
  if (lines.length === 0) return { picks: new Map(), status: 'nothing_to_ask', provider: route.provider };
  const offered = offeredAccounts(accounts);
  const { text, failure } = await askCloud({ provider: route.provider, model: route.model, apiKey: route.apiKey, maxLines: route.maxLines, anonymize: route.anonymize }, lines, offered, onProgress);
  const picks = parseAnswers(text, offered, new Map(lines.map((l) => [l.id, l])));
  if (failure && picks.size === 0) return { picks, status: 'unavailable', provider: route.provider, reason: failureText[failure as CloudFailure] };
  return { picks, status: 'used', provider: route.provider, ...(failure ? { reason: failureText[failure as CloudFailure] } : {}) };
}
