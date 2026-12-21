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

/** The first number of a type's block at the chart's width, for the codes the program proposes: 1000 at width 8 is 10000000 (the blocks are 10000000-19999999, and so on). */
export const scaleStart = (n: number, width: number): number => n * 10 ** (width - MIN_WIDTH);
/** A numeric code made wider by putting zeros after its first two digits: 1010 at width 8 is 10000010, 4990 is 49000090. A code already that wide or wider, or not numeric, is null. */
export function padCode(code: string, width: number): string | null {
  return /^[0-9]+$/.test(code) && code.length <= width ? code.slice(0, 2) + '0'.repeat(width - code.length) + code.slice(2) : null;
}
/** What a 4-digit code the program knows (4990, 1190 ...) is at the chart's width, so it matches the account renumbering gave it. */
export const codeAt = (n: number, width: number): string => padCode(String(n), width) ?? String(n);
