import type { BankStatement } from './api.ts';
import { DateInput } from './dates.tsx';
import { FilterCheck as Check, FilterPanel, FilterSection as Section, flip } from './Filters.tsx';

/** What the statements list is narrowed to. An empty group means "no restriction"; the groups are combined with AND. */
export type BankFilter = { statuses: string[]; accounts: string[]; sources: string[]; from: string; to: string };
export const NO_BANK_FILTER: BankFilter = { statuses: [], accounts: [], sources: [], from: '', to: '' };

const STATUSES: [string, string][] = [['waiting', 'Waiting'], ['decided', 'All decided'], ['reversed', 'Entry reversed']];
/** A statement can be both waiting and have a reversed entry, so it can carry more than one status. */
const statusesOf = (s: BankStatement) => [s.counts.new > 0 ? 'waiting' : s.counts.reversed === 0 ? 'decided' : '', s.counts.reversed > 0 ? 'reversed' : ''];

export const bankFilterCount = (f: BankFilter) => (f.statuses.length ? 1 : 0) + (f.accounts.length ? 1 : 0) + (f.sources.length ? 1 : 0) + (f.from || f.to ? 1 : 0);

/** A statement is in a date range when any part of its period is. */
export function passesBankFilter(s: BankStatement, f: BankFilter): boolean {
  if (f.statuses.length && !statusesOf(s).some((x) => f.statuses.includes(x))) return false;
  if (f.accounts.length && !f.accounts.includes(s.accountId)) return false;
  if (f.sources.length && !f.sources.includes(s.source)) return false;
  if (f.from && s.periodTo < f.from) return false;
  if (f.to && s.periodFrom > f.to) return false;
  return true;
}

export function BankFilters({ statements, filter, onChange, onClose }: { statements: BankStatement[]; filter: BankFilter; onChange: (f: BankFilter) => void; onClose: () => void }) {
  // only accounts and file types that some statement really has are offered, so every choice finds something
  const accounts = [...new Map(statements.map((s) => [s.accountId, s.account])).entries()].sort((a, b) => a[1].localeCompare(b[1], undefined, { numeric: true }));
  const sources = [...new Set(statements.map((s) => s.source))].sort();
  return (
    <FilterPanel count={bankFilterCount(filter)} onClear={() => onChange(NO_BANK_FILTER)} onClose={onClose}>
      <Section title="Status" count={filter.statuses.length}>
        {STATUSES.map(([k, l]) => <Check key={k} label={l} on={filter.statuses.includes(k)} onChange={(v) => onChange({ ...filter, statuses: flip(filter.statuses, k, v) })} />)}
      </Section>
      <Section title="Date" count={filter.from || filter.to ? 1 : 0}>
        <label className="f" htmlFor="bf-from">From</label>
        <DateInput id="bf-from" value={filter.from} onChange={(e) => onChange({ ...filter, from: e.target.value })} />
        <label className="f" htmlFor="bf-to">To</label>
        <DateInput id="bf-to" value={filter.to} onChange={(e) => onChange({ ...filter, to: e.target.value })} />
        {filter.from && filter.to && filter.from > filter.to && <span className="muted" style={{ fontSize: 12 }}>“From” is after “To”, so no statement matches.</span>}
      </Section>
      <Section title="Account" count={filter.accounts.length}>
        {accounts.length === 0 ? <span className="muted">No statements yet.</span> : accounts.map(([id, name]) =>
          <Check key={id} label={name} on={filter.accounts.includes(id)} onChange={(v) => onChange({ ...filter, accounts: flip(filter.accounts, id, v) })} />)}
      </Section>
      <Section title="File type" count={filter.sources.length}>
        {sources.map((s) => <Check key={s} label={s.toUpperCase()} on={filter.sources.includes(s)} onChange={(v) => onChange({ ...filter, sources: flip(filter.sources, s, v) })} />)}
      </Section>
    </FilterPanel>
  );
}
