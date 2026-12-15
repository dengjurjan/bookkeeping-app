// SEC-8 / plan addendum D3: did this email really come from the address it says? A sender the connector has marked trusted skips the 7-day hold,
// and the From address is only text the sender chose. The receiving mail service checks the message (SPF, DKIM, DMARC) and writes the result into
// an Authentication-Results header (RFC 8601). It is read here, and only the TOPMOST such header counts: a service adds its own at the top, so any
// further down was written by someone else (the sender can write one too). Anything unclear is "unverified", which only means "held as usual".
export type MailHeader = { name: string; value: string };

const domainOf = (v: string): string => {
  const x = v.replace(/\([^)]*\)/g, '').trim().replace(/^["<]+|[">]+$/g, '').toLowerCase();
  const at = x.lastIndexOf('@');
  return (at >= 0 ? x.slice(at + 1) : x).replace(/[>;,\s].*$/, '').replace(/\.$/, '');
};
/** Same organisation, relaxed as DMARC does it: equal, or one is a sub-domain of the other. A bare top-level name (no dot) never aligns. */
const aligned = (a: string, b: string) => !!a && !!b && a.includes('.') && b.includes('.') && (a === b || a.endsWith('.' + b) || b.endsWith('.' + a));

type Part = { method: string; result: string; props: Map<string, string> };

function parts(value: string): Part[] {
  const out: Part[] = [];
  for (const seg of value.replace(/\([^)]*\)/g, ' ').split(';')) {
    const m = /^\s*(spf|dkim|dmarc|arc|auth|compauth)\s*=\s*([a-z]+)/i.exec(seg);
    if (!m) continue;
    const props = new Map<string, string>();
    for (const p of seg.matchAll(/\b([a-z]+\.[a-z-]+)\s*=\s*("[^"]*"|[^\s;]+)/gi)) props.set(p[1].toLowerCase(), p[2].replace(/^"|"$/g, ''));
    out.push({ method: m[1].toLowerCase(), result: m[2].toLowerCase(), props });
  }
  return out;
}

/**
 * 'verified' only when the topmost Authentication-Results header shows DMARC passing for the sender's domain, or a DKIM or SPF pass for a domain
 * that lines up with it, and shows no DMARC failure. Everything else, including no header at all, is 'unverified'.
 */
export function senderAuthentication(headers: MailHeader[] | null | undefined, fromAddress: string): 'verified' | 'unverified' {
  if (!headers) return 'unverified';
  const top = headers.find((h) => h && typeof h.name === 'string' && h.name.toLowerCase() === 'authentication-results');
  if (!top || typeof top.value !== 'string' || top.value.length > 8000) return 'unverified';
  const from = domainOf(fromAddress);
  if (!from.includes('.')) return 'unverified';
  const all = parts(top.value);
  const dmarc = all.filter((p) => p.method === 'dmarc');
  if (dmarc.some((p) => p.result !== 'pass')) return 'unverified';
  for (const p of dmarc) { const hf = p.props.get('header.from'); if (hf && domainOf(hf) !== from) return 'unverified'; }
  if (dmarc.some((p) => p.result === 'pass')) return 'verified';
  for (const p of all) {
    if (p.method === 'dkim' && p.result === 'pass' && aligned(domainOf(p.props.get('header.d') ?? ''), from)) return 'verified';
    if (p.method === 'spf' && p.result === 'pass' && aligned(domainOf(p.props.get('smtp.mailfrom') ?? ''), from)) return 'verified';
  }
  return 'unverified';
}
