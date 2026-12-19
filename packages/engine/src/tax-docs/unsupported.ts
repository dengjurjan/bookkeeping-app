// Forms this program recognises by their own printed title but cannot compute. Recognised positively, never guessed from a missing reader: a document that is
// not recognised at all is said to be unread, while one of these becomes a blocker that stays on the return until a person sets it aside with a reason. The captions are
// the forms' official titles.
import type { PdfItem } from '../pdf-text.ts';
import { textOf, wordsOf } from './words.ts';
import type { Blocker } from './types.ts';

const FORMS: [string, RegExp][] = [
  ['Form 1099-MISC', /Miscellaneous\s+(?:Information|Income)[\s\S]{0,60}1099-?MISC|Form\s*1099-?MISC/i],
  ['Form 1099-K', /Payment\s+Card\s+and\s+Third\s+Party\s+Network\s+Transactions/i],
  ['Form 1099-G', /Certain\s+Government\s+Payments/i],
  ['Form 1099-SA', /Distributions\s+From\s+an?\s+HSA/i],
  ['Form SSA-1099', /Social\s+Security\s+Benefit\s+Statement|SSA-1099/i],
  ['Form 1099-B', /Proceeds\s+From\s+Broker\s+and\s+Barter\s+Exchange/i],
  ['Form 1099-OID', /Original\s+Issue\s+Discount[\s\S]{0,40}1099-?OID|Form\s*1099-?OID/i],
  ['Form 1099-S', /Proceeds\s+From\s+Real\s+Estate\s+Transactions/i],
  ['Form 1099-Q', /Payments\s+From\s+Qualified\s+Education\s+Programs/i],
  ['Form 1099-C', /Cancellation\s+of\s+Debt/i],
  ['Form 1099-LTC', /Long-?Term\s+Care\s+and\s+Accelerated\s+Death\s+Benefits/i],
  ['Form 1099-PATR', /Taxable\s+Distributions\s+Received\s+From\s+Cooperatives/i],
  ['Schedule K-1', /Partner'?s\s+Share\s+of\s+Income,\s+Deductions|Shareholder'?s\s+Share\s+of\s+Income,\s+Deductions|Beneficiary'?s\s+Share\s+of\s+Income,\s+Deductions/i],
  ['Form 1095-A', /Health\s+Insurance\s+Marketplace\s+Statement/i],
  ['Form 1098-T', /Tuition\s+Statement/i],
  ['Form 1098-E', /Student\s+Loan\s+Interest\s+Statement/i],
  ['Form 5498', /IRA\s+Contribution\s+Information/i],
  ['Form W-2G', /Certain\s+Gambling\s+Winnings/i],
];

/** Names the unsupported forms printed on the first pages. Empty when none is recognised. */
export function unsupportedForms(pages: PdfItem[][]): string[] {
  const t = pages.slice(0, 3).map((p) => textOf(wordsOf(p))).join('\n');
  return FORMS.filter(([, re]) => re.test(t)).map(([n]) => n);
}

export function unsupportedBlockers(name: string, forms: string[]): Blocker[] {
  return forms.map((f) => ({ kind: 'form' as const, form: f, detail: `${f} was found in this document. This program does not compute it, so whatever it reports is NOT in the return. Prepare that part some other way, then set this aside with a reason.`, source: name }));
}
