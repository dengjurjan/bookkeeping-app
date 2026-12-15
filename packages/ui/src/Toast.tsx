import { useEffect, useRef, useState } from 'react';
import { fdText } from './dates.tsx';
import type { Issue } from './api.ts';

// Every answer the program gives to something the person just did ("Name saved.", "Picture removed.") appears here,
// in one place, instead of pushing the page around. A message can be pinned to keep it on screen until it is dismissed.
// Problems that need fixing stay beside the field they are about.
type Kind = 'ok' | 'warn' | 'err';
type Item = { id: number; kind: Kind; text: string; pinned: boolean };
const listeners = new Set<(i: Item) => void>();
const retractors = new Set<(text: string, kind: Kind) => void>();
let next = 1;

const TITLE: Record<Kind, string> = { ok: 'Success', warn: 'Warning', err: 'Error' };

/** Shows a message: successes for one second, warnings for a few seconds, errors for seven seconds (unless the person pins one). Safe to call from anywhere. */
export function toast(text: string, kind: Kind = 'ok') {
  const item = { id: next++, kind, text, pinned: false }; // nothing starts pinned; only the person pins
  listeners.forEach((l) => l(item));
}

/** Takes back a message that is no longer true (an error whose cause the person has just fixed). A message the person pinned stays. */
export function retract(text: string, kind: Kind) { retractors.forEach((r) => r(text, kind)); }

const SHOW_MS: Record<Kind, number> = { ok: 1000, warn: 9000, err: 7000 }; // problems take longer to read, but they still leave by themselves
const MAX_VISIBLE = 4;

function Pin({ pinned }: { pinned: boolean }) {
  // One drawing, two states: laid at an angle and outlined when loose, upright and filled when it holds the message in place.
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" strokeWidth="1.3" strokeLinejoin="round" strokeLinecap="round"
      fill={pinned ? 'currentColor' : 'none'} stroke="currentColor" style={{ transform: pinned ? 'none' : 'rotate(45deg)', transition: 'transform .12s' }}>
      <path d="M5.5 1.8h5l-.6 4.4 1.9 2.2v1.1H8.6v4.7H7.4V9.5H4.2V8.4l1.9-2.2-.6-4.4z" />
    </svg>
  );
}

export function Toaster() {
  const [items, setItems] = useState<Item[]>([]);
  const itemsRef = useRef<Item[]>([]);
  itemsRef.current = items;
  const timers = useRef(new Map<number, number>());
  const pinned = useRef(new Set<number>());
  const kindOf = useRef(new Map<number, Kind>());
  const box = useRef<HTMLDivElement>(null);
  const stop = (id: number) => { window.clearTimeout(timers.current.get(id)); timers.current.delete(id); };
  const drop = (id: number) => { stop(id); pinned.current.delete(id); setItems((l) => l.filter((x) => x.id !== id)); };
  const arm = (id: number) => { stop(id); if (!pinned.current.has(id)) timers.current.set(id, window.setTimeout(() => drop(id), SHOW_MS[kindOf.current.get(id) ?? 'ok'])); };
  const togglePin = (id: number) => {
    const now = !pinned.current.has(id);
    if (now) { pinned.current.add(id); stop(id); } else { pinned.current.delete(id); arm(id); }
    setItems((l) => l.map((x) => (x.id === id ? { ...x, pinned: now } : x)));
  };
  useEffect(() => {
    const on = (i: Item) => {
      kindOf.current.set(i.id, i.kind);
      const same = itemsRef.current.find((x) => x.text === i.text && x.kind === i.kind); // the same message twice shows once, refreshed
      const isPinned = i.pinned || !!same?.pinned;
      if (same) { stop(same.id); pinned.current.delete(same.id); }
      if (isPinned) pinned.current.add(i.id); // before the timer is armed, or a pinned message would be taken away
      setItems((l) => {
        let all = [...l.filter((x) => !(x.text === i.text && x.kind === i.kind)), { ...i, pinned: isPinned }];
        while (all.length > MAX_VISIBLE) { // when full, loose messages go first; pinned ones stay
          const old = all.find((x) => !x.pinned && x.id !== i.id) ?? all[0];
          stop(old.id); pinned.current.delete(old.id); all = all.filter((x) => x !== old);
        }
        return all;
      });
      arm(i.id);
    };
    const off = (text: string, kind: Kind) => {
      const hit = itemsRef.current.find((x) => x.text === text && x.kind === kind && !pinned.current.has(x.id));
      if (hit) drop(hit.id);
    };
    listeners.add(on); retractors.add(off);
    const t = timers.current;
    return () => { listeners.delete(on); retractors.delete(off); t.forEach((x) => window.clearTimeout(x)); t.clear(); };
  }, []);
  // An open dialog sits in the browser's top layer, above everything with a z-index, so a message shown while one is open would be hidden behind it.
  // The message list is therefore a popover too (also top layer), taken out and put back whenever it has something to show, which puts it above whatever opened last.
  useEffect(() => {
    const el = box.current as (HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void }) | null;
    if (!el?.showPopover) return;
    try { if (el.matches(':popover-open')) el.hidePopover?.(); if (items.length) el.showPopover(); } catch { /* a browser without popovers keeps the plain z-index */ }
  }, [items]);
  return (
    <div ref={box} className="toasts" popover="manual" aria-live="polite" aria-relevant="additions">
      {items.map((i) => (
        <div key={i.id} className={'toast ' + i.kind} role={i.kind === 'err' ? 'alert' : 'status'}
          onMouseEnter={() => stop(i.id)} onMouseLeave={() => arm(i.id)} onFocus={() => stop(i.id)} onBlur={() => arm(i.id)}>
          <div className="toasthead">
            <svg className="toasticon" aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              {i.kind === 'ok' ? <path d="M3.5 8.5 6.5 11.5 12.5 4.5" /> : i.kind === 'warn' ? <path d="M8 2.5 14 13H2L8 2.5zM8 6.8v3M8 11.6v.1" /> : <><circle cx="8" cy="8" r="5.8" /><path d="M8 4.9v3.5M8 10.9v.1" /></>}
            </svg>
            <b className="toasttitle">{TITLE[i.kind]}</b>
            <span className="spacer" style={{ flex: 1 }} />
            <button className={'toastbtn' + (i.pinned ? ' on' : '')} aria-pressed={i.pinned} aria-label={i.pinned ? 'Unpin message' : 'Pin message so it stays'} title={i.pinned ? 'Unpin' : 'Pin: keep this message on screen'} onClick={() => togglePin(i.id)}><Pin pinned={i.pinned} /></button>
            <button className="toastbtn" aria-label="Dismiss message" title="Dismiss" onClick={() => drop(i.id)}>
              <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M4 4l8 8M12 4l-8 8" /></svg>
            </button>
          </div>
          <div className="toasttext">{fdText(i.text)}</div>
        </div>
      ))}
    </div>
  );
}

/**
 * Shows a problem or warning as a toast when it appears, and draws nothing. For screens that keep the latest answer in state
 * (`error`, `notes`): put it where the old banner was. Cleared state shows nothing; a new message shows again.
 */
export function Notify({ kind = 'err', message, issues }: { kind?: 'warn' | 'err'; message: string | null | undefined; issues?: Issue[] }) {
  const text = message ? [message, ...(issues ?? []).map((i) => i.message).filter((m) => m !== message)].join('\n') : '';
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []); // declared first, so on removal it runs first: a screen that goes away leaves its last message to run out
  // The message is taken back when the screen replaces or clears it (a new attempt, a fix) while still showing: a wrong recovery seed must not stay on screen over the success (LP-1).
  useEffect(() => { if (!text) return; toast(text, kind); return () => { if (mounted.current) retract(text, kind); }; }, [text, kind]);
  return null;
}
