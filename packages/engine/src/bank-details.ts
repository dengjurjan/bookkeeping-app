// Reading where an invoice asks to be paid (PLAN.md MI-29): IBAN, US routing and account numbers, UK sort code and account number. This is how a fake invoice
// usually differs from a real one (same vendor, new bank details), so the details are compared with what is known for the vendor. Everything here is found BY
// CODE in the document's own text (never by a model), and an IBAN or a routing number must pass its own check digits, so a misread digit is not taken for one.
import { createHash } from 'node:crypto';

export type BankItem = { kind: 'iban' | 'routing' | 'sort_code' | 'account'; value: string };
export type BankDetail = BankItem & { keyHash: string; shown: string };

const lastN = (s: string, n: number) => s.slice(-n);
/** ISO 13616: move the first four characters to the end, letters become 10..35, and the number is 1 mod 97. */
export function ibanValid(iban: string): boolean {
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
  const moved = iban.slice(4) + iban.slice(0, 4);
  let rem = 0;
  for (const ch of moved) {
    const v = ch >= 'A' ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of v) rem = (rem * 10 + Number(d)) % 97;
  }
  return rem === 1;
}
/** The American Bankers Association check: 3(d1+d4+d7) + 7(d2+d5+d8) + (d3+d6+d9) is a multiple of 10. */
export function routingValid(r: string): boolean {
  if (!/^\d{9}$/.test(r)) return false;
  const d = [...r].map(Number);
  return (3 * (d[0]! + d[3]! + d[6]!) + 7 * (d[1]! + d[4]! + d[7]!) + (d[2]! + d[5]! + d[8]!)) % 10 === 0;
}

const BANK_WORDS = /\b(bank|remit|remittance|wire|ach|routing|aba|iban|swift|bic|sort\s*code|direct\s*deposit|pay(?:ment)?\s*(?:by|to|details|instructions)|transfer)\b/i;

export function readBankDetails(text: string): BankDetail[] {
  const found = new Map<string, BankItem>();
  const add = (kind: BankItem['kind'], value: string) => { if (value) found.set(`${kind}:${value}`, { kind, value }); };
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // An IBAN, with or without the usual spaces, that passes its own check.
    for (const m of line.matchAll(/\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]){11,30}\b/g)) {
      const raw = m[0].replace(/ /g, '');
      for (let len = Math.min(raw.length, 34); len >= 15; len--) { const cand = raw.slice(0, len); if (ibanValid(cand)) { add('iban', cand); break; } }
    }
    // A routing number: nine digits that pass the check, named as one on the same line.
    for (const m of line.matchAll(/\b(?:routing|aba|rtn|ach)(?:\s*(?:no\.?|number|#|transit))?\s*[:#-]?\s*(\d{9})\b/gi)) if (routingValid(m[1]!)) add('routing', m[1]!);
    // A UK sort code.
    for (const m of line.matchAll(/\bsort\s*code\s*[:#-]?\s*(\d{2})[- ]?(\d{2})[- ]?(\d{2})\b/gi)) add('sort_code', `${m[1]}${m[2]}${m[3]}`);
    // An account number counts only when the page is talking about banks and paying nearby: a customer's account number with the vendor is not a bank detail.
    const near = lines.slice(Math.max(0, i - 3), i + 2).join(' ');
    if (BANK_WORDS.test(near)) {
      for (const m of line.matchAll(/\b(?:bank\s+)?(?:account|acct|a\/c)\s*(?:no\.?|number|num|#)?\s*[:#-]?\s*(\d[\d -]{2,19}\d)\b/gi)) {
        const digits = m[1]!.replace(/\D/g, '');
        if (digits.length >= 6 && digits.length <= 17 && !(digits.length === 9 && routingValid(digits) && /routing|aba/i.test(line.slice(Math.max(0, m.index! - 12), m.index!)))) add('account', digits);
      }
    }
  }
  return [...found.values()].map((it) => ({
    ...it, keyHash: createHash('sha256').update(`${it.kind}:${it.value}`).digest('hex'),
    shown: it.kind === 'iban' ? `IBAN ending ${lastN(it.value, 4)}` : it.kind === 'routing' ? `routing number ${it.value}` : it.kind === 'sort_code' ? `sort code ${it.value.replace(/(\d\d)(\d\d)(\d\d)/, '$1-$2-$3')}` : `account ending ${lastN(it.value, 4)}`,
  }));
}
