// Sorting for every table that is written out by hand (reports, grids, proof tables). Lists use DataTable; both sort by what the person reads.
import { Children, Fragment, cloneElement, isValidElement, useRef, useState, type ReactElement, type ReactNode, type TableHTMLAttributes } from 'react';
import { dateFormat } from './dates.tsx';
import { ColumnHandle, useColumnWidths } from './columnWidths.tsx';

type El = ReactElement<any>;

/** What a cell says, read from what it will draw. */
export function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(' ').trim();
  if (!isValidElement(node)) return '';
  const p = (node as El).props;
  if ((node as El).type === 'input' && p.type === 'checkbox') return p.checked ? '1' : '0';
  if (p.options && p.value !== undefined) return p.options.find((o: { value: string }) => o.value === p.value)?.label ?? '';
  if (p.value !== undefined && typeof p.value !== 'object') {
    // a chooser shows the name of the chosen option, not its id
    const chosen = Children.toArray(p.children).find((c) => isValidElement(c) && (c as El).props.value === p.value) as El | undefined;
    return chosen ? textOf(chosen.props.children) : String(p.value);
  }
  return p.children !== undefined ? textOf(p.children) : String(p.s ?? '');
}

const isoDate = (s: string): string | null => {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(s);
  if (m) return dateFormat() === 'DD/MM/YYYY' ? `${m[3]}-${m[2]}-${m[1]}` : `${m[3]}-${m[1]}-${m[2]}`;
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s : null;
};
const asNumber = (s: string): number | null => {
  const t = s.replace(/[$,%\s]/g, '').replace(/^\((.*)\)$/, '-$1');
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null;
};
const words = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** Dates by date, amounts by amount, anything else as words. Smallest first. */
export function compareText(a: string, b: string): number {
  const x = isoDate(a), y = isoDate(b);
  if (x && y) return x < y ? -1 : x > y ? 1 : 0;
  const n = asNumber(a), m = asNumber(b);
  return n !== null && m !== null ? n - m : words.compare(a, b);
}

/** A header's words; a tick-all box is not one. */
const hasWords = (node: ReactNode): boolean => typeof node === 'string' ? !!node.trim() : typeof node === 'number' ? true : Array.isArray(node) ? node.some(hasWords) : isValidElement(node) && hasWords((node as El).props.children);
const elements = (node: ReactNode): El[] => Children.toArray(node).filter(isValidElement) as El[];
const hasControl = (node: ReactNode): boolean => elements(node).some((e) => ['input', 'button', 'select'].includes(e.type as string) || hasControl(e.props.children));
/** A heading, total or note row: it stays where it is, and rows sort between such rows. */
const stays = (cells: El[]) => cells.some((c) => Number(c.props.colSpan) > 1 || elements(c.props.children).some((k) => k.type === 'b'));
const editable = (node: ReactNode): boolean => elements(node).some((e) => !!e.props.onChange || editable(e.props.children));
const cellsOf = (row: El): El[] => (row.type === Fragment ? cellsOf(elements(row.props.children).find((e) => e.type === 'tr') ?? <tr />) : elements(row.props.children));

/** The chevron that opens and closes a row or a section of a table. */
export const RowToggle = ({ open, onClick, children }: { open: boolean; onClick: () => void; children: React.ReactNode }) => (
  <button className="crumblink rowtoggle" aria-expanded={open} title={open ? 'Hide the entries' : 'Show the entries behind this figure'} onClick={onClick}><span aria-hidden="true" className="rowchev">{open ? '▾' : '▸'}</span>{children}</button>
);

export function SortTable({ children, widthKey, ...rest }: TableHTMLAttributes<HTMLTableElement> & { widthKey?: string }) {
  const columns = useColumnWidths(widthKey);
  const [sort, setSort] = useState<{ col: number; dir: 1 | -1 } | null>(null);
  const toggle = (col: number) => setSort((cur) => (cur?.col !== col ? { col, dir: 1 } : cur.dir === 1 ? { col, dir: -1 } : null));

  // Rows someone types in do not jump about as they type: their order is the one found when the header was clicked, new rows after it.
  const held = useRef<{ sort: unknown; keys: string[] }>({ sort: null, keys: [] });
  const ordered = (rows: El[]): El[] => {
    if (!sort) return rows;
    if (held.current.sort === sort) {
      const at = (r: El) => { const i = held.current.keys.indexOf(String(r.key)); return i < 0 ? held.current.keys.length : i; };
      return [...rows].sort((x, y) => at(x) - at(y));
    }
    const out: El[] = [];
    let run: El[] = [];
    const flush = () => {
      out.push(...run.map((row, i) => ({ row, i, v: textOf(cellsOf(row)[sort.col]?.props.children) })).sort((x, y) => {
        if (!x.v || !y.v) return !x.v && !y.v ? x.i - y.i : !x.v ? 1 : -1; // empty last, whichever way
        return sort.dir * compareText(x.v, y.v) || x.i - y.i;
      }).map((x) => x.row));
      run = [];
    };
    for (const row of rows) { if (stays(cellsOf(row))) { flush(); out.push(row); } else run.push(row); }
    flush();
    if (rows.some(editable)) held.current = { sort, keys: out.map((r) => String(r.key)) };
    return out;
  };

  const header = (row: El) => cloneElement(row, {}, elements(row.props.children).map((th, col) => {
    const content = th.props.children as ReactNode;
    if (!hasWords(content)) return th;
    const handle = widthKey ? <ColumnHandle name={textOf(content)} col={col} columns={columns} /> : null;
    const on = sort?.col === col ? sort.dir : null;
    const arrow = <span className="sortarrow" aria-hidden="true">{on === 1 ? '▲' : on === -1 ? '▼' : ''}</span>;
    const label = `Sort by ${textOf(content)}`;
    return cloneElement(th, { 'aria-sort': on === 1 ? 'ascending' : on === -1 ? 'descending' : 'none' }, hasControl(content)
      ? <>{content}<button type="button" className="sorthead" aria-label={label} onClick={() => toggle(col)}>{arrow || '↕'}</button>{handle}</>
      : <><button type="button" className="sorthead" aria-label={label} onClick={() => toggle(col)}>{content}{arrow}</button>{handle}</>);
  }));

  return (
    <table {...rest} {...(columns.widths ? { className: [rest.className, 'sized'].filter(Boolean).join(' '), style: { ...rest.style, tableLayout: 'fixed', width: columns.widths.reduce((a, b) => a + b, 0) } } : {})}>
      {columns.widths && <colgroup>{columns.widths.map((w, i) => <col key={i} style={{ width: w }} />)}</colgroup>}
      {elements(children).map((part) => part.type === 'thead' ? cloneElement(part, {}, elements(part.props.children).map((r, i) => (i === 0 ? header(r) : r)))
        : part.type === 'tbody' ? cloneElement(part, {}, ordered(elements(part.props.children))) : part)}
    </table>
  );
}
