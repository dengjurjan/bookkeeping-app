import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export type ComboOption = { value: string; label: string; hint?: string; group?: string };

/**
 * Type to filter, arrow keys and Enter (or a click) to choose, Escape to put things back. The list is drawn on the page itself, not inside the
 * table, so a table that scrolls never clips it. Every word typed must appear in an option, in any order ("fuel 60" finds "6040 Fuel").
 */
export function Combobox({ value, options, onChange, disabled, ariaLabel, width = 260 }: {
  value: string; options: ComboOption[]; onChange: (v: string) => void; disabled?: boolean; ariaLabel: string; width?: number;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [box, setBox] = useState<{ left: number; top: number; width: number; up: boolean } | null>(null);
  const current = options.find((o) => o.value === value);

  const shown = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return words.length ? options.filter((o) => words.every((w) => `${o.label} ${o.hint ?? ''}`.toLowerCase().includes(w))) : options;
  }, [options, query]);

  const place = () => {
    const r = input.current?.getBoundingClientRect(); if (!r) return;
    const below = window.innerHeight - r.bottom, up = below < 220 && r.top > below;
    setBox({ left: r.left, top: up ? r.top : r.bottom, width: Math.max(r.width, 260), up });
  };
  useLayoutEffect(() => { if (open) place(); }, [open, query]);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => { if (e.target instanceof Node && list.current?.contains(e.target)) return; setOpen(false); setQuery(''); };
    window.addEventListener('scroll', close, true); window.addEventListener('resize', close);
    return () => { window.removeEventListener('scroll', close, true); window.removeEventListener('resize', close); };
  }, [open]);
  useEffect(() => { list.current?.children[active]?.scrollIntoView({ block: 'nearest' }); }, [active, open, shown]);

  const choose = (o: ComboOption) => { onChange(o.value); setOpen(false); setQuery(''); input.current?.blur(); };
  const openList = () => { if (disabled) return; setActive(Math.max(0, options.findIndex((o) => o.value === value))); setOpen(true); };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); if (!open) openList(); else setActive((a) => Math.min(a + 1, shown.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
    else if (e.key === 'Enter' && open) { e.preventDefault(); const o = shown[active]; if (o) choose(o); }
    else if (e.key === 'Escape' && open) { e.preventDefault(); e.stopPropagation(); setOpen(false); setQuery(''); }
    else if (e.key === 'Tab') { setOpen(false); setQuery(''); }
  };

  return (
    <>
      <input ref={input} className="combo" role="combobox" aria-label={ariaLabel} aria-expanded={open} aria-controls={id} aria-autocomplete="list"
        aria-activedescendant={open && shown[active] ? `${id}-${active}` : undefined} disabled={disabled} style={{ width }} autoComplete="off" spellCheck={false}
        value={open ? query : current?.label ?? ''} placeholder={open ? current?.label : ''}
        onFocus={(e) => { e.target.select(); openList(); }}
        onBlur={() => { setOpen(false); setQuery(''); }}
        onChange={(e) => { setQuery(e.target.value); setActive(0); if (!open) setOpen(true); }} onKeyDown={onKey} />
      {open && box && createPortal(
        <ul ref={list} id={id} role="listbox" className="combolist" onMouseDown={(e) => e.preventDefault()} // keep focus in the input so a click on the list does not close it first
          style={{ left: box.left, width: box.width, ...(box.up ? { bottom: window.innerHeight - box.top + 2 } : { top: box.top + 2 }) }}>
          {shown.length === 0 && <li className="comboempty">Nothing matches “{query}”</li>}
          {shown.map((o, i) => (
            <li key={o.value} id={`${id}-${i}`} role="option" aria-selected={o.value === value} className={'comboopt' + (i === active ? ' on' : '') + (o.value === value ? ' sel' : '')}
              onMouseEnter={() => setActive(i)} onClick={() => choose(o)}>
              <span>{o.label}</span>{o.hint && <span className="muted combohint">{o.hint}</span>}
            </li>))}
        </ul>, document.body)}
    </>
  );
}
