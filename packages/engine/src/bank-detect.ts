// Working out what a dropped bank statement is, before anything is imported: a bank account or a card, which bank, and which account
// (the last four digits it prints). Pure functions on text, so every rule can be tested alone. Nothing here decides: the answer only
// chooses which account the import wizard starts on, and the person can change it there.

export type StatementHints = {
  kind: 'bank' | 'card';
  /** The bank or card company, when the statement (or its file name) names one. */
  institution: string | null;
  /** The last four digits of the account or card number, when printed. */
  last4: string | null;
};

const INSTITUTIONS = [
  'Bank of America', 'Wells Fargo', 'Capital One', 'American Express', 'Amex', 'Discover', 'Citibank', 'Citi', 'Chase', 'US Bank', 'U.S. Bank',
  'PNC', 'TD Bank', 'Truist', 'Ally', 'Charles Schwab', 'Schwab', 'SoFi', 'Chime', 'Mercury', 'Brex', 'Navy Federal', 'USAA', 'Fifth Third',
  'Huntington', 'KeyBank', 'Regions', 'Citizens', 'Santander', 'Barclays', 'HSBC', 'Lloyds', 'NatWest', 'Revolut', 'Wise', 'Monzo', 'Starling',
  'Venmo', 'PayPal', 'Stripe', 'Square', 'Bluevine', 'Novo', 'Relay', 'First Republic', 'Silicon Valley Bank', 'Synchrony', 'Barclaycard',
];
const CARD_WORDS = /\b(credit card|amex|american express|discover|barclaycard|synchrony|card ending|card number|visa|mastercard|master card|american express|amex|discover card|minimum payment( due)?|payment due date|new balance|credit limit|available credit|statement closing date)\b/i;
const BANK_WORDS = /\b(checking|savings|current account|routing number|beginning balance|ending balance|opening balance|closing balance|deposits? and (other )?credits|withdrawals|available balance|other credits|other debits|overdraft fees?|returned item fees?)\b/i;

/** Titles words that are not part of a bank's name. */
const NOT_NAME = /^(the|your|this|monthly|account|statement|business|personal|online|member|page|summary)$/i;

export function readHints(textIn: string, filename: string): StatementHints {
  const text = textIn.slice(0, 12000);
  // what the statement says about itself, not what its transactions are called: a checking account that paid "AMEX EPAYMENT" is not a card
  const prose = text.split(/\r?\n/).filter((l) => !/\s\d{1,2}[/.-]\d{1,2}(?:[/.-]\d{2,4})?\s+[-$(]*[\d,]*\.\d{2}\)?\s*$/.test(l) && !/^\d{1,2}[/.-]\d{1,2}(?:[/.-]\d{2,4})?\*?\s.*[\d,]*\.\d{2}\)?\s*$/.test(l)).join('\n');
  const both = `${filename}\n${prose}`;

  // card or bank: the card words win only when the bank words do not outnumber them
  const cardHits = (both.match(new RegExp(CARD_WORDS.source, 'gi')) ?? []).length + (/(^|[^A-Za-z])card([^A-Za-z]|$)/i.test(filename) ? 1 : 0);
  const bankHits = (both.match(new RegExp(BANK_WORDS.source, 'gi')) ?? []).length;
  const kind: 'bank' | 'card' = cardHits > 0 && cardHits >= bankHits ? 'card' : 'bank';

  // which institution: a known name first, else "<Something> Bank" in the first lines
  let institution: string | null = null;
  for (const name of INSTITUTIONS) {
    const re = new RegExp(`(^|[^A-Za-z])${name.replace(/[.]/g, '\\.').replace(/\s+/g, '[\\s_-]*')}([^A-Za-z]|$)`, 'i');
    if (re.test(both)) { institution = name === 'U.S. Bank' ? 'US Bank' : name === 'Amex' ? 'American Express' : name === 'Citi' ? 'Citibank' : name; break; }
  }
  if (!institution) {
    const m = /\b((?:[A-Z][A-Za-z&.']*\s+){0,3}(?:Bank|Credit Union|Savings|Trust))\b/.exec(text.split('\n').slice(0, 25).join('\n'));
    if (m) {
      const words = m[1]!.trim().split(/\s+/).filter((w, i, a) => !(NOT_NAME.test(w) && i < a.length - 1));
      if (words.length >= 2 || /Bank|Union/.test(words[0]!)) institution = words.join(' ');
    }
  }

  // the last four digits of the account or card number
  const last4Patterns = [
    /(?:account|acct|card)(?:\s*(?:number|no\.?|#))?\s*(?:ending(?:\s+in)?|[:#]|is)?\s*[\dxX*•.\- ]*?(\d{4})(?!\d)/i,
    /ending\s+(?:in\s+)?(\d{4})(?!\d)/i,
    /[xX*•]{2,}[\s-]*(\d{4})(?!\d)/,
  ];
  let last4: string | null = null;
  for (const re of last4Patterns) {
    const m = re.exec(text);
    if (m && !/^(19|20)\d\d$/.test(m[1]!)) { last4 = m[1]!; break; }
  }
  if (!last4) { // a file name like "statement_1234.csv" or "checking-x1234.pdf"
    const m = /(?:^|[^\d])[xX_-]?(\d{4})\.[A-Za-z]{3,4}$/.exec(filename) ?? /[xX*](\d{4})(?!\d)/.exec(filename);
    if (m && !/^(19|20)\d\d$/.test(m[1]!)) last4 = m[1]!;
  }
  return { kind, institution, last4 };
}

/**
 * Fills what the rules could not find with what the on-device model said, but only what the statement's own words back up: an institution
 * that is written in it, digits that are printed in it. The kind (card or bank) is taken only when the text has none of the usual words.
 */
export function addModelHints(h: StatementHints, m: { kind?: unknown; institution?: unknown; last4?: unknown } | null, textIn: string, filename: string): StatementHints {
  if (!m) return h;
  const both = `${filename}\n${textIn.slice(0, 12000)}`;
  const out = { ...h };
  const inst = typeof m.institution === 'string' ? m.institution.trim().slice(0, 60) : '';
  if (!out.institution && inst.length >= 3 && both.toLowerCase().includes(inst.toLowerCase())) out.institution = inst;
  const digits = typeof m.last4 === 'string' ? m.last4.replace(/\s/g, '') : '';
  if (!out.last4 && /^\d{4}$/.test(digits) && !/^(19|20)\d\d$/.test(digits) && both.includes(digits)) out.last4 = digits;
  if ((m.kind === 'card' || m.kind === 'bank') && !CARD_WORDS.test(both) && !BANK_WORDS.test(both)) out.kind = m.kind;
  return out;
}

export type CandidateAccount = { id: string; code: string; name: string; type: string; cashFlow?: string | null };
const CARD_NAME = /card|visa|master|amex|express|discover|credit/i;
export type Ranked = CandidateAccount & { score: number; reason: string };

/**
 * The accounts the statement could belong to, best first. Only accounts of the right kind are offered: a bank account is an asset on the cash
 * flow statement's "cash" line (not inventory or equipment), a card a liability that is named like one. An account whose name has this
 * statement's digits or bank is always offered, whatever it is called.
 */
export function rankAccounts(h: StatementHints, accounts: CandidateAccount[]): Ranked[] {
  const wanted = h.kind === 'card' ? 'liability' : 'asset';
  const ranked = accounts.filter((a) => a.type === wanted).map((a) => {
    const hay = `${a.code} ${a.name}`.toLowerCase();
    let score = 0;
    const why: string[] = [];
    if (h.last4 && hay.includes(h.last4)) { score += 3; why.push(`its name has ${h.last4}`); }
    if (h.institution) {
      const tokens = h.institution.toLowerCase().split(/\s+/).filter((t) => t.length >= 3 && !/^(bank|the|of|credit|union)$/.test(t));
      if (tokens.length && tokens.some((t) => hay.includes(t))) { score += 2; why.push(`its name has ${h.institution}`); }
    }
    return { ...a, score, reason: why.join(' and ') };
  }).filter((a) => a.score > 0 || (h.kind === 'card' ? CARD_NAME.test(a.name) : a.cashFlow === 'cash'));
  return ranked.sort((a, b) => b.score - a.score || a.code.localeCompare(b.code, undefined, { numeric: true }));
}

/** The name an account gets when none exists: who it is with, what it is, and the digits that let the next statement find it again. */
export function suggestedAccountName(h: StatementHints): string {
  const who = h.institution ?? (h.kind === 'card' ? 'Credit card' : 'Bank');
  const what = h.kind === 'card' ? (h.institution ? 'card' : '') : 'account';
  return [who, what].filter(Boolean).join(' ') + (h.last4 ? ` (${h.last4})` : '');
}
