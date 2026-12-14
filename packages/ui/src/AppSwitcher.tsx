// The application switcher: a small icon at the left of the top row of the side column. It opens a small panel listing the applications; the choice is remembered.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export type AppName = 'books' | 'postmark' | 'tax';
export const APPS: { id: AppName; name: string }[] = [{ id: 'books', name: 'Books' }, { id: 'postmark', name: 'PostMark' }, { id: 'tax', name: 'Tax' }];
export const loadApp = (): AppName => { try { const a = localStorage.getItem('app'); return a === 'postmark' || a === 'tax' ? a : 'books'; } catch { return 'books'; } };
export const saveApp = (a: AppName) => { try { localStorage.setItem('app', a); } catch { /* the choice just is not remembered */ } };

export function AppSwitcher({ app, apps, onPick }: { app: AppName; apps: AppName[]; onPick: (a: AppName) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  // the panel is drawn in the page itself (a portal), so the side column can never clip it; it hangs under the icon
  useLayoutEffect(() => {
    if (!open) { setAt(null); return; }
    const place = () => { const r = box.current?.getBoundingClientRect(); if (r) setAt({ left: r.left, top: r.bottom + 6 }); };
    place(); window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { const t = e.target as Node; if (!box.current?.contains(t) && !panel.current?.contains(t)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', away); document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc); };
  }, [open]);
  return (
    <div className="appswitch" ref={box}>
      <button type="button" className="appbtn" aria-haspopup="menu" aria-expanded={open} title="Applications" aria-label="Applications" onClick={() => setOpen((o) => !o)}>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">{[5, 12, 19].flatMap((x) => [5, 12, 19].map((y) => <circle key={`${x}${y}`} cx={x} cy={y} r="1.8" />))}</svg>
      </button>
      <span className="appname">{APPS.find((a) => a.id === app)?.name}</span>
      {open && at && createPortal(
        <div ref={panel} className="apppanel" role="menu" aria-label="Applications" style={{ left: at.left, top: at.top }}>
          {APPS.filter((a) => apps.includes(a.id)).map((a) => (
            <button key={a.id} type="button" role="menuitemradio" aria-checked={a.id === app} className={a.id === app ? 'on' : ''} onClick={() => { setOpen(false); if (a.id !== app) onPick(a.id); }}>
              <span className="appcheck">{a.id === app ? '✓' : ''}</span>{a.name}
            </button>
          ))}
        </div>, document.body)}
    </div>
  );
}
