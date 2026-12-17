// The arithmetic of sales documents (invoices and credit memos). Pure and exact: no database, no floating point.
// The engine is the only caller that decides anything; the screen shows what the engine returns.
import { allocate, scaleRound } from './money.ts';

export type TaxMethod = 'line' | 'document';
export type DocLineInput = { quantity: bigint; unitPrice: bigint; taxRateId: string | null; ratePpm: bigint; /** parts per million taken off the line (0 to 1,000,000); none when left out */ discountPpm?: bigint };
export type DocLineResult = { net: bigint; tax: bigint };
export type DocTotals = { lines: DocLineResult[]; subtotal: bigint; taxTotal: bigint; total: bigint };

/**
 * line net  = quantity x unit price x (1 - discount), rounded once to the company's decimal places
 * tax       = 'line': each line's tax is rounded on its own
 *             'document': tax is worked out once per tax rate on the sum of that rate's lines, rounded once,
 *                         then shared back to the lines so the parts always add up to the whole
 */
export function computeDocument(inputs: DocLineInput[], places: number, method: TaxMethod): DocTotals {
  const nets = inputs.map((l) => scaleRound(l.quantity * l.unitPrice * (1_000_000n - (l.discountPpm ?? 0n)), 1_000_000_000_000n, places));
  const taxes: bigint[] = inputs.map(() => 0n);

  if (method === 'line') {
    inputs.forEach((l, i) => { taxes[i] = l.taxRateId ? scaleRound(nets[i] * l.ratePpm, 1_000_000n, places) : 0n; });
  } else {
    const groups = new Map<string, number[]>();
    inputs.forEach((l, i) => { if (l.taxRateId) groups.set(l.taxRateId, [...(groups.get(l.taxRateId) ?? []), i]); });
    for (const idx of groups.values()) {
      const groupNet = idx.reduce((a, i) => a + nets[i], 0n);
      const groupTax = scaleRound(groupNet * inputs[idx[0]].ratePpm, 1_000_000n, places);
      if (groupTax === 0n || groupNet === 0n) continue;
      const parts = allocate(groupTax, idx.map((i) => nets[i]), places);
      idx.forEach((i, k) => { taxes[i] = parts[k]; });
    }
  }
  const subtotal = nets.reduce((a, b) => a + b, 0n);
  const taxTotal = taxes.reduce((a, b) => a + b, 0n);
  return { lines: nets.map((net, i) => ({ net, tax: taxes[i] })), subtotal, taxTotal, total: subtotal + taxTotal };
}

/** Whole days from one ISO date to another (b minus a). */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86_400_000);
}

/** An ISO date plus a number of days, as an ISO date. */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(date + 'T00:00:00Z') + days * 86_400_000).toISOString().slice(0, 10);
}

/** Document numbers show as a prefix plus at least four digits: INV-0042. */
export function formatDocNumber(prefix: string, n: number | null): string {
  return n === null ? 'Draft' : `${prefix}${String(n).padStart(4, '0')}`;
}
