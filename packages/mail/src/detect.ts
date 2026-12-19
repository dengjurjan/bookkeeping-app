// The document-type detector (MI-8). Plain rules, each one named, weighted and explained, so a person can see why a document was called what it was.
// It SUGGESTS. It has no way to post, confirm, release or change anything: the type of a capture is set by a person, and only a person.
// Pure code: no files, no network, no clock. The same words always give the same answer.

export const DOC_TYPES = ['bill', 'invoice', 'statement', 'receipt', 'tax_form', 'other'] as const;
export type DocType = (typeof DOC_TYPES)[number];

export type DetectorRule = { id: string; type: Exclude<DocType, 'other'>; pattern: RegExp; weight: number; why: string };

// bill: asks for payment of an account charge (a utility, a phone, a card). invoice: a document that calls itself one, with a number, terms or a "bill to".
export const DETECTOR_RULES: DetectorRule[] = [
  { id: 'invoice-word', type: 'invoice', pattern: /\binvoices?\b/i, weight: 3, why: 'it says "invoice"' },
  { id: 'invoice-number', type: 'invoice', pattern: /\binvoice\s*(?:number|no\.?|#)/i, weight: 2, why: 'it has an invoice number' },
  { id: 'invoice-bill-to', type: 'invoice', pattern: /\bbill(?:ed)? to\b/i, weight: 2, why: 'it says who is billed ("bill to")' },
  { id: 'invoice-terms', type: 'invoice', pattern: /\b(?:payment terms|net\s?(?:10|15|30|45|60|90))\b/i, weight: 2, why: 'it states payment terms' },
  { id: 'invoice-po', type: 'invoice', pattern: /\b(?:purchase order|p\.?o\.? (?:number|no\.?|#))\b/i, weight: 1, why: 'it names a purchase order' },

  { id: 'bill-your-bill', type: 'bill', pattern: /\b(?:your bill|bill (?:is ready|date|for)|new bill)\b/i, weight: 3, why: 'it is about "your bill"' },
  { id: 'bill-amount-due', type: 'bill', pattern: /\bamount due\b/i, weight: 2, why: 'it shows an amount due' },
  { id: 'bill-pay-by', type: 'bill', pattern: /\b(?:pay by|pay now|past due|overdue|autopay|auto-pay)\b/i, weight: 2, why: 'it asks to pay by a date or now' },
  { id: 'bill-period', type: 'bill', pattern: /\b(?:billing period|service period|usage|kwh|meter reading)\b/i, weight: 2, why: 'it covers a billing or service period' },
  { id: 'bill-due-date', type: 'bill', pattern: /\bdue date\b/i, weight: 1, why: 'it has a due date' },
  { id: 'bill-account', type: 'bill', pattern: /\baccount (?:number|no\.?|#)/i, weight: 1, why: 'it has an account number' },

  { id: 'statement-period', type: 'statement', pattern: /\bstatement (?:period|date|closing date)\b/i, weight: 3, why: 'it has a statement period or date' },
  { id: 'statement-kind', type: 'statement', pattern: /\b(?:account|bank|card|credit card|monthly|quarterly) statement\b/i, weight: 3, why: 'it is called an account or card statement' },
  { id: 'statement-opening', type: 'statement', pattern: /\b(?:opening|beginning|previous) balance\b/i, weight: 2, why: 'it shows an opening balance' },
  { id: 'statement-closing', type: 'statement', pattern: /\b(?:closing|ending|new) balance\b/i, weight: 2, why: 'it shows a closing balance' },
  { id: 'statement-word', type: 'statement', pattern: /\bstatement\b/i, weight: 1, why: 'it says "statement"' },
  { id: 'statement-transactions', type: 'statement', pattern: /\btransactions?\b/i, weight: 1, why: 'it lists transactions' },

  { id: 'receipt-word', type: 'receipt', pattern: /\breceipt\b/i, weight: 3, why: 'it says "receipt"' },
  { id: 'receipt-paid', type: 'receipt', pattern: /\b(?:payment received|paid in full|amount paid|payment successful|you(?:'|’)ve been charged)/i, weight: 3, why: 'it says the payment was made' },
  { id: 'receipt-thanks', type: 'receipt', pattern: /\bthank you for your (?:payment|purchase|order)\b/i, weight: 2, why: 'it thanks you for a payment or purchase' },
  { id: 'receipt-order', type: 'receipt', pattern: /\border (?:confirmation|number|no\.?|#)/i, weight: 2, why: 'it is an order confirmation' },

  { id: 'tax-form-name', type: 'tax_form', pattern: /\bform\s*(?:1099(?:-[a-z]+)?|w-?2|w-?9|1098(?:-[a-z]+)?|1040|5498|k-?1)\b/i, weight: 4, why: 'it names a tax form' },
  { id: 'tax-form-code', type: 'tax_form', pattern: /(?:^|[^a-z0-9])(?:1099(?:-[a-z]+)?|w-?2|1098|k-?1)(?:[^a-z0-9]|$)/i, weight: 2, why: 'it carries a tax form code' },
  { id: 'tax-form-irs', type: 'tax_form', pattern: /\b(?:internal revenue service|department of the treasury)\b/i, weight: 3, why: 'it names the tax authority' },
  { id: 'tax-form-boxes', type: 'tax_form', pattern: /\b(?:wages, tips, other compensation|nonemployee compensation|interest income|dividends and distributions|mortgage interest)\b/i, weight: 2, why: 'it has the wording of a tax form' },
];

/** Never read further than this into a text: a detector must not be a way to stall the program. */
const MAX_TEXT = 20_000;
/** A type must reach this much, and beat the next type by at least this much, or the answer is "other". */
export const MIN_SCORE = 3;
export const MIN_LEAD = 1;

export type Detection = { type: DocType; score: number; reasons: string[] };

const plain = (s: string) => s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();

/** Which type a mail or a document looks like, and why. Looks at the subject, the file name and the first part of the text. */
export function detectType(input: { subject?: string; filename?: string; text?: string }): Detection {
  const hay = plain(`${(input.subject ?? '').slice(0, 300)}\n${(input.filename ?? '').slice(0, 200)}\n${(input.text ?? '').slice(0, MAX_TEXT)}`);
  const scores = new Map<DocType, number>();
  const why = new Map<DocType, string[]>();
  for (const r of DETECTOR_RULES) {
    const m = r.pattern.exec(hay);
    if (!m) continue;
    scores.set(r.type, (scores.get(r.type) ?? 0) + r.weight);
    const quoted = plain(m[0]).slice(0, 40);
    why.set(r.type, [...(why.get(r.type) ?? []), `${r.why} (found "${quoted}")`.slice(0, 160)]);
  }
  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1] || DOC_TYPES.indexOf(a[0]) - DOC_TYPES.indexOf(b[0]));
  const [best, second] = ranked;
  if (!best || best[1] < MIN_SCORE || (second && best[1] - second[1] < MIN_LEAD)) {
    const note = !best ? 'no clear sign of a type was found' : best[1] < MIN_SCORE ? 'no clear sign of a type was found (too few signs)' : 'no clear sign of a type was found (two types looked equally likely)';
    return { type: 'other', score: best?.[1] ?? 0, reasons: [note] };
  }
  return { type: best[0], score: best[1], reasons: why.get(best[0]) ?? [] };
}

/** The type of capture a person would most likely confirm, given the detected type. Null: nothing is suggested (a tax form is handled in the tax return, not the books). */
export function suggestedKind(t: DocType): 'invoice' | 'receipt' | 'statement' | null {
  return t === 'bill' || t === 'invoice' ? 'invoice' : t === 'receipt' ? 'receipt' : t === 'statement' ? 'statement' : null;
}
