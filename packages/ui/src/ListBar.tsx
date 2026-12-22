import { useState } from 'react';

/** Every word typed must appear somewhere in the row (any order, any case), so “rent oct” finds “Office rent, October”. Pass the text a row shows, and the raw values people might type. */
export function matches(query: string, ...fields: (string | number | null | undefined)[]): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = fields.filter((f) => f !== null && f !== undefined).join(' \u0000 ').toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** The row above a list: the search on the left, the page's short help line in the middle, and any controls on the right. */
export function ListBar({ query, onQuery, tip, what, lead, children }: { query: string; onQuery: (q: string) => void; tip?: React.ReactNode; what: string; lead?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="listbar">
      <div className="listleft">
      {lead}
      <input type="search" className="listsearch" placeholder="Search" aria-label={`Search ${what}`} value={query} maxLength={100}
        onChange={(e) => onQuery(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape' && query) { e.preventDefault(); onQuery(''); } }} />
      </div>
      <p className="sub listtip" title={typeof tip === 'string' ? tip : undefined}>{tip}</p>
      <div className="listright">{children}</div>
    </div>
  );
}

/** The search text and its setter; a page keeps this beside its other state. */
export const useSearch = () => useState('');

/** Shown in place of a list when the search finds nothing. */
export const NoMatches = ({ query }: { query: string }) => <span className="muted">Nothing matches “{query.trim()}”.</span>;
