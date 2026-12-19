// Matching an incoming mail or document to an invoice the company issued (MI-109). It SUGGESTS: the person looks at the reasons and confirms, or does not.
// Nothing here posts, pays or links anything. Amounts are integer micro-units (1 = 0.000001), like everywhere else in the program. Pure code.

export type InvoiceCandidate = { id: string; number: number; label: string; customerName: string; customerEmail: string; total: bigint; balance: bigint };
export type MatchInput = { subject: string; text: string; senderAddress: string; senderName: string };
export type InvoiceMatch = { invoiceId: string; score: number; confidence: 'strong' | 'possible'; reasons: string[] };

const MAX_TEXT = 50_000;
export const MATCH_MIN_SCORE = 4;
export const MATCH_STRONG_SCORE = 8;
export const MATCH_MAX = 5;
const SCORE = { number: 5, amountTotal: 3, amountBalance: 3, senderIsCustomer: 3, sameDomain: 1, nameInText: 2 };
const FREE_MAIL = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'mail.com']);

const plain = (s: string) => s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const toMicro = (whole: string, frac: string) => BigInt(whole || '0') * 1_000_000n + BigInt(frac.padEnd(6, '0'));

/** Every amount the text writes with two decimals, in micro-units. "1,234.50" and "1.234,50" are both 1234.50; a whole number is not taken as money. */
export function amountsIn(text: string): bigint[] {
  const out: bigint[] = [];
  for (const m of text.slice(0, MAX_TEXT).matchAll(/(?<![\d.,])(\d{1,3}(?:[.,\s]\d{3})+|\d+)[.,](\d{2})(?![\d])/g)) {
    const whole = m[1].replace(/[.,\s]/g, '');
    if (whole.length > 12) continue;
    out.push(toMicro(whole, m[2]));
  }
  return out;
}

/** The invoices a mail or document most likely belongs to, best first. Only those with enough evidence are returned, never more than five. */
export function matchInvoices(input: MatchInput, invoices: InvoiceCandidate[]): InvoiceMatch[] {
  const text = plain(`${input.subject}\n${input.text.slice(0, MAX_TEXT)}`);
  const amounts = amountsIn(`${input.subject}\n${input.text}`);
  const sender = input.senderAddress.trim().toLowerCase();
  const senderDomain = sender.includes('@') ? sender.slice(sender.lastIndexOf('@') + 1) : '';
  const lowerText = `${text} ${plain(input.senderName)}`.toLowerCase();
  const out: InvoiceMatch[] = [];
  for (const c of invoices) {
    let score = 0; const reasons: string[] = [];
    const label = plain(c.label);
    if (label && new RegExp(`(?<![A-Za-z0-9])${escapeRe(label)}(?![A-Za-z0-9])`, 'i').test(text)) { score += SCORE.number; reasons.push(`it names invoice ${label}`); }
    if (c.total > 0n && amounts.includes(c.total)) { score += SCORE.amountTotal; reasons.push(`it shows ${money(c.total)}, the invoice total`); }
    else if (c.balance > 0n && c.balance !== c.total && amounts.includes(c.balance)) { score += SCORE.amountBalance; reasons.push(`it shows ${money(c.balance)}, the open balance of the invoice`); }
    const email = c.customerEmail.trim().toLowerCase();
    const name = plain(c.customerName);
    if (email && sender && email === sender) { score += SCORE.senderIsCustomer; reasons.push('it came from the address on file for the customer'); }
    else if (email.includes('@') && senderDomain && email.slice(email.lastIndexOf('@') + 1) === senderDomain && !FREE_MAIL.has(senderDomain)) { score += SCORE.sameDomain; reasons.push('it came from the customer\'s own mail domain'); }
    if (name.length >= 3 && lowerText.includes(name.toLowerCase())) { score += SCORE.nameInText; reasons.push(`it names the customer, ${name}`); }
    if (score >= MATCH_MIN_SCORE) out.push({ invoiceId: c.id, score, confidence: score >= MATCH_STRONG_SCORE ? 'strong' : 'possible', reasons: reasons.map((r) => r.slice(0, 160)) });
  }
  const label = new Map(invoices.map((c) => [c.id, c.label]));
  out.sort((a, b) => b.score - a.score || (label.get(a.invoiceId) ?? '').localeCompare(label.get(b.invoiceId) ?? ''));
  return out.slice(0, MATCH_MAX);
}

function money(micro: bigint): string {
  const cents = (micro + 5_000n) / 10_000n;
  const s = String(cents).padStart(3, '0');
  return `${s.slice(0, -2)}.${s.slice(-2)}`;
}
