// Account codes: how wide the chart's codes are, and the starting numbers that follow it.
// A chart numbered 1000, 1100 ... is 4 digits wide; after "Renumber accounts" it is 8 wide (1100 becomes 11000000). The codes the program
// proposes for itself (a bank account made from a statement, the allowance account, the opening-balances clearing accounts) start from a
// 4-digit number and are scaled to the chart's width, so a wide chart never gets a narrow code back.
import type { Db } from './db.ts';

export const MIN_WIDTH = 4;
export const MAX_WIDTH = 9;

/** The widest all-digit code in the list, at least 4. Codes with letters, dots or dashes do not count. */
export function widthOfCodes(codes: Iterable<string>): number {
  let w = MIN_WIDTH;
  for (const c of codes) if (/^[0-9]+$/.test(c) && c.length <= MAX_WIDTH && c.length > w) w = c.length;
  return w;
}
export const chartWidth = (db: Db): number => widthOfCodes((db.prepare('SELECT code FROM accounts').all() as { code: string }[]).map((r) => r.code));

/** A 4-digit starting number written at the chart's width: 4900 at width 8 is 49000000. */
export const scaleStart = (n: number, width: number): number => n * 10 ** (width - MIN_WIDTH);
/** The code of a 4-digit number at the chart's width, as text. */
export const codeAt = (n: number, width: number): string => String(scaleStart(n, width));
/** Pads a numeric code on the right with zeros up to the width (1100 to 11000000); anything else, or a code already that wide or wider, is null. */
export function padCode(code: string, width: number): string | null {
  return /^[0-9]+$/.test(code) && code.length <= width ? code.padEnd(width, '0') : null;
}
