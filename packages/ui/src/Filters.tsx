import { createContext, useContext, useEffect, useState } from 'react';
import { Slideout } from './Slideout.tsx';

/** The pieces every list's "Filters" shares: the button beside the search, and a slide-out with an accordion (one section open at a time) and a Clear filters button. */

/** The button left of the search; `count` is how many filters narrow the list now. */
export function FilterButton({ count, open, onClick }: { count: number; open: boolean; onClick: () => void }) {
  return (
    <button type="button" className={'btn filterbtn' + (count > 0 ? ' on' : '')} aria-expanded={open} onClick={onClick}>Filters
      {count > 0 && <span className="filterbadge" aria-hidden="true">{count}</span>}</button>
  );
}

const Open = createContext<{ open: string | null; set: (t: string | null) => void }>({ open: null, set: () => undefined });

/** The slide-out. Put <FilterSection>s inside; the open section takes the height that is left and scrolls inside it. */
export function FilterPanel({ count, onClear, onClose, children }: { count: number; onClear: () => void; onClose: () => void; children: React.ReactNode }) {
  const [open, set] = useState<string | null>(null);
  // the list narrows to what is left beside the panel, so no column hides under it
  useEffect(() => {
    const m = document.querySelector('main');
    m?.classList.add('filtering');
    return () => m?.classList.remove('filtering');
  }, []);
  return (
    <Slideout title="Filters" width={390} fill onClose={onClose}>
      <Open.Provider value={{ open, set }}>{children}</Open.Provider>
      <div style={{ marginTop: 'auto', paddingTop: 16, flex: 'none', display: 'flex', justifyContent: 'flex-end' }}>
        <button type="button" className="btn danger" style={{ borderColor: 'currentColor' }} disabled={count === 0} onClick={onClear}>Clear filters</button>
      </div>
    </Slideout>
  );
}

/** One accordion item; `count` is how many of its choices are on (shown as a badge on its header). */
export function FilterSection({ title, count, children }: { title: string; count: number; children: React.ReactNode }) {
  const { open: current, set } = useContext(Open);
  const open = current === title;
  const id = 'filter-' + title.toLowerCase().replace(/\W+/g, '-');
  return (
    <div className="filtersec" style={open ? { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' } : undefined}>
      <h3 style={{ margin: 0, font: 'inherit' }}>
        <button type="button" className="filterhead" aria-expanded={open} aria-controls={id} onClick={() => set(open ? null : title)}
          style={{ display: 'flex', width: '100%', alignItems: 'center', gap: 8, padding: '10px 2px', background: 'none', border: 0, borderBottom: '1px solid var(--line)', color: 'inherit', font: 'inherit', fontWeight: 600, cursor: 'pointer', textAlign: 'left' }}>
          <span aria-hidden="true" style={{ display: 'inline-block', width: 12, transform: open ? 'rotate(90deg)' : undefined }}>▸</span>
          <span style={{ flex: 1 }}>{title}</span>
          {count > 0 && <span className="chip">{count}</span>}
        </button>
      </h3>
      {open && <div id={id} style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '8px 4px 12px 22px', display: 'flex', flexDirection: 'column', gap: 6 }}>{children}</div>}
    </div>
  );
}

export const FilterCheck = ({ label, on, onChange }: { label: string; on: boolean; onChange: (v: boolean) => void }) =>
  <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}><input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked)} /> {label}</label>;

export const flip = (list: string[], v: string, on: boolean) => on ? [...list, v] : list.filter((x) => x !== v);
