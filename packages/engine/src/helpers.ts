// Running the small helper programs (text recognition, the on-device model) without freezing the engine. Each run is asynchronous, has a time
// limit and an output limit, and takes one of a few slots: past them, work waits its turn, and when too much is already waiting it is refused
// with a plain message instead of piling up.
import { spawn } from 'node:child_process';
import { ApiError } from './errors.ts';

const MAX_RUNNING = 2;
const MAX_WAITING = 6;
let running = 0;
const waiting: (() => void)[] = [];

/** Runs `fn` when a slot is free. At most MAX_RUNNING at once, at most MAX_WAITING queued; beyond that, a 429. */
export async function inSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= MAX_RUNNING) {
    if (waiting.length >= MAX_WAITING) throw new ApiError(429, 'busy', 'The engine is busy reading other files. Try again in a moment.');
    await new Promise<void>((resolve) => waiting.push(resolve)); // the slot is handed over, so `running` stays as it is
  } else running++;
  try { return await fn(); }
  finally { const next = waiting.shift(); if (next) next(); else running--; }
}
/** For tests: how many runs are going and waiting. */
export const slotsInUse = () => ({ running, waiting: waiting.length });

export type HelperRun = { status: number | null; stdout: Buffer; timedOut: boolean; overflow: boolean; failed: boolean };

/** Runs a program with no shell, a time limit and an output limit, and never throws. The input goes to its standard input. */
export function runHelper(bin: string, args: string[], o: { input?: Buffer | string; timeoutMs: number; maxBuffer: number; env: Record<string, string> }): Promise<HelperRun> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0, timedOut = false, overflow = false, failed = false;
    const child = spawn(bin, args, { shell: false, env: o.env, stdio: ['pipe', 'pipe', 'ignore'] });
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, o.timeoutMs);
    child.stdout.on('data', (d: Buffer) => {
      size += d.length;
      if (size > o.maxBuffer) { overflow = true; child.kill('SIGKILL'); return; }
      chunks.push(d);
    });
    const end = (status: number | null) => { clearTimeout(timer); resolve({ status, stdout: Buffer.concat(chunks), timedOut, overflow, failed }); };
    child.on('error', () => { failed = true; end(null); });
    child.on('close', (code) => end(code));
    child.stdin.on('error', () => { /* it ended early; what it said still counts */ });
    child.stdin.end(o.input);
  });
}

const readyCache = new Map<string, { ok: boolean; at: number }>();
/** Whether a helper says it can run here (`--check`). Remembered for a few minutes, so asking does not cost a process every time. */
export async function helperReady(bin: string, env: Record<string, string>): Promise<boolean> {
  const hit = readyCache.get(bin);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.ok;
  const r = await runHelper(bin, ['--check'], { timeoutMs: 20_000, maxBuffer: 10_000, env });
  const ok = r.status === 0;
  readyCache.set(bin, { ok, at: Date.now() });
  return ok;
}

/** What a helper program may see of the environment: the search path, and on Windows the few variables its runtime cannot start without. Nothing else (no keys, no home folder). */
export function helperEnv(): Record<string, string> {
  const keep = process.platform === 'win32' ? ['PATH', 'SystemRoot', 'windir', 'TEMP', 'TMP'] : ['PATH'];
  const env: Record<string, string> = {};
  for (const k of keep) { const v = process.env[k] ?? process.env[k.toUpperCase()]; if (v !== undefined) env[k] = v; }
  if (env.PATH === undefined) env.PATH = '';
  return env;
}
