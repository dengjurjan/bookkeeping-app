import { createContext, useContext, useEffect } from 'react';

/** A page inside a page (the lines of one statement, say) adds its own steps to the breadcrumb trail. `back` returns to the page it came from. */
export type ExtraCrumbs = { items: string[]; back: () => void };
export const ExtraCrumbsContext = createContext<(c: ExtraCrumbs | null) => void>(() => {});

export function useExtraCrumbs(items: string[], back: () => void) {
  const set = useContext(ExtraCrumbsContext);
  const key = items.join('\u0000');
  useEffect(() => { set({ items, back }); return () => set(null); }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
}
