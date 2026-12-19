// Link-only invoices (MI-10). A mail that says the invoice is online has no file for Books to take. Books notes WHERE the link points (the host only: the rest of a
// link often holds a secret token) so the person can fetch the invoice themselves. Nothing here opens, fetches or resolves a link. Pure code.

const MAX_SCAN = 200_000;
/** A host name as kept: lower case, letters, digits, dots and hyphens, no empty part, at most 253 characters. */
export function cleanLinkHost(h: string): string | null {
  let host = h.trim().toLowerCase();
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (host.length < 1 || host.length > 253) return null;
  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(host) || host.includes('..')) return null;
  return host;
}

const hostOfUrl = (raw: string): string | null => {
  const url = raw.trim();
  if (url.length > 2048) return null;
  const m = /^https?:\/\/([^/?#\s]+)/i.exec(url);
  if (!m) return null;
  const authority = m[1];
  if (authority.includes('@')) return null;          // a name and password inside a link: never taken
  if (authority.startsWith('[')) return null;        // an address written in brackets is not a name a person can recognise
  return cleanLinkHost(authority.replace(/:\d{1,5}$/, ''));
};

/** The hosts of the web links in an email body, once each, in the order they appear. Only http and https links count. */
export function linkHosts(body: string, type: 'html' | 'text'): string[] {
  const text = body.slice(0, MAX_SCAN);
  const found: string[] = [];
  const add = (u: string) => { const h = hostOfUrl(u); if (h && !found.includes(h)) found.push(h); };
  if (type === 'html') for (const m of text.matchAll(/\bhref\s*=\s*(?:"([^"]{1,2048})"|'([^']{1,2048})')/gi)) add((m[1] ?? m[2] ?? '').replace(/&amp;/gi, '&'));
  for (const m of text.matchAll(/\bhttps?:\/\/[^\s<>"')\]]{1,2048}/gi)) add(m[0]);
  return found;
}

const ONLINE_WORDS = /\b(?:invoice|bill|amount due|payment due|statement is ready|pay now)\b/i;
/** True when the mail is about an invoice or a bill (and so a link in it is probably that invoice). A newsletter with a link is not. */
export function saysInvoiceIsOnline(subject: string, text: string): boolean {
  return ONLINE_WORDS.test(subject) || ONLINE_WORDS.test(text.slice(0, 20_000));
}
