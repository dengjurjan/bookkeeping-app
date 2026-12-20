// Local, deterministic "same merchant" matching for bank lines (MI-116). Pure code: no network, no model, no clock, no randomness.
// Used by the suggestion screen so that changing the account of one proposed line can give the same account to the other lines of the
// same shop. It is deliberately conservative: when a description cannot be reduced to a clear merchant name, it matches nothing.

/** Two-letter US state and territory codes, dropped when they end a description. */
const STATES = new Set('AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC PR GU VI'.split(' '));
/** Country codes dropped when they end a description. */
const COUNTRIES = new Set('US USA CA GB UK GBR IE DE FR NL ES IT MX AU NZ JP SG HK'.split(' '));
/** Words that only describe how a card or bank handled a payment, never who was paid. */
const NOISE = new Set(['POS', 'DEBIT', 'CREDIT', 'CARD', 'CHECKCARD', 'PURCHASE', 'PURCHASES', 'AUTHORIZED', 'ON', 'RECURRING', 'RECUR', 'ONLINE', 'PMT', 'PAYMENT', 'ACH', 'WEB', 'APLPAY', 'APPLEPAY', 'APPLE', 'PAY', 'GPAY', 'GOOGLE', 'SQ', 'TST', 'SP', 'PP', 'DD', 'PAYPAL', 'INC', 'LLC', 'LTD', 'CORP', 'CO', 'COM', 'WWW', 'THE', 'STORE', 'STORES', 'NO', 'REF', 'SALE', 'MOBILE', 'CONTACTLESS', 'FROM', 'TO', 'AND', 'FOR']);
/** Words that name a kind of transaction, not a merchant: a line made only of these is never matched to another. */
const GENERIC = new Set(['TRANSFER', 'DEPOSIT', 'WITHDRAWAL', 'FEE', 'FEES', 'ATM', 'CHECK', 'CHEQUE', 'INTEREST', 'REFUND', 'ADJUSTMENT', 'CREDIT', 'DEBIT', 'PAYMENT', 'PURCHASE', 'MISC', 'MISCELLANEOUS', 'SERVICE', 'CHARGE', 'BALANCE', 'CASH', 'WIRE', 'BANK', 'ONLINE', 'MOBILE', 'ACCOUNT', 'DIVIDEND', 'REVERSAL', 'RETURN', 'RETURNED', 'OVERDRAFT', 'ADVANCE']);

/**
 * The words that name who was paid, upper-case, single-spaced; '' when no clear merchant can be told apart (then nothing matches).
 * Removed: processor prefixes (AplPay, SQ *, TST*, PAYPAL *), card and store numbers, reference ids, dates, phone numbers, punctuation,
 * and a trailing city, state or country.
 */
export function merchantCore(description: string): string {
  let s = description.normalize('NFKC').toUpperCase();
  s = s.replace(/\b\d{4}-\d{1,2}-\d{1,2}\b/g, ' ').replace(/\b\d{1,2}[/.-]\d{1,2}(?:[/.-]\d{2,4})?\b/g, ' '); // dates
  s = s.replace(/\(?\b\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g, ' ').replace(/\b1?-?800[\s-]?[A-Z0-9-]{4,}\b/g, ' '); // phone numbers
  s = s.replace(/#\s*[A-Z0-9-]+/g, ' ').replace(/\bX{2,}\d*\b/g, ' '); // #1234, *AB12CD, XXXX1234
  const raw = s.split(/[^A-Z0-9]+/).filter(Boolean);
  let words = raw.filter((w) => !/\d/.test(w) && !NOISE.has(w));
  // a trailing country and then state code, with the city before them when enough of a name is left
  while (words.length > 1 && COUNTRIES.has(words[words.length - 1]!) && !STATES.has(words[words.length - 1]!)) words.pop();
  const last = words[words.length - 1];
  if (words.length > 1 && last && (STATES.has(last) || COUNTRIES.has(last)) && (/\d/.test(description) || words.length >= 3)) {
    words.pop();
    if (words.length >= 3) words.pop(); // the city
  }
  words = words.filter((w) => w.length >= 2);
  if (words.length === 0) return '';
  if (words.every((w) => GENERIC.has(w))) return '';
  const core = words.join(' ');
  return core.replace(/ /g, '').length >= 3 ? core : '';
}

/** Whether two descriptions name the same merchant and the money went the same way. Unsure means false. */
export function sameMerchant(a: { description: string; inbound: boolean }, b: { description: string; inbound: boolean }): boolean {
  if (a.inbound !== b.inbound) return false;
  const x = merchantCore(a.description);
  return x !== '' && x === merchantCore(b.description);
}

/** The ids of the candidates that are the same merchant as the source, in their given order. The source itself is never returned. */
export function similarLineIds(source: { id: string; description: string; inbound: boolean }, candidates: readonly { id: string; description: string; inbound: boolean }[]): string[] {
  const core = merchantCore(source.description);
  if (!core) return [];
  return candidates.filter((c) => c.id !== source.id && c.inbound === source.inbound && merchantCore(c.description) === core).map((c) => c.id);
}
