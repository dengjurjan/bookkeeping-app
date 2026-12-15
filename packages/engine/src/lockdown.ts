// The settings the environment can change while developing and testing (where the OCR tool is, which server stands in for the AI service,
// where the data lives). A packaged program must not obey them: anything that can start it with a changed environment would otherwise be
// able to send the books' text to its own server or run its own program as the reader. (docs/PLAN-ADDENDUM.md A7, SEC-9.)

/** Every variable that changes where the program looks, what it runs or who it talks to. BOOKS_NO_AI only ever switches things off, so it stays. */
export const DEVELOPMENT_OVERRIDES = [
  'BOOKS_OCR_BIN', 'BOOKS_SUGGEST_BIN', 'BOOKS_BILL_BIN', 'BOOKS_ANTHROPIC_URL', 'BOOKS_OPENAI_URL',
  'BOOKS_DATA_DIR', 'BOOKS_PORT_FILE', 'BOOKS_MODE', 'BOOKS_PRODUCT_NAME', 'BOOKS_DEV_LOG', 'BOOKS_DESKTOP_DEV', 'BOOKS_SECRET',
  'BOOKS_DIR', 'BOOKS_DB',
] as const;

/** Removes them from the environment of a packaged program; returns the names that were set (so the start-up can say so). */
export function scrubOverrides(env: Record<string, string | undefined> = process.env): string[] {
  const found: string[] = [];
  for (const k of DEVELOPMENT_OVERRIDES) if (env[k] !== undefined) { found.push(k); delete env[k]; }
  return found;
}

/** A stand-in address for the AI service is accepted only if it is encrypted, or is this computer itself (a local test server). */
export function acceptableServiceUrl(raw: string): boolean {
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  if (u.username || u.password) return false;
  if (u.protocol === 'https:') return true;
  return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]');
}
