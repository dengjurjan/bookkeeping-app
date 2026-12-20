import { useMemo, useState, type HTMLAttributes, type MouseEvent, type ReactNode } from 'react';
import { parseAmount } from '@shared';

/**
 * The app's one data table: the scrolling wrapper with its fixed header, right-aligned number columns, clickable and selectable rows, the empty message,
 * and sortable headers. A list screen declares its columns once and gets all of that the same way everywhere.
 *
 *   const table = useDataTable(rows, columns);                       // rows are already filtered by the search; this sorts them
 *   <DataTable table={table} rowKey={(r) => r.id} empty="Nothing yet." onRowClick={(ev, r) => …} isSelected={(r) => …} />
 *
 * A column with a `sort` type is sortable: clicking its header sorts ascending, again descending, again back to the order the rows came in.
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

/** The rows in the order the sort asks for (a new array); with no sort, or a column that cannot sort, the rows as they came. */
export function sortRows<R>(rows: R[], columns: Column<R>[], sort: SortState): R[] {
  const col = sort ? columns.find((c) => c.key === sort.key) : undefined;
  if (!sort || !col?.sort || !col.value) return rows;
  const get = col.value; const type = col.sort; const sign = sort.dir === 'asc' ? 1 : -1;
  return rows.map((row, i) => ({ row, i, v: get(row) })).sort((x, y) => {
    if (empty(x.v) || empty(y.v)) return empty(x.v) && empty(y.v) ? x.i - y.i : empty(x.v) ? 1 : -1; // empty last, whichever way
    return sign * compareBy(type, x.v!, y.v!) || x.i - y.i;
  }).map((x) => x.row);
}

export type DataTableState<R> = { rows: R[]; columns: Column<R>[]; sort: SortState; toggle: (key: string) => void };

export function useDataTable<R>(rows: R[], columns: Column<R>[], initial: SortState = null): DataTableState<R> {
  const [sort, setSort] = useState<SortState>(initial);
  const sorted = useMemo(() => sortRows(rows, columns, sort), [rows, sort]); // eslint-disable-line react-hooks/exhaustive-deps -- the columns only describe how to read a row
  const toggle = (key: string) => setSort((cur) => (cur?.key !== key ? { key, dir: 'asc' } : cur.dir === 'asc' ? { key, dir: 'desc' } : null));
  return { rows: sorted, columns, sort, toggle };
}

export function DataTable<R>({ table, rowKey, empty: emptyText, onRowClick, isSelected, rowProps, multiselectable, caption }: {
  table: DataTableState<R>;
  rowKey: (row: R) => string;
  /** Shown in place of the table when there are no rows. */
  empty?: ReactNode;
  onRowClick?: (ev: MouseEvent<HTMLTableRowElement>, row: R) => void;
  isSelected?: (row: R) => boolean;
  rowProps?: (row: R) => HTMLAttributes<HTMLTableRowElement>;
  multiselectable?: boolean;
  caption?: string;
}) {
  const { rows, columns, sort, toggle } = table;
  if (rows.length === 0 && emptyText !== undefined) return <>{typeof emptyText === 'string' ? <span className="muted">{emptyText}</span> : emptyText}</>;
  return (
    <div className="scrolltable"><table aria-multiselectable={multiselectable || undefined}>
      {caption && <caption className="sronly">{caption}</caption>}
      <thead><tr>
        {columns.map((c) => {
          const cls = c.align === 'right' ? 'num' : undefined;
          if (!c.sort || !c.value) return <th key={c.key} className={cls} style={c.style}>{c.header}</th>;
          const on = sort?.key === c.key ? sort.dir : null;
          return (
            <th key={c.key} className={cls} style={c.style} aria-sort={on === 'asc' ? 'ascending' : on === 'desc' ? 'descending' : 'none'}>
              <button type="button" className="sorthead" aria-label={`Sort by ${c.label ?? (typeof c.header === 'string' ? c.header : c.key)}`} onClick={() => toggle(c.key)}>
                {c.header}<span className="sortarrow" aria-hidden="true">{on === 'asc' ? '▲' : on === 'desc' ? '▼' : ''}</span>
              </button>
            </th>
          );
        })}
      </tr></thead>
      <tbody>
        {rows.map((r) => {
          const on = isSelected?.(r) ?? false;
          const extra = rowProps?.(r);
          return (
            <tr key={rowKey(r)} {...extra} className={[onRowClick ? 'click' : '', on ? 'selected' : '', extra?.className ?? ''].filter(Boolean).join(' ') || undefined}
              aria-selected={isSelected ? on : undefined} onClick={onRowClick ? (ev) => onRowClick(ev, r) : extra?.onClick}>
              {columns.map((c) => <td key={c.key} className={[c.align === 'right' ? 'num' : '', c.className ?? ''].filter(Boolean).join(' ') || undefined} style={c.style}>{c.cell(r)}</td>)}
            </tr>
          );
        })}
      </tbody>
    </table></div>
  );
}
