// The start-up login. The Administrator's name and password are held here, in this window's memory only (never stored, gone on reload or log out),
// so that choosing a company file can open it with that password and sign in as the Administrator without asking again.
type Creds = { username: string; password: string };
let creds: Creds | null = null;
let proof: string | null = null; // what the engine handed out at the start-up login; it demands it on every file action
let picked = false; // the company picker has been shown once this run
let silent = false; // the next boot may sign in on its own (after the start-up login or a pick); a session that ended asks again
export const appAdmin = {
  has: () => creds !== null,
  password: () => creds?.password,
  username: () => creds?.username,
  /** The start-up login succeeded (or the Administrator was just made or recovered). */
  set(c: Creds, opts: { picked?: boolean } = {}) { creds = c; proof = null; silent = true; if (opts.picked) picked = true; },
  clear() { creds = null; proof = null; picked = false; silent = false; },
  proof: () => proof,
  setProof(p: string | null) { proof = p; },
  picked: () => picked,
  markPicked() { picked = true; silent = true; },
  /** True once per allowance: the sign-in that follows a start-up login or a file pick is automatic; any later one is asked. */
  takeSilent() { const s = silent && creds !== null; silent = false; return s; },
  allowSilent() { silent = true; },
};
