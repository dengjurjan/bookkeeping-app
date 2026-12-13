// A file that one screen hands to another (a captured statement from Documents to the Bank importer). A File cannot travel in a screen's address, so it waits here
// until the receiving screen takes it, once.
let pending: File | null = null;
export const handOff = (f: File) => { pending = f; };
export const takeHandedOff = (): File | null => { const f = pending; pending = null; return f; };
