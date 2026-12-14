// What a document reader hands back: values it proposes for the return, each with where on the page it was read, and things a person should
// look at. A reader never decides anything: the values wait for a person to confirm them.
export type Proposed = { key: string; value: string; source: string };
export type Reading = { facts: Proposed[]; warnings: string[] };
export const empty = (): Reading => ({ facts: [], warnings: [] });
