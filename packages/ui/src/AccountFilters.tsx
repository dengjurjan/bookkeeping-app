import { TAX_CATEGORIES, TAX_GROUPS } from '@shared';
import type { Account } from './api.ts';
import { FilterCheck as Check, FilterPanel, FilterSection as Section, flip } from './Filters.tsx';

/** What the Accounts list is narrowed to. An empty group means "no restriction"; the groups are combined with AND. */
export type AccountFilter = { types: string[]; cashFlows: string[]; taxCategories: string[]; statuses: string[]; archived: 'hide' | 'include' | 'only' };
export const NO_FILTER: AccountFilter = { types: [], cashFlows: [], taxCategories: [], statuses: [], archived: 'hide' };

const TYPES = ['asset', 'liability', 'equity', 'revenue', 'expense'];
const CASH_FLOWS: [string, string][] = [['cash', 'Cash'], ['operating', 'Operating'], ['investing', 'Investing'], ['financing', 'Financing'], ['none', 'None']];
const STATUSES: [string, string][] = [['in-use', 'In use'], ['unused', 'Unused']];
const NOT_SET = '__not_set__';
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** How many filters are narrowing the list (the archived choice counts when it is not the default). */
export const filterCount = (f: AccountFilter) => (f.types.length ? 1 : 0) + (f.cashFlows.length ? 1 : 0) + (f.taxCategories.length ? 1 : 0) + (f.statuses.length ? 1 : 0) + (f.archived !== 'hide' ? 1 : 0);

export function passesFilter(a: Account, f: AccountFilter): boolean {
  if (f.archived === 'hide' && a.archived) return false;
  if (f.archived === 'only' && !a.archived) return false;
  if (f.types.length && !f.types.includes(a.type)) return false;
  if (f.cashFlows.length && !f.cashFlows.includes(a.cashFlow ?? 'none')) return false;
  if (f.taxCategories.length) {
    const pl = a.type === 'revenue' || a.type === 'expense';
    if (!pl || !f.taxCategories.includes(a.taxCategory ?? NOT_SET)) return false;
  }
  if (f.statuses.length && !f.statuses.includes(a.hasHistory ? 'in-use' : 'unused')) return false;
  return true;
}

export function AccountFilters({ filter, onChange, onClose }: { filter: AccountFilter; onChange: (f: AccountFilter) => void; onClose: () => void }) {
  const n = filterCount(filter);
  return (
    <FilterPanel count={n} onClear={() => onChange(NO_FILTER)} onClose={onClose}>
      <Section title="Type" count={filter.types.length}>
        {TYPES.map((t) => <Check key={t} label={cap(t)} on={filter.types.includes(t)} onChange={(v) => onChange({ ...filter, types: flip(filter.types, t, v) })} />)}
      </Section>
      <Section title="Cash Flow" count={filter.cashFlows.length}>
        {CASH_FLOWS.map(([k, l]) => <Check key={k} label={l} on={filter.cashFlows.includes(k)} onChange={(v) => onChange({ ...filter, cashFlows: flip(filter.cashFlows, k, v) })} />)}
      </Section>
      <Section title="Tax Category" count={filter.taxCategories.length}>
        <p className="muted" style={{ margin: 0, fontSize: 12 }}>Revenue and expense accounts only.</p>
        <Check label="Not set" on={filter.taxCategories.includes(NOT_SET)} onChange={(v) => onChange({ ...filter, taxCategories: flip(filter.taxCategories, NOT_SET, v) })} />
        {TAX_GROUPS.map((g) => {
          const cats = TAX_CATEGORIES.filter((c) => c.group === g.group);
          return cats.length === 0 ? null : (
            <div key={g.group} role="group" aria-label={g.label} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <b style={{ fontSize: 12, marginTop: 6 }}>{g.label}</b>
              {cats.map((c) => <Check key={c.key} label={c.label} on={filter.taxCategories.includes(c.key)} onChange={(v) => onChange({ ...filter, taxCategories: flip(filter.taxCategories, c.key, v) })} />)}
            </div>
          );
        })}
      </Section>
      <Section title="Status" count={filter.statuses.length}>
        {STATUSES.map(([k, l]) => <Check key={k} label={l} on={filter.statuses.includes(k)} onChange={(v) => onChange({ ...filter, statuses: flip(filter.statuses, k, v) })} />)}
      </Section>
      <Section title="Archived" count={filter.archived !== 'hide' ? 1 : 0}>
        {([['hide', 'Hide archived'], ['include', 'Include archived'], ['only', 'Only archived']] as const).map(([k, l]) =>
          <label key={k} style={{ display: 'flex', gap: 8, alignItems: 'center' }}><input type="radio" name="archived-filter" checked={filter.archived === k} onChange={() => onChange({ ...filter, archived: k })} /> {l}</label>)}
      </Section>
    </FilterPanel>
  );
}
