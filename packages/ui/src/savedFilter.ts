import { createContext, useContext, useState } from 'react';

/** Who is looking at which company: each keeps their own filter choices. */
export const FilterOwner = createContext('');

const same = (a: unknown, b: unknown) => (Array.isArray(a) ? Array.isArray(b) && b.every((x) => typeof x === 'string') : typeof a === typeof b);

/** A list's filter, remembered on this computer between sessions. Anything saved that no longer fits the filter's shape is left out. */
export function useSavedFilter<T extends object>(page: string, empty: T): [T, (f: T) => void] {
  const key = `filters:${useContext(FilterOwner)}:${page}`;
  const [filter, setFilter] = useState<T>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(key) ?? '{}') as Record<string, unknown>;
      return Object.fromEntries(Object.entries(empty).map(([k, v]) => [k, same(v, saved?.[k]) ? saved[k] : v])) as T;
    } catch { return empty; }
  });
  return [filter, (f) => { setFilter(f); try { localStorage.setItem(key, JSON.stringify(f)); } catch { /* the choice just is not remembered */ } }];
}
