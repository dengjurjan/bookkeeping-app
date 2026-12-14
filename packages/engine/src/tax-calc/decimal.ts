// Exact decimal arithmetic that behaves like Python's `decimal.Decimal` with its default context (28 significant digits, round half
// even), because the tax calculation is ported from taxapp (Python) and must give the same amounts, and the same explanation text,
// as the original. A value is a whole number (`coef`, any size) times ten to the power `exp`.
//
// Only what the tax calculation needs is here. Floating point is never used for money: a JavaScript number is accepted only when it is a
// whole number, and a fraction must arrive as text ("0.9235"), exactly as taxapp does with `D(str(x))`.

const PREC = 28;
const TEN = 10n;
const pow10 = (n: number): bigint => TEN ** BigInt(n);
const digits = (n: bigint): number => (n === 0n ? 1 : (n < 0n ? -n : n).toString().length);

export type Rounding = 'half_even' | 'half_up' | 'ceiling';

/** Divide a / b (b > 0) to a whole number by the rule. */
function divRound(a: bigint, b: bigint, mode: Rounding): bigint {
  let q = a / b;
  const r = a % b;
  if (r === 0n) return q;
  const neg = a < 0n;
  const twice = (r < 0n ? -r : r) * 2n;
  const up = neg ? q - 1n : q + 1n; // away from zero
  if (mode === 'ceiling') return neg ? q : q + 1n;
  if (twice > b) return up;
  if (twice < b) return q;
  if (mode === 'half_up') return up;
  return q % 2n === 0n ? q : up; // half even
}

export class Dec {
  readonly coef: bigint;
  readonly exp: number;
  constructor(coef: bigint, exp: number) { this.coef = coef; this.exp = exp; }

  /** Rounded to 28 significant digits like a Python context operation. */
  private static fit(coef: bigint, exp: number): Dec {
    const n = digits(coef);
    if (n <= PREC) return new Dec(coef, exp);
    const drop = n - PREC;
    let c = divRound(coef, pow10(drop), 'half_even');
    let e = exp + drop;
    if (digits(c) > PREC) { c = divRound(c, TEN, 'half_even'); e += 1; }
    return new Dec(c, e);
  }

  static of(x: Dec | number | bigint | string): Dec {
    if (x instanceof Dec) return x;
    if (typeof x === 'bigint') return new Dec(x, 0);
    if (typeof x === 'number') {
      if (!Number.isInteger(x)) throw new Error(`A fraction must be given as text, not a number: ${x}`);
      return new Dec(BigInt(x), 0);
    }
    const m = /^\s*([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?\s*$/.exec(x);
    if (!m || (m[2] === '' && (m[3] ?? '') === '')) throw new Error(`Not a number: ${x}`);
    const frac = m[3] ?? '';
    const coef = BigInt((m[2] || '0') + frac) * (m[1] === '-' ? -1n : 1n);
    return new Dec(coef, Number(m[4] ?? 0) - frac.length); // exact: no rounding on construction, as in Python
  }

  add(o: Dec): Dec { const e = Math.min(this.exp, o.exp); return Dec.fit(this.coef * pow10(this.exp - e) + o.coef * pow10(o.exp - e), e); }
  sub(o: Dec): Dec { return this.add(o.neg()); }
  mul(o: Dec): Dec { return Dec.fit(this.coef * o.coef, this.exp + o.exp); }
  neg(): Dec { return new Dec(-this.coef, this.exp); }
  /** Division to 28 digits, half even; an exact quotient keeps the ideal exponent (exp a - exp b), as Python does. */
  div(o: Dec): Dec {
    if (o.coef === 0n) throw new Error('Division by zero');
    const ideal = this.exp - o.exp;
    if (this.coef === 0n) return new Dec(0n, ideal);
    let sign = 1n;
    let a = this.coef, b = o.coef;
    if (a < 0n) { a = -a; sign = -sign; }
    if (b < 0n) { b = -b; sign = -sign; }
    // scale the numerator so the quotient carries at least PREC+1 digits, then round
    const shift = Math.max(0, PREC + 1 + digits(b) - digits(a));
    const q = (a * pow10(shift)) / b;
    const exact = (a * pow10(shift)) % b === 0n;
    let exp = ideal - shift;
    if (exact) {
      let c = q;
      while (exp < ideal && c % TEN === 0n) { c /= TEN; exp += 1; }
      return Dec.fit(c * sign, exp);
    }
    // inexact: keep a sticky digit so rounding to PREC digits sees the remainder
    const qs = q * TEN + 1n;
    return Dec.fit(qs * sign, exp - 1);
  }

  cmp(o: Dec): number {
    const e = Math.min(this.exp, o.exp);
    const a = this.coef * pow10(this.exp - e), b = o.coef * pow10(o.exp - e);
    return a < b ? -1 : a > b ? 1 : 0;
  }
  lt(o: Dec) { return this.cmp(o) < 0; }
  le(o: Dec) { return this.cmp(o) <= 0; }
  gt(o: Dec) { return this.cmp(o) > 0; }
  ge(o: Dec) { return this.cmp(o) >= 0; }
  eq(o: Dec) { return this.cmp(o) === 0; }
  isZero() { return this.coef === 0n; }
  sign() { return this.coef < 0n ? -1 : this.coef > 0n ? 1 : 0; }

  /** Python's `quantize(Decimal(10) ** -places, rounding=...)`: the same value with exactly `places` decimals. */
  quantize(places: number, mode: Rounding): Dec {
    const e = -places;
    if (this.exp >= e) return new Dec(this.coef * pow10(this.exp - e), e);
    return new Dec(divRound(this.coef, pow10(e - this.exp), mode), e);
  }
  /** Python's `//` on Decimals: the whole part of the quotient, truncated toward zero. */
  floorDiv(o: Dec): Dec {
    if (o.coef === 0n) throw new Error('Division by zero');
    const e = Math.min(this.exp, o.exp);
    return new Dec((this.coef * pow10(this.exp - e)) / (o.coef * pow10(o.exp - e)), 0); // exact, truncated toward zero
  }
  truncate(): Dec {
    if (this.exp >= 0) return new Dec(this.coef * pow10(this.exp), 0);
    const p = pow10(-this.exp);
    return new Dec(this.coef / p, 0);
  }
  /** Python's `to_integral_value(rounding=ROUND_CEILING)`. */
  ceil(): Dec {
    if (this.exp >= 0) return this;
    return new Dec(divRound(this.coef, pow10(-this.exp), 'ceiling'), 0);
  }
  /** Python's `int(x)` (truncates toward zero). */
  toInt(): number { return Number(this.truncate().coef); }

  /** Python's `str(Decimal)`. */
  toString(): string {
    const neg = this.coef < 0n;
    const ds = (neg ? -this.coef : this.coef).toString();
    const adj = this.exp + ds.length - 1;
    let out: string;
    if (this.exp <= 0 && adj >= -6) {
      if (this.exp === 0) out = ds;
      else {
        const pad = ds.padStart(-this.exp + 1, '0');
        out = pad.slice(0, pad.length + this.exp) + '.' + pad.slice(pad.length + this.exp);
      }
    } else {
      const m = ds.length > 1 ? ds[0] + '.' + ds.slice(1) : ds;
      out = m + (adj === 0 ? '' : 'E' + (adj > 0 ? '+' : '') + adj);
    }
    return (neg ? '-' : '') + out;
  }
  /** Python's `format(x, '.Nf')` (rounds half even). */
  toFixed(places: number): string {
    const q = this.quantize(places, 'half_even');
    const neg = this.coef < 0n; // Python keeps the sign of a value that rounds to zero
    const ds = (q.coef < 0n ? -q.coef : q.coef).toString().padStart(places + 1, '0');
    const body = places === 0 ? ds : ds.slice(0, ds.length - places) + '.' + ds.slice(ds.length - places);
    return (neg ? '-' : '') + body;
  }
  /** `format(x, 'f')`: plain notation, no rounding. */
  toPlain(): string {
    if (this.exp >= 0) return (this.coef * pow10(this.exp)).toString();
    const neg = this.coef < 0n;
    const ds = (neg ? -this.coef : this.coef).toString().padStart(-this.exp + 1, '0');
    return (neg ? '-' : '') + ds.slice(0, ds.length + this.exp) + '.' + ds.slice(ds.length + this.exp);
  }
}

export const D = (x: Dec | number | bigint | string): Dec => Dec.of(x);
/** Python's `max`/`min` on two values: the first stays unless the second is strictly better. */
export const max2 = (a: Dec, b: Dec): Dec => (b.gt(a) ? b : a);
export const min2 = (a: Dec, b: Dec): Dec => (b.lt(a) ? b : a);
export const sumD = (xs: Dec[], start: Dec = D(0)): Dec => xs.reduce((t, x) => t.add(x), start);
/** Whole dollars, halves rounded up (taxapp's `r0`). */
export const r0 = (x: Dec | number | string): Dec => D(x).quantize(0, 'half_up');
