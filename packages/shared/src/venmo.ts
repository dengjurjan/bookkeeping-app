// Venmo's monthly CSV. It has title rows, the opening and closing balance on rows of their own, amounts written "- $12.00", and payments that were
// paid straight from a card or bank and so never passed through the Venmo balance. This turns it into the plain statement the importer reads: every
// payment, plus a funding line for each one paid from outside, so the Venmo account adds up and each funding line can be matched to the card's charge.

export type VenmoStatement = { csv: string; opening: string; closing: string; funded: number; skipped: number };

const BALANCE = 'venmo balance';
/** Comma separated, with quotes, doubled quotes and line breaks inside quotes. */
function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], field = '', quoted = false;
  const t = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < t.length; i++) {
    const c = t[i]!;
    if (quoted) { if (c !== '"') field += c; else if (t[i + 1] === '"') { field += '"'; i++; } else quoted = false; }
    else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && t[i + 1] === '\n') i++; row.push(field); rows.push(row); row = []; field = ''; }
    else field += c;
  }
  if (field !== '' || row.length) rows.push([...row, field]);
  return rows;
}
const cents = (s: string): bigint | null => {
  const m = /^([+-])?\$?(\d+)(?:\.(\d{1,2}))?$/.exec(s.replace(/[\s,]/g, ''));
  if (!m) return null;
  const n = BigInt(m[2]!) * 100n + BigInt((m[3] ?? '').padEnd(2, '0'));
  return m[1] === '-' ? -n : n;
};
const money = (n: bigint) => `${n < 0n ? '-' : ''}${(n < 0n ? -n : n) / 100n}.${String((n < 0n ? -n : n) % 100n).padStart(2, '0')}`;
const cell = (s: string) => `"${s.replaceAll('"', '""')}"`;

/** Null when the text is not a Venmo statement. */
export function readVenmo(text: string): VenmoStatement | null {
  if (!text.includes('Funding Source')) return null;
  const rows = csvRows(text);
  const head = rows.slice(0, 6).findIndex((r) => ['ID', 'Datetime', 'Amount (total)', 'Funding Source', 'Destination', 'Beginning Balance', 'Ending Balance'].every((n) => r.includes(n)));
  if (head < 0) return null;
  const col = Object.fromEntries(rows[head]!.map((n, i) => [n, i]));
  const at = (r: string[], n: string) => (r[col[n]!] ?? '').trim();
  const body = rows.slice(head + 1);
  const balance = (n: string) => { const v = body.map((r) => cents(at(r, n))).find((x) => x !== null); return v === undefined || v === null ? '' : money(v); };
  const out: [string, string, string][] = [];
  let funded = 0, skipped = 0;
  for (const r of body) {
    const date = /^(\d{4}-\d{2}-\d{2})/.exec(at(r, 'Datetime'))?.[1];
    if (!at(r, 'ID') || !date) continue;
    const amount = cents(at(r, 'Amount (total)'));
    // a payment that did not go through moved no money
    if (amount === null || !['complete', 'issued', ''].includes(at(r, 'Status').toLowerCase())) { skipped++; continue; }
    const type = at(r, 'Type');
    // who is on the other side: a payment goes From the payer To the payee; a charge is From the one who asked for it
    const other = at(r, (type === 'Charge') === (amount < 0n) ? 'From' : 'To');
    const description = [type, other, at(r, 'Note').replace(/\s+/g, ' ')].filter(Boolean).join(' · ');
    const source = at(r, 'Funding Source'), destination = at(r, 'Destination');
    if (amount < 0n && source && source.toLowerCase() !== BALANCE) { out.push([date, `Venmo funding from ${source}`, money(-amount)]); funded++; }
    out.push([date, description, money(amount)]);
    // money received that went straight to a bank; a transfer out has no one on the other side and is already the line above
    if (amount > 0n && destination && destination.toLowerCase() !== BALANCE && !source) { out.push([date, `Venmo sent to ${destination}`, money(-amount)]); funded++; }
  }
  const csv = ['Date,Description,Amount', ...out.map(([d, t, a]) => `${d},${cell(t)},${a}`)].join('\n');
  return { csv, opening: balance('Beginning Balance'), closing: balance('Ending Balance'), funded, skipped };
}
