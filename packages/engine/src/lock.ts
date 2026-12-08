// One engine per company file. An engine that opens a company file takes an exclusive lock beside it (`<file>.lock`); a second engine, on this
// computer or on another one reaching the same folder over a shared drive, is refused with a message saying who has it.
//
// The lock is a small file made with "create, fail if it exists", which is atomic on every system we run on. It records who holds it
// (computer name, process, time). It is released when the company is closed or replaced, and when the program exits normally.
// A crash leaves the file behind, so a lock is also treated as dead when:
//   - it was made on this computer and the process that made it no longer exists, or
//   - it was made on another computer (a shared drive: we cannot ask that computer about its processes) and its heartbeat, the file's
//     modified time which the holder refreshes every 20 seconds, has not moved for 2 minutes.
// A lock file that cannot be read is judged by that same heartbeat rule, never taken over at once.
import { existsSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { ApiError } from './errors.ts';

export const LOCK_HEARTBEAT_MS = 20_000;
export const LOCK_STALE_AFTER_MS = 120_000;

export type LockHolder = { machine: string; pid: number; since: string; token: string };
export type LockOptions = {
  /** This computer's name; tests pass another to stand in for a second computer. */
  machine?: string;
  pid?: number;
  /** Whether a process exists on this computer. */
  isAlive?: (pid: number) => boolean;
  now?: () => number;
  staleAfterMs?: number;
  /** Refresh the heartbeat on a timer. On by default; tests that drive the clock turn it off. */
  heartbeat?: boolean;
  /** How often the heartbeat runs; tests shorten it. */
  heartbeatMs?: number;
  /** Called once if the lock is found taken over or gone while it is held (a computer that slept, a shared drive that dropped away): the holder must stop writing. */
  onLost?: () => void;
};
export type HeldLock = { readonly path: string; readonly token: string; /** True once the lock was found taken over or gone */ readonly lost: boolean; release(): void };

export const lockPathOf = (companyPath: string) => `${companyPath}.lock`;

const processExists = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
};

function readHolder(lockPath: string): LockHolder | null {
  try {
    const v = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<LockHolder>;
    if (typeof v.machine === 'string' && Number.isInteger(v.pid) && typeof v.since === 'string' && typeof v.token === 'string')
      return { machine: v.machine.slice(0, 100), pid: v.pid as number, since: v.since, token: v.token };
  } catch { /* unreadable */ }
  return null;
}

/** Who holds the lock on this company file right now, or null when nobody does (no lock, or a dead one). */
export function lockHolder(companyPath: string, o: LockOptions = {}): LockHolder | null {
  const lockPath = lockPathOf(companyPath);
  if (!existsSync(lockPath)) return null;
  const now = (o.now ?? Date.now)();
  const machine = o.machine ?? hostname();
  const holder = readHolder(lockPath);
  let fresh = true;
  try { fresh = now - statSync(lockPath).mtimeMs < (o.staleAfterMs ?? LOCK_STALE_AFTER_MS); } catch { return null; }
  if (holder && holder.machine === machine) return (o.isAlive ?? processExists)(holder.pid) ? holder : null;
  // Another computer, or a lock file we cannot read: only its heartbeat tells.
  return fresh ? holder ?? { machine: 'another computer', pid: 0, since: '', token: '' } : null;
}

const held = new Set<HeldLock>();
process.once('exit', () => { for (const l of [...held]) l.release(); });

const describe = (h: LockHolder, here: string) =>
  `This company file is already open${h.machine === here ? ' in another copy of the program on this computer' : ` on ${h.machine}`}${h.since ? ` (since ${h.since.slice(0, 16).replace('T', ' ')})` : ''}. Close it there first.`;

/** Takes the lock, or throws a 409 `file_in_use` saying who has it. */
export function acquireLock(companyPath: string, o: LockOptions = {}): HeldLock {
  const lockPath = lockPathOf(companyPath);
  const machine = o.machine ?? hostname();
  const token = randomBytes(16).toString('hex');
  const mine: LockHolder = { machine, pid: o.pid ?? process.pid, since: new Date((o.now ?? Date.now)()).toISOString(), token };
  const gate = `${lockPath}.takeover`;
  const busy = () => new ApiError(409, 'file_in_use', 'This company file is being opened by another program. Try again.');
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      writeFileSync(lockPath, JSON.stringify(mine), { flag: 'wx', mode: 0o600 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const other = lockHolder(companyPath, o);
      if (other) throw new ApiError(409, 'file_in_use', describe(other, machine));
      // A dead lock. Taking it over is done by one program at a time (a second small file made with "create, fail if it exists" is the turn),
      // and the lock is judged again inside the turn: without it two programs that both found the lock dead could each remove the other's
      // new lock and both believe they hold the file.
      try { writeFileSync(gate, token, { flag: 'wx', mode: 0o600 }); }
      catch (g) {
        if ((g as NodeJS.ErrnoException).code !== 'EEXIST') throw g;
        try { if ((o.now ?? Date.now)() - statSync(gate).mtimeMs > 30_000) unlinkSync(gate); } catch { /* gone already */ } // a turn left behind by a crash
        throw busy();
      }
      try {
        const again = lockHolder(companyPath, o);
        if (again) throw new ApiError(409, 'file_in_use', describe(again, machine));
        try { unlinkSync(lockPath); } catch { /* already gone */ }
        try { writeFileSync(lockPath, JSON.stringify(mine), { flag: 'wx', mode: 0o600 }); break; } catch (e2) { if ((e2 as NodeJS.ErrnoException).code !== 'EEXIST') throw e2; throw busy(); }
      } finally { try { unlinkSync(gate); } catch { /* ignore */ } }
    }
    if (attempt === 2) throw busy();
  }
  let timer: NodeJS.Timeout | undefined;
  let lost = false;
  const lock: HeldLock = {
    path: lockPath, token,
    get lost() { return lost; },
    release() {
      if (timer) clearInterval(timer);
      held.delete(lock);
      // Only remove a lock that is still ours: never one another engine took over after ours went stale.
      if (readHolder(lockPath)?.token === token) { try { unlinkSync(lockPath); } catch { /* already gone */ } }
    },
  };
  held.add(lock);
  if (o.heartbeat !== false) {
    timer = setInterval(() => {
      try {
        const now = readHolder(lockPath);
        if (now?.token === token) { const t = new Date(); utimesSync(lockPath, t, t); return; }
        // Not ours any more: the file is gone, or another engine holds it (this computer was asleep or cut off for longer than the lock lives).
        // Two engines must never write to one company file, so this one lets go: it stops, and does not touch the other's lock.
        if (existsSync(lockPath) || now === null) {
          if (!existsSync(lockPath)) { try { writeFileSync(lockPath, JSON.stringify(mine), { flag: 'wx', mode: 0o600 }); const t = new Date(); utimesSync(lockPath, t, t); return; } catch { /* someone made one in the meantime */ } } // gone: take it back if nobody did
          lost = true; if (timer) clearInterval(timer);
          try { o.onLost?.(); } catch { /* ignore */ }
        }
      } catch { /* the drive may be away for a moment */ }
    }, o.heartbeatMs ?? LOCK_HEARTBEAT_MS);
    timer.unref();
  }
  return lock;
}
