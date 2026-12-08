// The live channel (stage 6b of the hub-and-spoke plan): one long-lived HTTPS response per open window, GET /api/events, that the engine writes
// to whenever something happens that other screens should know about. It is server-sent events: plain text over the same TLS connection and the
// same sign-in and device checks as every other request, going one way only (from the engine to the window). Everything a window does itself
// (saying which record it has open) is an ordinary request.
//
// What goes down it:
//   hello    on connecting: where the audit trail stands and who has which record open
//   change   the audit trail moved (anyone saved anything): screens read themselves again
//   viewers  who has which record open, whenever that changes (it is only advice: nobody is ever locked out)
//   a comment line every 20 seconds, so a link that went quiet is noticed and the idle limits of the network do not close it
//
// Rules that are final:
//   - A stream lives only as long as the sign-in (and, over the network, the device) that opened it. They are checked on every change and every
//     10 seconds; the moment either is gone the stream ends.
//   - A person has at most 6 streams and the engine at most 48, so a runaway screen cannot hold the engine open.
//   - Who has a record open is kept in memory only, per window, and forgotten after 45 seconds unless the window says again (it does, every 15).
//   - Records are named by kind and id (customers/<id>) from a short list; anything else is refused.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Workspace } from './workspace.ts';

export const MAX_STREAMS_PER_USER = 6;
export const MAX_STREAMS = 48;
export const VIEWING_SECONDS = 45;
export const TICK_MS = 10_000;
/** How long someone counts as working on a record after the last thing they typed in it. */
export const EDITING_MS = 8000;
const MAX_VIEWING = 300;
const MAX_VIEWING_PER_USER = 20;

export const RECORD_KEY = /^(customers|vendors|invoices|credit-memos|bills|vendor-credits|entries)\/[\w-]{1,64}$/;
const TAB_ID = /^[\w-]{8,64}$/;

type Who = { id: string; name: string };
type Viewer = Who & { editing: boolean };
type Stream = { res: ServerResponse; user: Who; alive: () => boolean };
type Viewing = { user: Who; record: string; at: number; editAt: number };

export type Live = ReturnType<typeof createLive>;

export function createLive(o: { version: () => { version: number; by: Who | null }; now?: () => number; tickMs?: number }) {
  const now = o.now ?? Date.now;
  const streams = new Set<Stream>();
  const viewing = new Map<string, Viewing>(); // `${user id}|${window id}`
  let lastVersion = -1;
  let lastViewers = '{}';
  let timer: ReturnType<typeof setInterval> | undefined;
  let beat = 0;

  const send = (s: Stream, event: string, data: unknown) => {
    try { s.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { drop(s); }
  };
  const drop = (s: Stream) => {
    if (!streams.delete(s)) return;
    try { s.res.end(); } catch { /* already gone */ }
    if (streams.size === 0 && timer) { clearInterval(timer); timer = undefined; }
  };
  const viewersNow = (): Record<string, Viewer[]> => {
    const out: Record<string, Viewer[]> = {};
    const t = now();
    for (const v of viewing.values()) {
      const list = (out[v.record] ??= []);
      const editing = t - v.editAt < EDITING_MS; // working in any one of their windows
      const have = list.find((u) => u.id === v.user.id);
      if (have) have.editing ||= editing; else list.push({ ...v.user, editing });
    }
    return out;
  };
  const broadcastViewers = () => {
    const cur = JSON.stringify(viewersNow());
    if (cur === lastViewers) return;
    lastViewers = cur;
    for (const s of [...streams]) send(s, 'viewers', { viewers: JSON.parse(cur) });
  };
  const sweep = () => {
    const cutoff = now() - VIEWING_SECONDS * 1000;
    for (const [k, v] of viewing) if (v.at < cutoff) viewing.delete(k);
  };
  /** Ends every stream whose sign-in (or device) is gone, and the open-record notes of people who have no stream left. */
  const revalidate = () => {
    for (const s of [...streams]) { let ok = false; try { ok = s.alive(); } catch { ok = false; } if (!ok) drop(s); }
    for (const [k, v] of viewing) if (![...streams].some((s) => s.user.id === v.user.id)) viewing.delete(k);
  };
  /** Tells every window if the audit trail moved since the last time anyone looked. Cheap: one row. */
  function check() {
    let v: { version: number; by: Who | null };
    try { v = o.version(); } catch { return; }
    if (v.version === lastVersion) return;
    const first = lastVersion === -1;
    lastVersion = v.version;
    if (first) return;
    revalidate();
    for (const s of [...streams]) send(s, 'change', v);
  }
  const tick = () => {
    sweep(); revalidate(); check(); broadcastViewers();
    if (++beat % 2 === 0) for (const s of [...streams]) { try { s.res.write(': ping\n\n'); } catch { drop(s); } }
  };

  return {
    /**
     * Turns a request into a stream. False when a limit is reached (the caller answers 429). From here the response belongs to this module.
     * `alive` says whether the sign-in (and device) that opened it still stand.
     */
    attach(req: IncomingMessage, res: ServerResponse, user: Who, alive: () => boolean): boolean {
      revalidate();
      if (streams.size >= MAX_STREAMS || [...streams].filter((s) => s.user.id === user.id).length >= MAX_STREAMS_PER_USER) return false;
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      res.socket?.setNoDelay(true);
      res.socket?.setTimeout(0);
      const s: Stream = { res, user, alive };
      streams.add(s);
      if (!timer) { timer = setInterval(tick, o.tickMs ?? TICK_MS); timer.unref?.(); }
      const gone = () => { drop(s); sweepOwner(user.id); broadcastViewers(); };
      req.on('close', gone); res.on('close', gone); res.on('error', gone);
      const v = o.version();
      if (lastVersion === -1) lastVersion = v.version;
      send(s, 'hello', { version: v.version, viewers: viewersNow() });
      return true;
    },
    /** Called after anything that may have written: windows read again if the audit trail moved. */
    changed: check,
    /** Which record (if any) a window has open. Returns false for a name that is not a record. */
    view(user: Who, tab: unknown, record: unknown, editing?: unknown): boolean {
      if (typeof tab !== 'string' || !TAB_ID.test(tab)) return false;
      if (editing !== undefined && typeof editing !== 'boolean') return false;
      if (record !== null && (typeof record !== 'string' || !RECORD_KEY.test(record))) return false;
      const key = `${user.id}|${tab}`;
      if (record === null) viewing.delete(key);
      else {
        sweep();
        if (!viewing.has(key) && (viewing.size >= MAX_VIEWING || [...viewing.values()].filter((v) => v.user.id === user.id).length >= MAX_VIEWING_PER_USER)) return false;
        const before = viewing.get(key);
        // saying where the window is again does not count as work; only `editing: true` does, and only for this record
        const editAt = editing === true ? now() : before && before.record === record ? before.editAt : 0;
        viewing.set(key, { user, record, at: now(), editAt });
        if (editing === true) { const t = setTimeout(broadcastViewers, EDITING_MS + 50); t.unref?.(); } // so "working" ends for others even if nothing else happens
      }
      broadcastViewers();
      return true;
    },
    /** A sign-in or a device was ended: streams that no longer stand are closed now rather than at the next tick. */
    revalidate() { revalidate(); broadcastViewers(); },
    /** Closes everything (the company was switched or the server went off). */
    closeAll() { for (const s of [...streams]) drop(s); viewing.clear(); lastViewers = '{}'; lastVersion = -1; },
    get streams() { return streams.size; },
    /** The people who have a window open (a stream is how a window says it is there). */
    users(): Who[] { const seen = new Map<string, Who>(); for (const s of streams) seen.set(s.user.id, s.user); return [...seen.values()]; },
    viewers: viewersNow,
    /** For tests: one pass of the timer's work. */
    _tick: tick,
  };

  function sweepOwner(userId: string) {
    if ([...streams].some((s) => s.user.id === userId)) return;
    for (const [k, v] of viewing) if (v.user.id === userId) viewing.delete(k);
  }
}

const lives = new WeakMap<Workspace, Live>();
/** The live channel of a workspace: shared by every listener that serves it. */
export function liveOf(workspace: Workspace): Live {
  let l = lives.get(workspace);
  if (!l) lives.set(workspace, (l = createLive({ version: () => { const v = workspace.service?.changeVersion(); return v ? { version: v.version, by: v.by } : { version: 0, by: null }; } })));
  return l;
}
