// Several people at once (stage 6 of the hub-and-spoke plan). While the app is open, it asks the engine every few seconds whether anything in the
// books changed. When it did (by anyone), `useLiveTick` changes and every list and record on the screen that was loaded with useGet reads itself
// again, quietly: what is on the screen is never more than a few seconds old. Nothing that someone is typing is replaced (see the forms).
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { api, ApiFailure, getToken } from './api.ts';
import { confirmBox } from './Confirm';
import { createPortal } from 'react-dom';
import { PresenceSlot } from './Slideout.tsx';

type Who = { id: string; name: string; editing?: boolean };

const LiveContext = createContext(0);
const ViewersContext = createContext<Record<string, Who[]>>({});
/** Changes whenever the books changed since the screen last looked. Add it to what a load depends on to reload with it. */
export const useLiveTick = () => useContext(LiveContext);

/** Said on the window when this window itself changed the books outside the page's own screen, so lists read again at once. */
export const BOOKS_CHANGED = 'books:changed';
export const POLL_MS = 4000;
/** One id for this window, so the engine can tell two windows of the same person apart. */
const WINDOW_ID = (() => { try { return crypto.randomUUID(); } catch { return `w-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`; } })();

/**
 * The live channel: the engine writes to one open response (server-sent events) whenever the books change or somebody opens or leaves a record,
 * and this window reads it as it arrives. Reading a stream with fetch rather than EventSource is on purpose: it can carry the sign-in token.
 * If the stream is not there (the server is away, or it dropped) the screen asks every few seconds instead and tries the stream again, so
 * nothing depends on it. `meId` is the signed-in person, so that their own other windows are not reported as "someone else".
 */
export function LiveProvider({ children, meId }: { children: React.ReactNode; meId: string }) {
  const [tick, setTick] = useState(0);
  const [viewers, setViewers] = useState<Record<string, Who[]>>({});
  const last = useRef<number | null>(null);
  const connected = useRef(false);
  const dirty = useRef(false);
  useEffect(() => {
    let stopped = false;
    let ctl: AbortController | null = null;
    const moved = () => { if (document.hidden) dirty.current = true; else setTick((t) => t + 1); };
    const seen = (version: number, announce: boolean) => { const was = last.current; last.current = version; if (announce && was !== null && was !== version) moved(); };
    const handle = (event: string, data: { version?: number; viewers?: Record<string, Who[]> }) => {
      if (event === 'hello') { seen(data.version ?? 0, true); setViewers(data.viewers ?? {}); }
      else if (event === 'change') seen(data.version ?? 0, true);
      else if (event === 'viewers') setViewers(data.viewers ?? {});
    };
    const poll = async () => {
      if (stopped || connected.current || document.hidden) return;
      try { seen((await api<{ version: number }>('GET', '/api/changes')).version, true); } catch { /* the link watch and the sign-in box deal with that */ }
    };
    const run = async () => {
      let wait = 1000;
      while (!stopped) {
        try {
          ctl = new AbortController();
          const token = getToken();
          const res = await fetch('/api/events', { headers: { accept: 'text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) }, signal: ctl.signal });
          if (!res.ok || !res.body) { await api('GET', '/api/changes').catch(() => {}); throw new Error('no stream'); } // the same request tells the app if the sign-in ended
          connected.current = true; wait = 1000;
          const reader = res.body.getReader();
          const text = new TextDecoder();
          let buf = '';
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += text.decode(value, { stream: true });
            let i: number;
            while ((i = buf.indexOf('\n\n')) >= 0) {
              const block = buf.slice(0, i); buf = buf.slice(i + 2);
              const m = /^event: (\w+)\ndata: (.*)$/s.exec(block);
              if (m) { try { handle(m[1]!, JSON.parse(m[2]!)); } catch { /* a line that is not ours */ } }
            }
          }
        } catch { /* fall through to the wait below */ }
        connected.current = false;
        if (stopped) return;
        await new Promise((r) => setTimeout(r, wait));
        wait = Math.min(wait * 2, 15_000);
      }
    };
    void run();
    void poll();
    const timer = window.setInterval(() => { void poll(); }, POLL_MS);
    const back = () => { if (document.hidden) return; if (dirty.current) { dirty.current = false; setTick((t) => t + 1); } void poll(); };
    document.addEventListener('visibilitychange', back);
    const changedHere = () => setTick((t) => t + 1); // something was made in an overlay over this page (the "New" menu): read the page's lists again now
    window.addEventListener(BOOKS_CHANGED, changedHere);
    return () => { window.removeEventListener(BOOKS_CHANGED, changedHere); stopped = true; ctl?.abort(); window.clearInterval(timer); document.removeEventListener('visibilitychange', back); };
  }, []);
  const others = Object.fromEntries(Object.entries(viewers).map(([k, v]) => [k, v.filter((u) => u.id !== meId)]).filter(([, v]) => (v as Who[]).length > 0));
  return <LiveContext.Provider value={tick}><ViewersContext.Provider value={others}>{children}</ViewersContext.Provider></LiveContext.Provider>;
}

/**
 * Says to the engine which record this window has open while the component is on screen (again every 15 seconds, and "none" when it goes), and
 * returns the other people who have the same one open. It is only advice: nobody is ever stopped from opening a record.
 */
export function useViewing(record: string | null): Who[] {
  const all = useContext(ViewersContext);
  useEffect(() => {
    if (!record) return;
    const say = (r: string | null, editing?: boolean) => { api('PUT', '/api/presence/viewing', { tab: WINDOW_ID, record: r, ...(editing ? { editing: true } : {}) }).catch(() => {}); };
    say(record);
    const t = window.setInterval(() => say(record), 15_000);
    // Typing or choosing something inside a slideout or dialog while this record is open counts as working on it; said at most every 3 seconds.
    let last = 0;
    const typed = (e: Event) => {
      if (!(e.target instanceof Element) || !e.target.closest('.slideout, dialog')) return;
      const n = Date.now();
      if (n - last < 3000) return;
      last = n; say(record, true);
    };
    document.addEventListener('input', typed, true);
    return () => { document.removeEventListener('input', typed, true); window.clearInterval(t); say(null); };
  }, [record]);
  return record ? all[record] ?? [] : [];
}

/** "Bea", "Bea and Vic", "Bea, Vic and Cy". */
const joinNames = (names: string[]) => (names.length <= 1 ? names[0] ?? '' : names.length === 2 ? `${names[0]} and ${names[1]}` : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

/**
 * Put this where a record is shown: it announces the record as open and draws a small speech cloud right below the title of the slideout when
 * someone else has it open: "Opened by Bea", and "Bea is working…" (with the dots rising and falling) while they are typing in it.
 * It is advice only; what protects the data is the edit check on save.
 */
export function WorkingHere({ record }: { record: string | null }) {
  const others = useViewing(record);
  const slot = useContext(PresenceSlot);
  if (others.length === 0) return null;
  const working = others.filter((u) => u.editing).map((u) => u.name);
  const cloud = (
    <div className={'presence-cloud' + (working.length ? ' working' : '')} role="status">
      {working.length
        ? <>{joinNames(working)} {working.length === 1 ? 'is' : 'are'} working<span className="presence-dots" aria-hidden="true"><i>.</i><i>.</i><i>.</i></span></>
        : <>Opened by {joinNames(others.map((u) => u.name))}</>}
    </div>
  );
  return slot ? createPortal(cloud, slot) : cloud;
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
