// Exact money arithmetic. Amounts are BigInt counts of one millionth of a currency unit
// (6 implied decimal places). No floating point anywhere. In the API, amounts travel as strings.

export const SCALE = 6;
const UNIT = 10n ** BigInt(SCALE);
const AMOUNT_RE = /^-?\d{1,12}(\.\d{1,6})?$/;

export class MoneyError extends Error {}

export type NumberStyle = 'us' | 'eu' | 'plain';

/** Parse a canonical decimal string such as "1234.56" into internal units. */
export function parseAmount(input: string): bigint {
  if (typeof input !== 'string') throw new MoneyError('Amount must be a string');
  const t = input.trim();
  if (!AMOUNT_RE.test(t)) throw new MoneyError(`Invalid amount: ${JSON.stringify(input)}`);
  const neg = t.startsWith('-');
  const [whole, frac = ''] = (neg ? t.slice(1) : t).split('.');
  const micro = BigInt(whole) * UNIT + BigInt(frac.padEnd(SCALE, '0'));
  return neg ? -micro : micro;
}

/** Number of decimal places actually used by an amount string (trailing zeros ignored). */
export function decimalsUsed(input: string): number {
  const frac = input.trim().split('.')[1] ?? '';
  return frac.replace(/0+$/, '').length;
}

/** Internal units to a trimmed canonical string ("1.5", "-3", "0.000001"). */
export function toCanonical(micro: bigint): string {
  const neg = micro < 0n;
  const a = neg ? -micro : micro;
  const frac = (a % UNIT).toString().padStart(SCALE, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${(a / UNIT).toString()}${frac ? '.' + frac : ''}`;
}

function stepFor(places: number): bigint {
  if (!Number.isInteger(places) || places < 0 || places > SCALE) throw new MoneyError(`Decimal places must be 0 to ${SCALE}`);
  return 10n ** BigInt(SCALE - places);
}

/** True if the amount has no digits beyond the given decimal places. */
export function isWithinPlaces(micro: bigint, places: number): boolean {
  return micro % stepFor(places) === 0n;
}

/** Round half away from zero to the given decimal places. */
export function roundToPlaces(micro: bigint, places: number): bigint {
  const step = stepFor(places);
  const neg = micro < 0n;
  const a = neg ? -micro : micro;
  const r = ((a + step / 2n) / step) * step;
  return neg ? -r : r;
}

/** Display only: fixed decimals with optional digit grouping. Does no accounting. */
export function formatAmount(input: string | bigint, places: number, style: NumberStyle = 'us'): string {
  const micro = roundToPlaces(typeof input === 'bigint' ? input : parseAmount(input), places);
  const neg = micro < 0n;
  const a = neg ? -micro : micro;
  const whole = (a / UNIT).toString();
  const frac = (a % UNIT).toString().padStart(SCALE, '0').slice(0, places);
  const group = style === 'us' ? ',' : style === 'eu' ? '.' : '';
  const dec = style === 'eu' ? ',' : '.';
  const grouped = group ? whole.replace(/\B(?=(\d{3})+(?!\d))/g, group) : whole;
  return `${neg ? '-' : ''}${grouped}${places > 0 ? dec + frac : ''}`;
}

const COMPACT_UNITS: [string, bigint][] = [['K', 10n ** 3n], ['M', 10n ** 6n], ['B', 10n ** 9n], ['T', 10n ** 12n]];

/**
 * Display only: a short form for headline figures. Under 1,000 it is the whole number. From there on it keeps two
 * significant digits and a letter: "1.2K", "12K", "570K", "1.5M", "3B", rounded half away from zero, ".0" dropped.
 * A figure that rounds up to the next unit moves up ("999.7K" is "1M"). The decimal mark follows the number style.
 * Does no accounting.
 */
export function formatCompact(input: string | bigint, style: NumberStyle = 'us'): string {
  const micro = typeof input === 'bigint' ? input : parseAmount(input);
  const a = micro < 0n ? -micro : micro;
  const dec = style === 'eu' ? ',' : '.';
  const whole = roundToPlaces(a, 0) / UNIT;
  if (whole < 1000n) return `${micro < 0n && whole > 0n ? '-' : ''}${whole.toString()}`;
  const unitSize = (at: number) => COMPACT_UNITS[at]![1] * UNIT;
  // How a figure is rounded in a unit: tenths below 10 units, whole units below 100, tens of units from 100 (two significant digits).
  const rounded = (at: number) => {
    const d = unitSize(at);
    const lead = a / d;
    const kind = lead < 10n ? 'tenths' : lead < 100n ? 'ones' : 'tens';
    const step = kind === 'tenths' ? d / 10n : kind === 'ones' ? d : d * 10n;
    return { kind, q: (a + step / 2n) / step, value: ((a + step / 2n) / step) * step, d };
  };
  let i = 0;
  while (i + 1 < COMPACT_UNITS.length && a >= unitSize(i + 1)) i++;
  while (rounded(i).value >= rounded(i).d * 1000n && i + 1 < COMPACT_UNITS.length) i++; // 999.7K reads better as 1M
  const { kind, q } = rounded(i);
  const sign = micro < 0n ? '-' : '';
  const letter = COMPACT_UNITS[i]![0];
  if (kind === 'tenths') return `${sign}${(q / 10n).toString()}${q % 10n === 0n ? '' : dec + (q % 10n).toString()}${letter}`;
  return `${sign}${(kind === 'ones' ? q : q * 10n).toString()}${letter}`;
}

/**
 * Split `total` across `weights` proportionally. Parts are whole multiples of the rounding
 * step for `places`, and they always add up exactly to `total` (largest remainder method).
 */
export function allocate(total: bigint, weights: bigint[], places: number): bigint[] {
  const step = stepFor(places);
  if (total % step !== 0n) throw new MoneyError('Total is not a multiple of the rounding step');
  if (weights.length === 0) throw new MoneyError('Nothing to allocate to');
  if (weights.some((w) => w < 0n)) throw new MoneyError('Weights cannot be negative');
  const sum = weights.reduce((x, y) => x + y, 0n);
  if (sum === 0n) throw new MoneyError('Weights sum to zero');
  const neg = total < 0n;
  const units = (neg ? -total : total) / step;
  const base = weights.map((w) => (units * w) / sum);
  let left = units - base.reduce((x, y) => x + y, 0n);
  const order = weights
    .map((w, i) => ({ i, rem: (units * w) % sum }))
    .sort((p, q) => (q.rem > p.rem ? 1 : q.rem < p.rem ? -1 : p.i - q.i));
  for (const { i } of order) {
    if (left === 0n) break;
    base[i] += 1n;
    left -= 1n;
  }
  return base.map((u) => (neg ? -u : u) * step);
}

/**
 * Divide `numerator` by `denominator` (both exact integers) and round half away from zero to `places` decimals.
 * The result is in internal units. Example: scaleRound(qty * price, 1_000_000n, 2) is a line total.
 */
export function scaleRound(numerator: bigint, denominator: bigint, places: number): bigint {
  if (denominator <= 0n) throw new MoneyError('Denominator must be positive');
  const step = stepFor(places);
  const d = denominator * step;
  const neg = numerator < 0n;
  const a = neg ? -numerator : numerator;
  const q = (2n * a + d) / (2n * d);
  return (neg ? -q : q) * step;
}

/** A percentage written like "8.25" (up to 4 decimals, 0 to 100) as parts per million (82500). */
export function parsePercentToPpm(input: string): bigint {
  const t = typeof input === 'string' ? input.trim() : '';
  if (!/^\d{1,3}(\.\d{1,4})?$/.test(t)) throw new MoneyError(`Invalid percentage: ${JSON.stringify(input)}`);
  const [whole, frac = ''] = t.split('.');
  const ppm = BigInt(whole) * 10_000n + BigInt(frac.padEnd(4, '0'));
  if (ppm > 1_000_000n) throw new MoneyError('A rate cannot be more than 100%');
  return ppm;
}

/** Parts per million back to a trimmed percentage string ("82500" becomes "8.25"). */
export function formatPpmAsPercent(ppm: bigint | number): string {
  const v = typeof ppm === 'bigint' ? ppm : BigInt(ppm);
  const whole = v / 10_000n;
  const frac = (v % 10_000n).toString().padStart(4, '0').replace(/0+$/, '');
  return `${whole}${frac ? '.' + frac : ''}`;
}
