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

const MAX_LINES = 60;           // per request: the model answers about one line a second, and the engine waits for it
const TIME_LIMIT_MS = 120_000;
const here = dirname(fileURLToPath(import.meta.url));
const SOURCE = join(here, '..', 'native', 'books-suggest.swift');
const DEV_BUILD = join(here, '..', '..', '..', '.build', 'books-suggest');

export type AiPick = { accountId: string; why: string };
export type AiOutcome = { picks: Map<string, AiPick>; status: 'used' | 'unavailable' | 'off' | 'nothing_to_ask' };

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

/** Everything needed to ask, or the reason it cannot be asked: switched off, nothing to ask, no helper, or the model is not ready on this Mac. */
function prepare(lines: WaitingLine[], accounts: AcctRef[]): Prepared | AiOutcome['status'] {
  if (process.env.BOOKS_NO_AI === '1') return 'off';
  if (lines.length === 0) return 'nothing_to_ask';
  if (process.platform !== 'darwin' && !process.env.BOOKS_SUGGEST_BIN) return 'unavailable';
  const bin = helperPath();
  if (!bin) return 'unavailable';
  const ready = spawnSync(bin, ['--check'], { shell: false, timeout: 20_000, env: env(), stdio: ['ignore', 'ignore', 'ignore'] });
  if (ready.status !== 0) return 'unavailable';
  const asked = lines.slice(0, MAX_LINES);
  const usable = accounts.filter((a) => !a.archived && !a.control && a.type !== 'equity');
  const offered = new Map<number, AcctRef>(usable.map((a, i) => [i + 1, a]));
  const body = JSON.stringify({
    accounts: [...offered].map(([n, a]) => ({ n, label: `${a.code} ${a.name} (${a.type})` })),
    lines: asked.map((l) => ({ id: l.id, text: l.description, dir: l.amount > 0n ? 'in' : 'out' })),
  });
  return { bin, asked, offered, body };
}

export function askModel(lines: WaitingLine[], accounts: AcctRef[]): AiOutcome {
  const p = prepare(lines, accounts);
  if (typeof p === 'string') return { picks: new Map(), status: p };
  const r = spawnSync(p.bin, [], { input: p.body, timeout: TIME_LIMIT_MS, maxBuffer: 5_000_000, shell: false, env: env() });
  // a run cut short by the time limit still counts for the lines it finished
  return { picks: parseAnswers(r.stdout?.toString('utf8') ?? '', p.offered, new Map(p.asked.map((l) => [l.id, l]))), status: 'used' };
}

/** The same question, answered in the background so the screen can show progress: onProgress(done, total, next) after each line the model finishes. */
export function askModelLive(lines: WaitingLine[], accounts: AcctRef[], onProgress: (done: number, total: number, next: WaitingLine | null) => void): Promise<AiOutcome> {
  const p = prepare(lines, accounts);
  if (typeof p === 'string') return Promise.resolve({ picks: new Map(), status: p });
  const byId = new Map(p.asked.map((l) => [l.id, l]));
  return new Promise((resolve) => {
    let out = '';
    let answered = 0;
    const finish = () => resolve({ picks: parseAnswers(out, p.offered, byId), status: 'used' });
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
