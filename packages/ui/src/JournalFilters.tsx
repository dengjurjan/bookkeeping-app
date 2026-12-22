import type { Entry } from './api.ts';
import { DateInput } from './dates.tsx';
import { FilterCheck as Check, FilterPanel, FilterSection as Section, flip } from './Filters.tsx';

/** What the Journal list is narrowed to. An empty group means "no restriction"; the groups are combined with AND. */
export type JournalFilter = { statuses: string[]; kinds: string[]; sources: string[]; from: string; to: string; fromAccounts: string[]; toAccounts: string[] };
export const NO_JOURNAL_FILTER: JournalFilter = { statuses: [], kinds: [], sources: [], from: '', to: '', fromAccounts: [], toAccounts: [] };

const STATUSES: [string, string][] = [['draft', 'Draft'], ['posted', 'Posted']];
const KINDS: [string, string][] = [['regular', 'Regular entries'], ['reversal', 'Reversals'], ['reversed', 'Reversed entries']];

/** An entry's From accounts are the ones credited (where the money or value comes out of); its To accounts are the ones debited (where it goes). */
export const sideAccounts = (e: Entry, side: 'from' | 'to') => {
  const seen = new Map<string, { id: string; code: string; name: string }>();
  for (const l of e.lines) if (Number(side === 'from' ? l.credit : l.debit) > 0 && !seen.has(l.accountId)) seen.set(l.accountId, { id: l.accountId, code: l.accountCode, name: l.accountName });
  return [...seen.values()];
};
/** The accounts of one side as the list shows them: the first, and how many more. */
export const sideText = (e: Entry, side: 'from' | 'to') => { const a = sideAccounts(e, side); return a.length === 0 ? '' : a[0]!.name + (a.length > 1 ? ` +${a.length - 1} more` : ''); };

export const sourceLabel = (s: string) => { const t = s.replace(/_/g, ' '); return t.charAt(0).toUpperCase() + t.slice(1); };
const kindOf = (e: Entry) => (e.reversalOf ? 'reversal' : e.reversedBy !== null ? 'reversed' : 'regular');

export const journalFilterCount = (f: JournalFilter) =>
  (f.statuses.length ? 1 : 0) + (f.kinds.length ? 1 : 0) + (f.sources.length ? 1 : 0) + (f.from || f.to ? 1 : 0) + (f.fromAccounts.length ? 1 : 0) + (f.toAccounts.length ? 1 : 0);

export function passesJournalFilter(e: Entry, f: JournalFilter): boolean {
  if (f.statuses.length && !f.statuses.includes(e.status)) return false;
  if (f.kinds.length && !f.kinds.includes(kindOf(e))) return false;
  if (f.sources.length && !f.sources.includes(e.source)) return false;
  if (f.from && e.date < f.from) return false;
  if (f.to && e.date > f.to) return false;
  if (f.fromAccounts.length && !sideAccounts(e, 'from').some((a) => f.fromAccounts.includes(a.id))) return false;
  if (f.toAccounts.length && !sideAccounts(e, 'to').some((a) => f.toAccounts.includes(a.id))) return false;
  return true;
}

export function JournalFilters({ entries, filter, onChange, onClose }: { entries: Entry[]; filter: JournalFilter; onChange: (f: JournalFilter) => void; onClose: () => void }) {
  const sources = [...new Set(entries.map((e) => e.source))].sort();
  // only accounts that some entry really has on that side are offered, so every choice finds something
  const accountsOf = (side: 'from' | 'to') => {
    const m = new Map<string, { id: string; code: string; name: string }>();
    for (const e of entries) for (const a of sideAccounts(e, side)) m.set(a.id, a);
    return [...m.values()].sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true }));
  };
  const accountList = (side: 'from' | 'to', key: 'fromAccounts' | 'toAccounts') => {
    const list = accountsOf(side);
    return list.length === 0 ? <span className="muted">No entries yet.</span> : list.map((a) =>
      <Check key={a.id} label={`${a.code} · ${a.name}`} on={filter[key].includes(a.id)} onChange={(v) => onChange({ ...filter, [key]: flip(filter[key], a.id, v) })} />);
  };
  return (
    <FilterPanel count={journalFilterCount(filter)} onClear={() => onChange(NO_JOURNAL_FILTER)} onClose={onClose}>
      <Section title="Status" count={filter.statuses.length}>
        {STATUSES.map(([k, l]) => <Check key={k} label={l} on={filter.statuses.includes(k)} onChange={(v) => onChange({ ...filter, statuses: flip(filter.statuses, k, v) })} />)}
      </Section>
      <Section title="Date" count={filter.from || filter.to ? 1 : 0}>
        <label className="f" htmlFor="jf-from">From</label>
        <DateInput id="jf-from" value={filter.from} onChange={(e) => onChange({ ...filter, from: e.target.value })} />
        <label className="f" htmlFor="jf-to">To</label>
        <DateInput id="jf-to" value={filter.to} onChange={(e) => onChange({ ...filter, to: e.target.value })} />
        {filter.from && filter.to && filter.from > filter.to && <span className="muted" style={{ fontSize: 12 }}>“From” is after “To”, so no entry matches.</span>}
      </Section>
      <Section title="From account" count={filter.fromAccounts.length}>
        <p className="muted" style={{ margin: 0, fontSize: 12 }}>Accounts credited by the entry.</p>
        {accountList('from', 'fromAccounts')}
      </Section>
      <Section title="To account" count={filter.toAccounts.length}>
        <p className="muted" style={{ margin: 0, fontSize: 12 }}>Accounts debited by the entry.</p>
        {accountList('to', 'toAccounts')}
      </Section>
      <Section title="Kind" count={filter.kinds.length}>
        {KINDS.map(([k, l]) => <Check key={k} label={l} on={filter.kinds.includes(k)} onChange={(v) => onChange({ ...filter, kinds: flip(filter.kinds, k, v) })} />)}
      </Section>
      <Section title="Source" count={filter.sources.length}>
        {sources.map((s) => <Check key={s} label={sourceLabel(s)} on={filter.sources.includes(s)} onChange={(v) => onChange({ ...filter, sources: flip(filter.sources, s, v) })} />)}
      </Section>
    </FilterPanel>
  );
}
