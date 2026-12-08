// Several people at once (stage 6 of the hub-and-spoke plan). While the app is open, it asks the engine every few seconds whether anything in the
// books changed. When it did (by anyone), `useLiveTick` changes and every list and record on the screen that was loaded with useGet reads itself
// again, quietly: what is on the screen is never more than a few seconds old. Nothing that someone is typing is replaced (see the forms).
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { api, ApiFailure } from './api.ts';
import { confirmBox } from './Confirm';

const LiveContext = createContext(0);
/** Changes whenever the books changed since the screen last looked. Add it to what a load depends on to reload with it. */
export const useLiveTick = () => useContext(LiveContext);

export const POLL_MS = 4000;

export function LiveProvider({ children }: { children: React.ReactNode }) {
  const [tick, setTick] = useState(0);
  const last = useRef<number | null>(null);
  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;
    const look = async () => {
      if (stopped || document.hidden) return;
      try {
        const c = await api<{ version: number }>('GET', '/api/changes');
        if (stopped) return;
        if (last.current !== null && c.version !== last.current) setTick((t) => t + 1);
        last.current = c.version;
      } catch { /* the link watch and the sign-in box deal with a server that is away or a session that ended */ }
    };
    void look();
    timer = window.setInterval(() => { void look(); }, POLL_MS);
    const back = () => { if (!document.hidden) void look(); }; // a window brought back to the front looks at once
    document.addEventListener('visibilitychange', back);
    return () => { stopped = true; window.clearInterval(timer); document.removeEventListener('visibilitychange', back); };
  }, []);
  return <LiveContext.Provider value={tick}>{children}</LiveContext.Provider>;
}

/** Who else has the app open right now (their names), for warnings before something that affects everyone. Empty when it cannot tell. */
export async function othersHere(): Promise<string[]> {
  try { return (await api<{ others: string[] }>('GET', '/api/presence')).others; } catch { return []; }
}

/** "Bea and Vic are signed in right now. " or an empty string, to put in front of a warning. */
export function hereNote(names: string[]): string {
  if (names.length === 0) return '';
  const who = names.length === 1 ? names[0]! : names.length === 2 ? `${names[0]} and ${names[1]}` : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `${who} ${names.length === 1 ? 'is' : 'are'} using the books right now. `;
}

/** True when the engine refused a save because someone else saved the same record first (see the engine's `rev` and `baseRev`). */
export const isConflict = (e: unknown): e is ApiFailure => e instanceof ApiFailure && e.code === 'changed_elsewhere';

/** Shown in place of the usual error when a save was refused because the record changed under the person: what happened, and how to carry on. */
export function ConflictNotice({ message, onLoad, label = 'Load their version' }: { message: string; onLoad: () => void; label?: string }) {
  return (
    <div className="banner warn" role="alert" style={{ display: 'flex', gap: 12, alignItems: 'center', justifyContent: 'space-between' }}>
      <span>{message}</span>
      <button type="button" className="btn" onClick={onLoad}>{label}</button>
    </div>
  );
}

/**
 * Before something that affects everyone who is working (closing a period, switching company, a restore): when other people have the app open,
 * say who and what will happen to them and ask. When nobody else is here this answers yes at once, so working alone is never slowed down.
 */
export async function confirmWithOthers(what: string, opts: { label?: string; danger?: boolean } = {}): Promise<boolean> {
  const names = await othersHere();
  if (names.length === 0) return true;
  return confirmBox(`${hereNote(names)}${what}`, { label: opts.label ?? 'Continue', danger: opts.danger });
}
