import { createContext, useContext, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export type SlideoutTab = { id: string; label: string; disabled?: boolean; hint?: string };

/** Where the action section of the open slideout is, so whatever is inside it can put its buttons there with <SlideoutActions>. */
const ActionSlot = createContext<HTMLElement | null>(null);

/** Where, right below the title of the open slideout, the "who else is here" cloud goes (see Live.tsx). */
export const PresenceSlot = createContext<HTMLElement | null>(null);

/** Puts its children (buttons) in the slideout's action section: the right end of the tab row. Renders nothing outside a tabbed slideout. */
export function SlideoutActions({ children }: { children: React.ReactNode }) {
  const slot = useContext(ActionSlot);
  return slot ? createPortal(children, slot) : null;
}

/**
 * A panel that slides in over the right of the page without moving it; the page stays usable: another row can be opened without closing it.
 * It closes through its own close button or the Escape key (not while a dialog is open over it, and not when Escape was already used, e.g. to close a drop-down list).
 *  - `fill` (without tabs) makes the body a column that takes the full height, so one part of it can grow to the bottom of the window and scroll inside.
 *  - `width` overrides the usual 780px (a short panel such as a list of filters).
 *  - `tone` colours the header by state (draft amber, posted green, reversal striped, danger red for something voided).
 *  - With `tabs`, a tab row sits right below the header and the active tab's content (the children) fills a card that takes all the
 *    remaining width and height. The right end of the tab row is the action section: any action button goes there, via <SlideoutActions>.
 */
export function Slideout({ title, tone, tabs, tab, onTab, onClose, width, fill, children }: {
  width?: number | string; fill?: boolean; title: string; tone?: 'draft' | 'posted' | 'reversal' | 'danger'; tabs?: SlideoutTab[]; tab?: string; onTab?: (id: string) => void; onClose: () => void; children: React.ReactNode;
}) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [presence, setPresence] = useState<HTMLElement | null>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const self = useRef<HTMLElement>(null);
  const uid = useId();
  // Opening a panel moves the keyboard into it (unless a field inside already took it), and closing it gives the keyboard back to what opened it,
  // so a keyboard or screen-reader user is told something opened and is not left behind on the page.
  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const el = self.current;
    if (el && !el.contains(document.activeElement)) el.focus({ preventScroll: true });
    return () => { if (before?.isConnected && !document.querySelector('aside.slideout')) before.focus({ preventScroll: true }); };
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
      if (document.querySelector('dialog[open]')) return; // a modal over the slideout takes Escape first
      const all = document.querySelectorAll('aside.slideout'); // with panels on top of each other (a "New" overlay over a page's panel), only the top one answers
      if (all.length > 1 && all[all.length - 1] !== self.current) return;
      close.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return (
    <aside ref={self} tabIndex={-1} className={'slideout' + (tabs ? ' tabbed' : '') + (fill ? ' fill' : '')} style={width ? { width: `min(${typeof width === 'number' ? width + 'px' : width}, 100vw)` } : undefined} role="complementary" aria-label={title}>
      <div className={'slideout-head' + (tone ? ' ' + tone : '')}>
        <div className="slideout-titles">
          <h2 title={title}>{title}</h2>
          <div className="slideout-presence" ref={setPresence} />
        </div>
        <button className="slideout-x" aria-label="Close" title="Close" onClick={onClose}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M3 3l10 10M13 3L3 13" /></svg>
        </button>
      </div>
      <PresenceSlot.Provider value={presence}>
      {tabs ? (
        <div className="slideout-body">
          <div className="slideout-tabrow">
            <div className="tabs" role="tablist" aria-label={`${title} sections`}>
              {tabs.map((t) => (
                <button key={t.id} id={`${uid}-tab-${t.id}`} role="tab" aria-selected={tab === t.id} aria-controls={tab === t.id ? `${uid}-panel` : undefined} className={tab === t.id ? 'on' : ''} disabled={t.disabled} title={t.disabled ? t.hint : undefined} onClick={() => onTab?.(t.id)}>{t.label}</button>
              ))}
            </div>
            <div className="slideout-actions" ref={setSlot} />
          </div>
          <ActionSlot.Provider value={slot}><div className="slideout-card" role="tabpanel" id={`${uid}-panel`} aria-labelledby={`${uid}-tab-${tab}`}>{children}</div></ActionSlot.Provider>
        </div>
      ) : <div className="slideout-body">{children}</div>}
      </PresenceSlot.Provider>
    </aside>
  );
}
