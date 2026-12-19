// What a document reader hands back: values it proposes for the return, each with where on the page it was read, things a person should
// look at, and blockers (what this program cannot compute, which stops the return from being called complete). A reader never decides anything: the
// values wait for a person to confirm them.
export type Proposed = { key: string; value: string; source: string };
export type Blocker = { kind: 'form' | 'amount' | 'state'; form: string; detail: string; source: string };
export type Reading = { facts: Proposed[]; warnings: string[]; blockers?: Blocker[] };
export const empty = (): Reading => ({ facts: [], warnings: [] });
export const emptyB = (): Reading & { blockers: Blocker[] } => ({ facts: [], warnings: [], blockers: [] });
