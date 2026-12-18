// The amount of a check in words (KP-7). It must be exact, so it works on the digits of the canonical amount text, never on a floating point number,
// and anything it cannot write exactly is refused: more than cents, a negative amount, or 1,000,000,000 and over.
import { ApiError } from './errors.ts';

export const MAX_CHECK_AMOUNT = '999999999.99';

const SMALL = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

const bad = (message: string) => new ApiError(422, 'check_amount_invalid', message);

/** 0 to 999 in words, lower case. */
function below1000(n: number): string {
  const out: string[] = [];
  if (n >= 100) { out.push(`${SMALL[Math.floor(n / 100)]} hundred`); n %= 100; }
  if (n >= 20) { out.push(n % 10 ? `${TENS[Math.floor(n / 10)]}-${SMALL[n % 10]}` : TENS[Math.floor(n / 10)]); }
  else if (n > 0) out.push(SMALL[n]);
  return out.join(' ');
}

/**
 * "One thousand two hundred thirty-four and 56/100". The amount is the engine's canonical text (digits, then an optional point and digits). Zero reads
 * "Zero and 00/100". Refuses anything that is not a plain non-negative amount of at most whole cents, and anything above 999,999,999.99.
 */
export function amountInWords(amount: string): string {
  const m = /^(\d{1,15})(?:\.(\d{1,6}))?$/.exec(amount);
  if (!m) throw bad('The amount is not a plain number, so it cannot be written in words');
  const whole = m[1].replace(/^0+(?=\d)/, '');
  const frac = (m[2] ?? '').padEnd(2, '0');
  if (/[1-9]/.test(frac.slice(2))) throw bad('A check can show only whole cents. This amount has more decimals than cents');
  if (whole.length > 9) throw bad('A check can be written for at most 999,999,999.99');
  const n = Number(whole);
  const parts: string[] = [];
  for (const [size, name] of [[1_000_000, 'million'], [1_000, 'thousand']] as const) {
    const chunk = Math.floor(n / size) % 1000;
    if (chunk) parts.push(`${below1000(chunk)} ${name}`);
  }
  const rest = n % 1000;
  if (rest || parts.length === 0) parts.push(rest === 0 ? 'zero' : below1000(rest));
  const words = parts.join(' ');
  return `${words[0].toUpperCase()}${words.slice(1)} and ${frac.slice(0, 2)}/100`;
}
