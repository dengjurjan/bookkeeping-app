// Reading an OFX (or QFX) bank file: the structured statement most banks offer next to CSV. No database here, so every rule can be tested alone.
// Both flavours are read, the old SGML one (tags without closing tags) and XML. Nothing is guessed: a date or an amount that cannot be read is named,
// an account kind or file this reader does not handle (investments, several accounts in one file) is refused in plain words.
// What this module cannot know is whether the whole reading was right; as for every statement, opening + lines = closing decides that in bank.ts.
import { parseMoney } from '../../shared/src/statement-cells.ts';

export class OfxProblem extends Error {}

export type OfxLine = { date: string; description: string; amount: bigint; fitId: string | null; raw: string };
export type OfxStatement = {
  kind: 'bank' | 'card';
  currency: string | null;
  lines: OfxLine[];
  ignoredRows: number;
  periodFrom: string;
  periodTo: string;
  /** The ledger balance and the day it is for, in the account's own terms: money held is plus, money owed on a card is minus. */
  closing: { amount: bigint; asOf: string } | null;
};

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s: string) => s.replace(/&(amp|lt|gt|quot|apos);/g, (_m, e: string) => ENTITIES[e]!).replace(/&#(\d{1,5});/g, (_m, n: string) => String.fromCharCode(Number(n)));
const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();

/** An OFX date: YYYYMMDD, optionally followed by a time and a time zone, which are ignored. */
function ofxDate(raw: string): string {
  const m = raw.trim().match(/^(\d{4})(\d{2})(\d{2})(?:\d{0,9}(?:\.\d+)?)?(?:\[[^\]]*\])?$/);
  if (!m) throw new OfxProblem(`has a date that is not an OFX date: ${JSON.stringify(raw)}`);
  const iso = `${m[1]}-${m[2]}-${m[3]}`;
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso) throw new OfxProblem(`has a date that is not a real day: ${JSON.stringify(raw)}`);
  return iso;
}

/** An OFX amount: a plus or minus, digits and one decimal mark (a point, or a comma in some files). */
function ofxAmount(raw: string): bigint {
  const t = raw.trim().replace(/\s/g, '');
  const s = /^[+-]?[\d.]*,\d{1,6}$/.test(t) && !t.includes('.') ? t.replace(',', '.') : t;
  try { return parseMoney(s, 'plain'); } catch { throw new OfxProblem(`has an amount that is not a number: ${JSON.stringify(raw)}`); }
}

export function readOfx(text: string): OfxStatement {
  const start = text.search(/<OFX[\s>]/i);
  if (start < 0) throw new OfxProblem('This is not an OFX file. An OFX file has an <OFX> section; export the statement from your bank as OFX or QFX.');
  const body = text.slice(start);
  if (/<INVSTMTRS|<INVSTMTMSGSRSV1/i.test(body)) throw new OfxProblem('This is an investment account file. Only bank and credit card statements can be imported.');
  const accounts = (body.match(/<(STMTRS|CCSTMTRS)>/gi) ?? []).length;
  if (accounts > 1) throw new OfxProblem('This file holds more than one account. Export one account at a time.');
  if (accounts === 0) throw new OfxProblem('No bank or credit card statement was found in this OFX file.');
  const kind: 'bank' | 'card' = /<CCSTMTRS>/i.test(body) ? 'card' : 'bank';

  type Trn = Partial<Record<'DTPOSTED' | 'TRNAMT' | 'FITID' | 'NAME' | 'MEMO' | 'PAYEE', string>>;
  const trns: Trn[] = [];
  let cur: Trn | null = null;
  let inLedger = false;
  let currency: string | null = null;
  let dtStart: string | null = null;
  let dtEnd: string | null = null;
  let balAmt: string | null = null;
  let balAsOf: string | null = null;
  for (const m of body.matchAll(/<(\/?)([A-Za-z0-9_.]+)>([^<]*)/g)) {
    const closing = m[1] === '/';
    const tag = m[2]!.toUpperCase();
    const value = decode(m[3]!.trim());
    if (tag === 'STMTTRN') { if (closing) { if (cur) trns.push(cur); cur = null; } else { if (cur) trns.push(cur); cur = {}; } continue; }
    if (tag === 'LEDGERBAL') { inLedger = !closing; continue; }
    if (closing || value === '') continue;
    if (cur) { if (tag === 'DTPOSTED' || tag === 'TRNAMT' || tag === 'FITID' || tag === 'NAME' || tag === 'MEMO' || tag === 'PAYEE') cur[tag] = value; continue; }
    if (inLedger) { if (tag === 'BALAMT') balAmt = value; else if (tag === 'DTASOF') balAsOf = value; continue; }
    if (tag === 'CURDEF') currency = value.toUpperCase();
    else if (tag === 'DTSTART') dtStart = value;
    else if (tag === 'DTEND') dtEnd = value;
  }
  if (cur) trns.push(cur);

  const lines: OfxLine[] = [];
  let ignored = 0;
  trns.forEach((t, i) => {
    const where = `Transaction ${i + 1}${t.NAME ? ` (${clean(t.NAME).slice(0, 40)})` : ''}`;
    if (t.DTPOSTED === undefined || t.TRNAMT === undefined) throw new OfxProblem(`${where} has no ${t.DTPOSTED === undefined ? 'date' : 'amount'}.`);
    let date: string; let amount: bigint;
    try { date = ofxDate(t.DTPOSTED); } catch (e) { throw new OfxProblem(`${where} ${(e as Error).message}`); }
    try { amount = ofxAmount(t.TRNAMT); } catch (e) { throw new OfxProblem(`${where} ${(e as Error).message}`); }
    if (amount === 0n) { ignored++; return; }
    const parts = [t.NAME ?? t.PAYEE ?? '', t.MEMO ?? ''].map(clean).filter(Boolean);
    const description = (parts[0] === parts[1] ? parts.slice(0, 1) : parts).join(' ').slice(0, 300) || '(no description)';
    lines.push({ date, description, amount, fitId: t.FITID ?? null, raw: `${t.DTPOSTED} ${t.TRNAMT} ${description}`.slice(0, 200) });
  });
  if (!lines.length) throw new OfxProblem('No transactions were found in this OFX file.');

  const dates = lines.map((l) => l.date).sort();
  let from = dates[0]!; let to = dates[dates.length - 1]!;
  try { if (dtStart && ofxDate(dtStart) < from) from = ofxDate(dtStart); } catch (e) { throw new OfxProblem(`The statement start ${(e as Error).message}`); }
  try { if (dtEnd && ofxDate(dtEnd) > to) to = ofxDate(dtEnd); } catch (e) { throw new OfxProblem(`The statement end ${(e as Error).message}`); }
  let closing: OfxStatement['closing'] = null;
  if (balAmt !== null && balAsOf !== null) {
    try { closing = { amount: ofxAmount(balAmt), asOf: ofxDate(balAsOf) }; } catch (e) { throw new OfxProblem(`The ledger balance ${(e as Error).message}`); }
  }
  return { kind, currency, lines, ignoredRows: ignored, periodFrom: from, periodTo: to, closing };
}
