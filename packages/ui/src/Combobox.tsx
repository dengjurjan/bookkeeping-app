import { Children, Fragment, isValidElement, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export type ComboOption = { value: string; label: string; hint?: string; /** A second line under the label (the account's id under its name). */ sub?: string; group?: string; /** Shown in the list but not choosable (greyed, skipped by the arrow keys); `hint` can say why. */ disabled?: boolean; /** What the closed box says when this is chosen, if the label alone would be ambiguous outside its group ("Month" under Previous). */ display?: string };

type OptionProps = { value?: string | number; children?: ReactNode; label?: string; disabled?: boolean; title?: string };
const textOf = (n: ReactNode): string => (typeof n === 'string' || typeof n === 'number' ? String(n) : Array.isArray(n) ? n.map(textOf).join('') : isValidElement(n) ? textOf((n.props as { children?: ReactNode }).children) : '');
/** The <option> elements among the children (looking through fragments, arrays and <optgroup>s), as options. */
function optionsOf(children: ReactNode, group?: string): ComboOption[] {
  const out: ComboOption[] = [];
  Children.forEach(children, (c) => {
    if (!isValidElement(c)) return;
    const el = c as ReactElement<OptionProps>;
    if (el.type === Fragment) out.push(...optionsOf(el.props.children, group));
    else if (el.type === 'optgroup') out.push(...optionsOf(el.props.children, el.props.label));
    else if (el.type === 'option') { const label = textOf(el.props.children); out.push({ value: el.props.value !== undefined ? String(el.props.value) : label, label, group, disabled: el.props.disabled, hint: el.props.title }); }
  });
  return out;
}
/** A first option that only says "pick one" (Choose…, Select…) is the empty state, not a choice: it becomes the box's hint. "None" stays a choice. */
const PICK_ONE = /^(choose|select|pick)\b|…$|\.\.\.$/i;

/**
 * The app's one drop-down: an autocomplete. Type to filter, arrow keys and Enter (or a click) to choose, Escape to put things back. Every word
 * typed must appear in an option, in any order ("fuel 60" finds "6040 Fuel"). The list is drawn on the page itself, not inside the table, so a
 * table that scrolls never clips it.
 *
 * Give it options as data:   <Combobox value={id} onChange={setId} options={rows.map((r) => ({ value: r.id, label: r.name }))} />
 * or as <option> children, exactly as a native <select> takes them:
 *                            <Combobox value={role} onChange={setRole}><option>owner</option><option>viewer</option></Combobox>
 * Options with the same `group` (or inside the same <optgroup>) sit together under a heading; the heading is not a choice.
 * onChange gets the chosen value. A "bad" class, `invalid`, or aria-invalid shows it as wrong (<Field> sets `invalid` for you).
 */
export type ComboboxProps = {
  value: string | number | null | undefined;
  onChange: (value: string) => void;
  options?: ComboOption[];
  children?: ReactNode;
  disabled?: boolean;
  className?: string;
  style?: CSSProperties;
  /** A number is pixels; omit it and the box is as wide as its longest option (110 to 360px). */
  width?: number | string;
  id?: string;
  title?: string;
  autoFocus?: boolean;
  invalid?: boolean;
  describedBy?: string;
  placeholder?: string;
  /** Always open the list above the box. */
  above?: boolean;
  ariaLabel?: string;
  'aria-label'?: string;
  'aria-invalid'?: boolean | 'true' | 'false';
  'aria-describedby'?: string;
};

export function Combobox(props: ComboboxProps) {
  const { value: valueIn, onChange, disabled, className, style, id: elementId, title, autoFocus } = props;
  const value = valueIn === null || valueIn === undefined ? '' : String(valueIn);
  const all = useMemo(() => props.options ?? optionsOf(props.children), [props.options, props.children]);
  const emptyChoice = all.find((o) => o.value === '' && PICK_ONE.test(o.label));
  const options = emptyChoice ? all.filter((o) => o !== emptyChoice) : all;
  const placeholder = props.placeholder ?? emptyChoice?.label;
  const widest = Math.max(0, ...all.map((o) => (o.display ?? o.label).length));
  const width = props.width ?? style?.width ?? Math.min(360, Math.max(110, Math.round(widest * 8.2 + 48)));
  const invalid = props.invalid || /\bbad\b/.test(className ?? '') || props['aria-invalid'] === true || props['aria-invalid'] === 'true';
  const describedBy = props.describedBy ?? props['aria-describedby'];
  const ariaLabel = props.ariaLabel ?? props['aria-label'];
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
    return words.length ? options.filter((o) => words.every((w) => `${o.group ?? ''} ${o.label} ${o.sub ?? ''} ${o.hint ?? ''}`.toLowerCase().includes(w))) : options;
  }, [options, query]);

  const place = () => {
    const r = input.current?.getBoundingClientRect(); if (!r) return;
    const below = window.innerHeight - r.bottom, up = !!props.above || (below < 220 && r.top > below);
    const width = Math.min(Math.max(r.width, 260), window.innerWidth - 16);
    // a picker near the right edge opens with its right edge under the picker's, so the list is never cut off by the window
    const left = r.left + width <= window.innerWidth - 8 ? r.left : Math.max(8, Math.min(r.right - width, window.innerWidth - 8 - width));
    setBox({ left, top: up ? r.top : r.bottom, width, up });
  };
  useLayoutEffect(() => { if (open) place(); }, [open, query]);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => { if (e.target instanceof Node && list.current?.contains(e.target)) return; setOpen(false); setQuery(''); };
    window.addEventListener('scroll', close, true); window.addEventListener('resize', close);
    return () => { window.removeEventListener('scroll', close, true); window.removeEventListener('resize', close); };
  }, [open]);
  useEffect(() => { document.getElementById(`${id}-${active}`)?.scrollIntoView({ block: 'nearest' }); }, [active, open, shown]);

  const choose = (o: ComboOption) => { if (o.disabled) return; onChange(o.value); setOpen(false); setQuery(''); input.current?.blur(); };
  const openList = () => { if (disabled) return; setActive(Math.max(0, options.findIndex((o) => o.value === value))); setOpen(true); };

  const onKey = (e: React.KeyboardEvent) => {
    const step = (from: number, d: 1 | -1) => { for (let i = from + d; i >= 0 && i < shown.length; i += d) if (!shown[i]!.disabled) return i; return from; };
    if (e.key === 'ArrowDown') { e.preventDefault(); if (!open) openList(); else setActive((a) => step(a, 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => step(a, -1)); }
    else if (e.key === 'Enter' && open) { e.preventDefault(); const o = shown[active]; if (o) choose(o); }
    else if (e.key === 'Escape' && open) { e.preventDefault(); e.stopPropagation(); setOpen(false); setQuery(''); }
    else if (e.key === 'Tab') { setOpen(false); setQuery(''); }
  };

  return (
    <>
      <input ref={input} className={invalid ? 'combo bad' : 'combo'} aria-invalid={invalid || undefined} aria-describedby={invalid ? describedBy : undefined} role="combobox" id={elementId} title={title} autoFocus={autoFocus} aria-label={ariaLabel} aria-expanded={open} aria-haspopup="listbox" aria-controls={open ? id : undefined} aria-autocomplete="list"
        aria-activedescendant={open && shown[active] ? `${id}-${active}` : undefined} disabled={disabled} style={{ ...style, width }} autoComplete="off" spellCheck={false}
        value={open ? query : current?.display ?? current?.label ?? ''} placeholder={open ? current?.display ?? current?.label : placeholder}
        onFocus={(e) => { e.target.select(); openList(); }}
        onBlur={() => { setOpen(false); setQuery(''); }}
        onChange={(e) => { setQuery(e.target.value); setActive(0); if (!open) setOpen(true); }} onKeyDown={onKey} />
      {open && box && createPortal(
        <ul ref={list} id={id} role="listbox" className="combolist" onMouseDown={(e) => e.preventDefault()} // keep focus in the input so a click on the list does not close it first
          style={{ left: box.left, width: box.width, ...(box.up ? { bottom: window.innerHeight - box.top + 2 } : { top: box.top + 2 }) }}>
          {shown.length === 0 && <li role="presentation" className="comboempty">Nothing matches “{query}”</li>}
          {shown.map((o, i) => (
            <Fragment key={o.value}>
            {o.group && o.group !== shown[i - 1]?.group && <li role="presentation" className="combogroup">{o.group}</li>}
            <li id={`${id}-${i}`} role="option" aria-label={o.sub ? `${o.sub} · ${o.label}` : undefined} aria-selected={o.value === value} aria-disabled={o.disabled || undefined} className={'comboopt' + (i === active ? ' on' : '') + (o.value === value ? ' sel' : '') + (o.disabled ? ' off' : '')}
              onMouseEnter={() => { if (!o.disabled) setActive(i); }} onClick={() => choose(o)}>
              {o.sub ? <span className="combo2"><span>{o.label}</span><span className="muted combosub">{o.sub}</span></span> : <span>{o.label}</span>}{o.hint && <span className="muted combohint">{o.hint}</span>}
            </li></Fragment>))}
        </ul>, input.current?.closest('dialog') ?? document.body)} {/* inside an open dialog, or the list would be drawn behind it */}
    </>
  );
}
