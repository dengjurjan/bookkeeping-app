import { Fragment, useMemo, useState, type HTMLAttributes, type MouseEvent, type ReactNode } from 'react';
import { parseAmount } from '@shared';
import { compareText, textOf } from './SortTable.tsx';

/**
 * The app's one data table: the scrolling wrapper with its fixed header, right-aligned number columns, clickable and selectable rows, the empty message,
 * and sortable headers. A list screen declares its columns once and gets all of that the same way everywhere.
 *
 *   const table = useDataTable(rows, columns);                       // rows are already filtered by the search; this sorts them
 *   <DataTable table={table} rowKey={(r) => r.id} empty="Nothing yet." onRowClick={(ev, r) => …} isSelected={(r) => …} />
 *
 * Every column with a header is sortable, by what its cells say; give `sort` and `value` when what is shown is not what to sort by.
 * A sortable column: clicking its header sorts ascending, again descending, again back to the order the rows came in.
 * Empty values always sort last, either way. Ties keep the incoming order. `table.rows` is the order on screen (for a range selection, say).
 * Tables that are not lists (a report with subtotals, an editor grid) stay plain <table>s; the guard test names them and says why.
 */
export type SortType = 'text' | 'number' | 'amount' | 'date';
export type Column<R> = {
  key: string;
  /** The header text; leave it empty for a column of buttons. */
  header?: ReactNode;
  cell: (row: R) => ReactNode;
  align?: 'right';
  /** Makes the column sortable, by this kind of value. `amount` is a canonical decimal string compared exactly; `date` is an ISO date. */
  sort?: SortType;
  /** The value to sort by, when it is not what the cell shows (the raw date behind a formatted one). */
  value?: (row: R) => string | number | null | undefined;
  /** Spoken name of the header when its text alone is not enough. */
  label?: string;
  className?: string;
  style?: React.CSSProperties;
  /** Text that does not fit on one line is cut with an ellipsis (hover shows all of it). On by default for header-labelled columns that are not numbers; `false` lets a column wrap. */
  clip?: boolean;
};
export type SortState = { key: string; dir: 'asc' | 'desc' } | null;

const words = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const empty = (v: unknown) => v === null || v === undefined || v === '';

/** Compares two values of one kind, smallest first. */
export function compareBy(type: SortType, a: string | number, b: string | number): number {
  if (type === 'amount') { const x = parseAmount(String(a)); const y = parseAmount(String(b)); return x < y ? -1 : x > y ? 1 : 0; }
  if (type === 'number') return Number(a) - Number(b);
  if (type === 'date') return a < b ? -1 : a > b ? 1 : 0; // ISO dates sort as text
  return words.compare(String(a), String(b));
}

const sortable = <R,>(c: Column<R>): boolean => !!c.sort && !!c.value ? true : !!textOf(c.header).trim();

/** The rows in the order the sort asks for (a new array); with no sort, or a column that cannot sort, the rows as they came. */
export function sortRows<R>(rows: R[], columns: Column<R>[], sort: SortState): R[] {
  const col = sort ? columns.find((c) => c.key === sort.key) : undefined;
  if (!sort || !col || !sortable(col)) return rows;
  const type = col.sort && col.value ? col.sort : null;
  const get = type ? col.value! : (row: R) => textOf(col.cell(row)); const sign = sort.dir === 'asc' ? 1 : -1;
  return rows.map((row, i) => ({ row, i, v: get(row) })).sort((x, y) => {
    if (empty(x.v) || empty(y.v)) return empty(x.v) && empty(y.v) ? x.i - y.i : empty(x.v) ? 1 : -1; // empty last, whichever way
    return sign * (type ? compareBy(type, x.v!, y.v!) : compareText(String(x.v), String(y.v))) || x.i - y.i;
  }).map((x) => x.row);
}

export type DataTableState<R> = { rows: R[]; columns: Column<R>[]; sort: SortState; toggle: (key: string) => void };

export function useDataTable<R>(rows: R[], columns: Column<R>[], initial: SortState = null): DataTableState<R> {
  const [sort, setSort] = useState<SortState>(initial);
  const sorted = useMemo(() => sortRows(rows, columns, sort), [rows, sort]); // eslint-disable-line react-hooks/exhaustive-deps -- the columns only describe how to read a row
  const toggle = (key: string) => setSort((cur) => (cur?.key !== key ? { key, dir: 'asc' } : cur.dir === 'asc' ? { key, dir: 'desc' } : null));
  return { rows: sorted, columns, sort, toggle };
}

export type DataTableProps<R> = {
  table: DataTableState<R>;
  rowKey: (row: R) => string;
  /** Shown in one row under the headers when there are no rows. */
  empty?: ReactNode;
  onRowClick?: (ev: MouseEvent<HTMLTableRowElement>, row: R) => void;
  isSelected?: (row: R) => boolean;
  rowProps?: (row: R) => HTMLAttributes<HTMLTableRowElement>;
  multiselectable?: boolean;
  caption?: string;
  /** For a small list inside a card or a panel: no frame and no scrolling of its own, just the table. A table with no header text at all has no header row. */
  inline?: boolean;
  /** A row of its own under a row, spanning the columns, for what that row has open (a panel to decide a line); nothing when it returns nothing. */
  detail?: (row: R) => ReactNode;
};

/** A cell whose text was cut off says all of it when pointed at (and nothing when it fits). */
function hintTruncated(e: MouseEvent<HTMLTableSectionElement>) {
  const td = (e.target as HTMLElement).closest?.('td.clip') as HTMLElement | null;
  if (!td) return;
  if (td.scrollWidth > td.clientWidth + 1) { const t = td.textContent?.trim(); if (t) td.title = t; } else if (td.title) td.removeAttribute('title');
}

export function DataTable<R>({ table, rowKey, empty: emptyText, onRowClick, isSelected, rowProps, multiselectable, caption, inline, detail }: DataTableProps<R>) {
  const { rows, columns, sort, toggle } = table;
  const none = rows.length === 0 && emptyText !== undefined; // the headers stay and one row says why there is nothing
  const headed = columns.some((c) => c.header !== undefined && c.header !== null && c.header !== '');
  const grid = (
    <table className={inline ? 'inlinetable' : undefined} aria-multiselectable={multiselectable || undefined}>
      {caption && <caption className="sronly">{caption}</caption>}
      {headed && <thead><tr>
        {columns.map((c) => {
          const cls = c.align === 'right' ? 'num' : undefined;
          if (!sortable(c)) return <th key={c.key} className={cls} style={c.style}>{c.header}</th>;
          const on = sort?.key === c.key ? sort.dir : null;
          return (
            <th key={c.key} className={cls} style={c.style} aria-sort={on === 'asc' ? 'ascending' : on === 'desc' ? 'descending' : 'none'}>
              <button type="button" className="sorthead" aria-label={`Sort by ${c.label ?? (textOf(c.header) || c.key)}`} onClick={() => toggle(c.key)}>
                {c.header}<span className="sortarrow" aria-hidden="true">{on === 'asc' ? '▲' : on === 'desc' ? '▼' : ''}</span>
              </button>
            </th>
          );
        })}
      </tr></thead>}
      <tbody onMouseOver={inline ? undefined : hintTruncated}>
        {none && <tr><td colSpan={columns.length}>{typeof emptyText === 'string' ? <span className="muted">{emptyText}</span> : emptyText}</td></tr>}
        {rows.map((r) => {
          const on = isSelected?.(r) ?? false;
          const extra = rowProps?.(r);
          const more = detail?.(r);
          return (
            <Fragment key={rowKey(r)}>
              <tr {...extra} className={[onRowClick ? 'click' : '', on ? 'selected' : '', extra?.className ?? ''].filter(Boolean).join(' ') || undefined}
                aria-selected={isSelected ? on : undefined} onClick={onRowClick ? (ev) => onRowClick(ev, r) : extra?.onClick}>
                {columns.map((c) => <td key={c.key} className={[c.align === 'right' ? 'num' : '', !inline && (c.clip ?? (c.align !== 'right' && !!c.header)) ? 'clip' : '', c.className ?? ''].filter(Boolean).join(' ') || undefined} style={c.style}>{c.cell(r)}</td>)}
              </tr>
              {more && <tr><td colSpan={columns.length}>{more}</td></tr>}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
  return inline ? grid : <div className="scrolltable">{grid}</div>;
}

/** A DataTable that keeps its own sort: for a list inside a screen that has other things to do and no reason to hold a table's state. */
export function DataList<R>({ rows, columns, initial, ...rest }: { rows: R[]; columns: Column<R>[]; initial?: SortState } & Omit<DataTableProps<R>, 'table'>) {
  const table = useDataTable(rows, columns, initial);
  return <DataTable table={table} {...rest} />;
}
