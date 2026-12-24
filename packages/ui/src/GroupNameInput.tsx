import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { isHeaderCode } from './accountGroups.ts';
import { formatCode } from './AccountCodeInput.tsx';

/** The group names to offer: the headers of the groups (6000-1000 "Shopping") and the first part of every "Group - Entity" name, each once. */
export function groupNames(accounts: { code: string; name: string }[]): string[] {
  const seen = new Map<string, string>();
  for (const a of accounts) {
    const m = /^(.+?)\s+[-\u2013\u2014]\s+/.exec(a.name.trim() + ' ');
    const g = isHeaderCode(a.code) && !m ? a.name.trim() : m ? m[1]!.trim() : '';
    if (g && !seen.has(g.toLowerCase())) seen.set(g.toLowerCase(), g);
  }
  return [...seen.values()].sort((x, y) => x.localeCompare(y));
}

/** The header account's code of each group (lower-cased group name -> code), for the groups that have one. */
export function groupCodes(accounts: { code: string; name: string }[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const a of accounts) if (isHeaderCode(a.code) && !/\s+[-\u2013\u2014]\s+/.test(a.name)) m.set(a.name.trim().toLowerCase(), a.code);
  return m;
}

/** Group names that match what has been typed so far (before the " - "); none once the entity part has begun or the name is already a whole group followed by its dash. */
export function matchingGroups(typed: string, groups: string[]): string[] {
  const t = typed.trim().toLowerCase();
  if (!t || /[-\u2013\u2014]/.test(typed)) return [];
  return groups.filter((g) => g.toLowerCase().includes(t)).sort((x, y) => Number(y.toLowerCase().startsWith(t)) - Number(x.toLowerCase().startsWith(t)) || x.localeCompare(y)).slice(0, 6);
}

/** The Name box of a new account: as you start typing it lists the matching group names; choosing one writes "Group - " and leaves you to type the entity. */
export function GroupNameInput({ value, onChange, accounts, invalid, describedBy, ...rest }: { value: string; onChange: (v: string) => void; accounts: { code: string; name: string }[]; invalid?: boolean; describedBy?: string } & Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange'>) {
  const input = useRef<HTMLInputElement>(null);
  const [focused, setFocused] = useState(false);
  const codes = groupCodes(accounts);
  const found = focused ? matchingGroups(value, groupNames(accounts)) : [];
  const [box, setBox] = useState<{ left: number; bottom: number; width: number } | null>(null);
  // drawn above the box, over the dialog and not inside its layout, so nothing in the form moves
  useLayoutEffect(() => { const r = input.current?.getBoundingClientRect(); if (r && found.length > 0) setBox({ left: r.left, bottom: window.innerHeight - r.top + 2, width: r.width }); }, [found.length, value]);
  return (
    <div>
      <input {...rest} ref={input} value={value} onChange={(e) => onChange(e.target.value)} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} style={{ width: '100%', ...rest.style }}
        aria-invalid={invalid || undefined} aria-describedby={describedBy} />
      {found.length > 0 && box && createPortal(
        <ul role="listbox" aria-label="Matching groups" className="groupmatches" style={{ left: box.left, bottom: box.bottom, width: box.width }}>
          {found.map((g) => <li key={g} role="option" aria-selected={false} tabIndex={-1} onMouseDown={(e) => e.preventDefault()} onClick={() => { onChange(`${g} - `); input.current?.focus(); }}><span className="groupmatches-name">{g}</span>{codes.has(g.toLowerCase()) && <span className="muted groupmatches-code">{formatCode(codes.get(g.toLowerCase())!)}</span>}</li>)}
        </ul>, input.current?.closest('dialog') ?? document.body)}
    </div>
  );
}
