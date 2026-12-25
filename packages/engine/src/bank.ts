// Bank and card statements (M10a). Same principles as the other modules (PLAN.md section 12): the engine checks everything first and says why
// in plain language, the database refuses the same things on its own (bank-schema.ts), and the health check proves the result.
//
// The one rule that makes a wrong reading impossible to save: a statement must add up. Opening balance + every line = closing balance, to
// the cent, or nothing is stored. It does not matter what read the file (a CSV mapping now, a PDF and a language model later): they all
// end here, so a misread digit, a flipped sign or a lost row is refused with the exact difference, never saved.
import { addModelHints, type StatementHints, readHints, rankAccounts, suggestedAccountName } from './bank-detect.ts';
import { askAboutStatement, readFileTextAsync } from './bill-scan.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { ZodType } from 'zod';
import type { Db } from './db.ts';
import { ApiError } from './errors.ts';
import { parseCsv } from './dataio.ts';
import { readOfx, OfxProblem, type OfxStatement } from './bank-ofx.ts';
import { extractPdfTable, extractPdfTableAsync, PdfProblem, type PdfTable } from './pdf-text.ts';
import { detectDelimiter, normalizeDescription, orderAndCheck, parseMoney, readTable, show, type Issue, type ReadLine } from './bank-read.ts';
import { suggest, type Candidate, type SuggestRule, type Twin } from './bank-suggest.ts';
import { askModel, askModelLive, type AiOutcome, type AiRoute } from './ai-suggest.ts';
import { bankRuleInput, bankRuleOrderInput, parseAmount, bankApplyInput, bankTwiceFixInput, bankProposeInput, bankCodeInput, bankPdfInput, bankIgnoreInput, bankMatchInput, bankStatementInput, isWithinPlaces, toCanonical, type BankStatementInput, type BankMapping } from '../../shared/src/index.ts';

type Row = Record<string, any>;
type Perm = 'read' | 'bank.write';

export type BankCtx = {
  db: Db;
  tx: <T>(fn: () => T) => T;
  validate: <T>(schema: ZodType<T>, input: unknown) => T;
  log: (table: string, recordId: string, action: string, detail: unknown) => void;
  actor: () => string;
  requirePerm: (p: Perm) => void;
  now: () => string;
  getSettings: () => Row;
  /** Who may be asked about bank lines right now (read at every search), and whether Apple's on-device model may read statements. */
  aiRoute: () => AiRoute;
  appleAllowed: () => boolean;
  /** The same functions a person's click uses. Entries made from bank lines go through them, so they get the same rules and safeguards. */
  ops: () => { createDraft: (i: unknown) => { id: string }; deleteDraft: (id: string) => unknown; reverseEntry: (id: string) => unknown; createAccount: (i: unknown) => { id: string; code: string; name: string } };
};

const refuse = (status: number, code: string, message: string, issues: Issue[] = []) => new ApiError(status, code, message, issues);
export const MAX_STATEMENT_LINES = 20000;
/** What an OFX file's amounts are read with: plain numbers, a point as the decimal mark. */
const OFX_MAPPING: BankMapping = { skipRows: 0, dateColumn: 0, dateFormat: 'ymd', descriptionColumns: [1], amount: { kind: 'signed', column: 2, positiveIs: 'in' }, balanceColumn: null, numberStyle: 'plain' };
const PREVIEW_LINES = 500;

export function createBank(ctx: BankCtx) {
  const { db, tx, requirePerm } = ctx;
  const places = () => Number(ctx.getSettings().amountDecimals);
  const num = (v: unknown) => BigInt(String(v));
  const str = (v: unknown) => (v === null || v === undefined ? null : toCanonical(num(v)));

  // ================================================================= reading and checking (nothing is saved)
  function accountFor(id: string) {
    const a = db.prepare('SELECT id, code, name, type, archived FROM accounts WHERE id = ?').get(id) as Row | undefined;
    const bad = (m: string) => refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'accountId', message: m }]);
    if (!a) throw bad('That account does not exist');
    if (a.archived === 1) throw bad('That account is archived');
    if (a.type !== 'asset' && a.type !== 'liability') throw bad('Statements belong to a bank, cash or card account (an asset or a liability)');
    const st = ctx.getSettings();
    if ([st.receivablesAccountId, st.depositsAccountId, st.payablesAccountId, st.prepaymentsAccountId].includes(a.id))
      throw bad(`${a.code} ${a.name} is kept by sales and purchase documents, not by a statement`);
    return { id: a.id as string, code: a.code as string, name: a.name as string, type: a.type as string, side: (a.type === 'asset' ? 1 : -1) as 1 | -1 };
  }

  type Analysis = {
    ok: boolean;
    issues: Issue[];
    notes: string[];
    input: BankStatementInput;
    account: ReturnType<typeof accountFor>;
    delimiter: ',' | ';' | '\t';
    sha256: string;
    fileBytes: Buffer;
    ignoredRows: number;
    lines: (ReadLine & { fingerprint: string; duplicate: boolean })[];
    opening: bigint | null;
    closing: bigint | null;
    periodFrom: string | null;
    periodTo: string | null;
    skippedAmount: bigint;
    previous: { closing: bigint; periodTo: string } | null;
  };

  const decodePdf = (b64: string): Buffer => {
    if (!/^[A-Za-z0-9+/=\s]+$/.test(b64)) throw refuse(422, 'bad_pdf', 'The PDF was not sent correctly.', [{ path: 'pdfBase64', message: 'The PDF was not sent correctly.' }]);
    const b = Buffer.from(b64, 'base64');
    if (b.length > 10 * 1024 * 1024) throw refuse(422, 'bad_pdf', 'The file is larger than 10 MB.', [{ path: 'pdfBase64', message: 'The file is larger than 10 MB.' }]);
    return b;
  };
  /** The table of cells a PDF's text makes. The reading runs in its own process with limits; a problem is told in plain words. */
  // A PDF read ahead of the call that needs it (see readPdfAhead) waits here for two minutes, found by the file's fingerprint, so the preview and the
  // import that follows do not read it again. Without one, the call below reads the file itself, holding the engine still: only a direct caller does.
  const ahead = new Map<string, { at: number; table: PdfTable }>();
  const AHEAD_KEEP_MS = 120_000;
  const sweepAhead = () => { const t = Date.now(); for (const [k, v] of ahead) if (t - v.at > AHEAD_KEEP_MS) ahead.delete(k); while (ahead.size > 8) ahead.delete(ahead.keys().next().value as string); };
  const readPdf = (bytes: Buffer): PdfTable => {
    sweepAhead();
    const kept = ahead.get(createHash('sha256').update(bytes).digest('hex'));
    if (kept) return kept.table;
    try { return extractPdfTable(bytes); } catch (e) {
      if (e instanceof PdfProblem) throw refuse(422, 'bad_pdf', e.message, [{ path: 'pdfBase64', message: e.message }]);
      throw e;
    }
  };
  /**
   * For the routes that take a PDF: the permission is checked and the file decoded now (while the signed-in person is known), and the PDF to read is
   * returned with the person it counts against. Null when the request carries no PDF. The reading itself is readPdfAhead, awaited without holding the engine still.
   */
  function pdfToRead(input: unknown): { bytes: Buffer; owner: string } | null {
    requirePerm('bank.write');
    const b = (input && typeof input === 'object' ? (input as { pdfBase64?: unknown }).pdfBase64 : undefined);
    return typeof b === 'string' ? { bytes: decodePdf(b), owner: ctx.actor() } : null;
  }
  /** Reads a PDF in its worker (or by text recognition) and keeps the table for the call that follows. Needs no signed-in person: it only reads these bytes. */
  async function readPdfAhead(job: { bytes: Buffer; owner: string }): Promise<void> {
    sweepAhead();
    const key = createHash('sha256').update(job.bytes).digest('hex');
    if (ahead.has(key)) return;
    try { ahead.set(key, { at: Date.now(), table: await extractPdfTableAsync(job.bytes, job.owner) }); } catch (e) {
      if (e instanceof PdfProblem) throw refuse(422, 'bad_pdf', e.message, [{ path: 'pdfBase64', message: e.message }]);
      throw e;
    }
  }
  /** Shows what a PDF's text looks like as a table, so the person can say which column is which. Saves nothing. */
  function readPdfTable(input: unknown) {
    requirePerm('bank.write');
    const v = ctx.validate(bankPdfInput, input);
    const bytes = decodePdf(v.pdfBase64);
    const t = readPdf(bytes);
    const MAX = 400;
    return {
      rows: t.rows.slice(0, MAX), rowCount: t.rows.length, columns: Math.max(0, ...t.rows.map((r) => r.length)), sha256: createHash('sha256').update(bytes).digest('hex'),
      mode: t.mode, mapping: t.mapping, hints: t.hints, notes: t.notes,
    };
  }

  /**
   * What is this statement and which account does it belong to? Reads the file's own words (its text, or a few lines of a CSV) for card or
   * bank, the institution and the last four digits, and offers the accounts it could be, best first. Saves nothing and decides nothing.
   */
  function detectStatement(input: unknown) { // permission and reading are done now, while the signed-in person is known; only the model's answer is awaited
    requirePerm('bank.write');
    const v = (input ?? {}) as { filename?: unknown; csv?: unknown; ofx?: unknown; pdfBase64?: unknown };
    const filename = typeof v.filename === 'string' ? v.filename.slice(0, 200) : '';
    // The file is read without holding the engine still (see helpers.ts); everything after that only looks things up, so nothing needs the signed-in person again.
    const finish = (text: string) => {
      const rules = readHints(text, filename);
      const st = ctx.getSettings();
      const control = new Set([st.receivablesAccountId, st.depositsAccountId, st.payablesAccountId, st.prepaymentsAccountId]);
      const accounts = (db.prepare("SELECT id, code, name, type, cash_flow FROM accounts WHERE archived = 0 AND type IN ('asset', 'liability') ORDER BY code").all() as Row[])
        .filter((a) => !control.has(a.id)).map((a) => ({ id: a.id as string, code: a.code as string, name: a.name as string, type: a.type as string, cashFlow: (a.cash_flow ?? null) as string | null }));
      // every other bank, cash, card or loan account stays choosable: a statement can be read as the wrong kind, and a person may know better
      const answer = (hints: StatementHints) => { const candidates = rankAccounts(hints, accounts); const taken = new Set(candidates.map((c) => c.id)); return ({ ...hints, candidates, others: accounts.filter((a) => !taken.has(a.id)).map((a) => ({ id: a.id, code: a.code, name: a.name, type: a.type })), suggestedName: suggestedAccountName(hints), suggestedType: hints.kind === 'card' ? 'liability' : 'asset' }); };
      // the rules missed the bank or the digits: ask the on-device model, and keep only what the statement's own words confirm
      if (!text || (rules.institution && rules.last4)) return Promise.resolve(answer(rules));
      return askAboutStatement(ctx.appleAllowed(), text.slice(0, 3200)).then((m) => answer(addModelHints(rules, m, text, filename)), () => answer(rules));
    };
    if (typeof v.pdfBase64 === 'string') {
      const bytes = decodePdf(v.pdfBase64);
      return readFileTextAsync(bytes, 'pdf', ctx.actor()).then((r) => finish(r.text), (e) => {
        if (e instanceof PdfProblem) throw refuse(422, 'bad_pdf', e.message, [{ path: 'pdfBase64', message: e.message }]);
        if (e instanceof ApiError) throw e; // too busy right now
        return finish(''); // no text layer and no recognition on this computer: the file name alone is used
      });
    }
    if (typeof v.csv === 'string') return Promise.resolve(finish(v.csv.slice(0, 6000)));
    if (typeof v.ofx === 'string') return Promise.resolve(finish(v.ofx.slice(0, 6000)));
    throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'csv', message: 'Send the file as csv or pdfBase64' }]);
  }

  function analyze(raw: unknown): Analysis {
    const input = ctx.validate(bankStatementInput, raw);
    const account = accountFor(input.accountId);
    const side = BigInt(account.side);
    const issues: Issue[] = [];
    const notes: string[] = [];
    const pdfBytes = input.pdfBase64 !== undefined ? decodePdf(input.pdfBase64) : null;
    const fileBytes = pdfBytes ?? Buffer.from(input.ofx ?? input.csv!, 'utf8');
    const sha256 = createHash('sha256').update(fileBytes).digest('hex');
    const done = (p: Partial<Analysis>): Analysis => ({
      ok: issues.length === 0, issues, notes, input, account, delimiter: ',', sha256, fileBytes, ignoredRows: 0, lines: [], opening: null, closing: null,
      periodFrom: null, periodTo: null, skippedAmount: 0n, previous: null, ...p,
    });

    const before = db.prepare('SELECT created_at, filename FROM bank_statements WHERE account_id = ? AND sha256 = ?').get(account.id, sha256) as Row | undefined;
    if (before) issues.push({ path: 'file', message: `This exact file was already imported as “${before.filename}” on ${String(before.created_at).slice(0, 10)}.` });

    // an OFX file says itself what each part is; a CSV or a PDF goes through the person's (or the engine's) column mapping
    let ofx: OfxStatement | null = null;
    if (input.ofx !== undefined) {
      try { ofx = readOfx(input.ofx); } catch (e) {
        if (e instanceof OfxProblem) { issues.push({ path: 'file', message: e.message }); return done({}); }
        throw e;
      }
      const st = ctx.getSettings();
      if (ofx.kind === 'card' && account.type === 'asset') issues.push({ path: 'accountId', message: `This file is a credit card statement, but ${account.code} ${account.name} is a bank or cash account (an asset). Choose a credit card account.` });
      if (ofx.kind === 'bank' && account.type === 'liability') issues.push({ path: 'accountId', message: `This file is a bank account statement, but ${account.code} ${account.name} is a card or loan account (a liability). Choose a bank account, or use a card statement.` });
      if (ofx.currency && st.currency && ofx.currency !== st.currency) issues.push({ path: 'file', message: `This file is in ${ofx.currency}, but this company keeps its books in ${st.currency}.` });
    }
    const delimiter = input.delimiter ?? (pdfBytes || ofx ? ',' : detectDelimiter(input.csv!));
    const pdf = pdfBytes ? readPdf(pdfBytes) : null;
    const rows = ofx ? [] : pdf ? pdf.rows : parseCsv(input.csv!, delimiter);
    // when the PDF was read as lines the rows have one fixed shape, so the mapping is the engine's, not the browser's
    const mapping = pdf?.mapping ?? input.mapping ?? OFX_MAPPING;
    if (pdf) notes.push(...pdf.notes);
    const read = ofx
      ? { lines: ofx.lines.map((l) => ({ seq: 0, date: l.date, description: l.description, amount: l.amount, balance: null, raw: l.raw })) as ReadLine[], ignoredRows: ofx.ignoredRows, issues: [] as Issue[] }
      : readTable(rows, mapping, { lenient: pdf !== null });
    issues.push(...read.issues);
    if (read.issues.length || (ofx && issues.length)) return done({ delimiter, ignoredRows: read.ignoredRows });
    if (!read.lines.length && pdf) { issues.push({ path: 'file', message: 'No transactions were found in this PDF. It may not be a bank or card statement (a payment advice, receipt or invoice, for example), or its layout is not one this program can read yet. A CSV download from your bank always works.' }); return done({ delimiter, ignoredRows: read.ignoredRows }); }
    if (!read.lines.length) { issues.push({ path: 'file', message: 'No transactions were found with this mapping. Check which rows to skip and which columns hold the date and the amount.' }); return done({ delimiter, ignoredRows: read.ignoredRows }); }

    // order, and the running balance if the file has one
    const ordered = orderAndCheck(read.lines, account.side);
    if (ordered.note) notes.push(ordered.note);
    const shown = (v: bigint) => show(v * side);
    for (const b of ordered.breaks.slice(0, 3)) {
      const l = ordered.lines[b.index]!;
      issues.push({ path: `row ${l.seq}`, message: `The balance does not follow: after ${l.date} “${l.description}” (${show(l.amount)}) it should be ${shown(b.expected)} but the file says ${shown(b.actual)}. Row: ${l.raw}` });
    }
    if (ordered.breaks.length > 3) issues.push({ path: 'file', message: `${ordered.breaks.length - 3} more rows break the running balance.` });
    const lines = ordered.lines;
    if (lines.length > MAX_STATEMENT_LINES) issues.push({ path: 'file', message: `A statement can have at most ${MAX_STATEMENT_LINES} lines.` });

    // amounts must fit the company's decimals, or no entry could ever be made from them
    const p = places();
    const tooFine = lines.find((l) => !isWithinPlaces(l.amount < 0n ? -l.amount : l.amount, p));
    if (tooFine) issues.push({ path: `row ${tooFine.seq}`, message: `${show(tooFine.amount)} has more decimal places than this company uses (${p}). Row: ${tooFine.raw}` });

    // opening and closing: what the person says, what the file's running balance says; they must agree
    const parseBal = (label: string, s: string | null | undefined): bigint | null => {
      if (s === null || s === undefined || s.trim() === '') return null;
      try { return parseMoney(s, mapping.numberStyle) * side; } catch (e) { issues.push({ path: label, message: `The ${label} balance ${(e as Error).message}` }); return null; }
    };
    const userOpen = parseBal('opening', input.openingBalance);
    const userClose = parseBal('closing', input.closingBalance);
    const hasBalance = lines.every((l) => l.balance !== null);
    const fileOpen = hasBalance ? lines[0]!.balance! - lines[0]!.amount : null;
    const fileClose = hasBalance ? lines[lines.length - 1]!.balance! : null;
    if (userOpen !== null && fileOpen !== null && userOpen !== fileOpen) issues.push({ path: 'opening', message: `The opening balance you entered (${shown(userOpen)}) is not the one the file's running balance implies (${shown(fileOpen)}).` });
    if (userClose !== null && fileClose !== null && userClose !== fileClose) issues.push({ path: 'closing', message: `The closing balance you entered (${shown(userClose)}) is not the last balance in the file (${shown(fileClose)}).` });
    // a file read with the opposite balance sign is internally consistent whichever way it is read, so only the person's own figure can confirm it
    if (ordered.flipped && userClose === null)
      issues.push({ path: 'closing', message: 'The balances in this file run the opposite way to what this account type suggests, and a mirror-image reading adds up just as well. Enter the closing balance exactly as printed on the statement to confirm which way it is.' });
    // a PDF states its own opening and closing balance in words; used only where the person gave none and the file has no running balance
    const hint = (h: { amount: string } | null | undefined): bigint | null => { if (!h) return null; try { return parseMoney(h.amount, 'plain') * side; } catch { return null; } };
    const hintOpen = fileOpen === null && userOpen === null ? hint(pdf?.hints?.opening) : null;
    const hintClose = fileClose === null && userClose === null ? hint(pdf?.hints?.closing) : null;
    if (hintOpen !== null) notes.push(`Opening balance taken from the PDF (“${pdf!.hints!.opening!.source}”).`);
    if (hintClose !== null) notes.push(`Closing balance taken from the PDF (“${pdf!.hints!.closing!.source}”).`);
    // OFX: the closing balance is the file's ledger balance, when it is for the end of the period. There is no opening balance in the file and none is
    // worked out from it (that would make "adds up" prove nothing): it is the person's, or the previous statement's closing balance.
    let ofxOpen: bigint | null = null; let ofxClose: bigint | null = null;
    if (ofx) {
      const from = input.periodFrom ?? ofx.periodFrom;
      const last = ofx.lines.map((l) => l.date).sort().pop()!;
      if (ofx.closing && ofx.closing.asOf >= last && ofx.closing.asOf <= (input.periodTo ?? ofx.periodTo)) ofxClose = ofx.closing.amount;
      else if (ofx.closing) notes.push(`The file's ledger balance is for ${ofx.closing.asOf}, not for the end of the statement, so it cannot be used as the closing balance.`);
      const prev0 = db.prepare('SELECT CAST(closing_balance AS TEXT) AS closing FROM bank_statements WHERE account_id = ? AND period_to < ? ORDER BY period_to DESC LIMIT 1').get(account.id, from) as Row | undefined;
      if (prev0 && userOpen === null) { ofxOpen = num(prev0.closing); notes.push('Opening balance taken from the previous statement.'); }
    }
    const opening = userOpen ?? fileOpen ?? hintOpen ?? ofxOpen;
    const closing = userClose ?? fileClose ?? hintClose ?? ofxClose;
    // the statement's own count and totals of credits and debits must be reproduced by the lines read, independently of the balances
    if (pdf?.mode === 'lines') {
      const h = pdf.hints!;
      const ins = lines.filter((l) => l.amount > 0n), outs = lines.filter((l) => l.amount < 0n);
      const tot = (xs: typeof lines) => xs.reduce((a, l) => a + (l.amount < 0n ? -l.amount : l.amount), 0n);
      const check = (what: string, hh: { count: number | null; total: string; source: string } | null, xs: typeof lines) => {
        if (!hh) return;
        let t: bigint | null = null; try { t = parseMoney(hh.total, 'plain'); } catch { /* not a number */ }
        if (t === null) return;
        if (tot(xs) !== t || (hh.count !== null && hh.count !== xs.length))
          issues.push({ path: 'file', message: `The statement says “${hh.source}”, but the lines read from it are ${xs.length} ${what} totalling ${show(tot(xs))}. A line was missed or misread.` });
        else notes.push(`The ${xs.length} ${what} read match the statement's own total (“${hh.source}”).`);
      };
      check('credits', h.credits, ins);
      check('debits', h.debits, outs);
      // a card statement prints a total for each of its sections: the lines read under each heading must reproduce it to the cent
      for (const p of h.proofs ?? []) {
        let printed = 0n, read = 0n;
        try { printed = parseMoney(p.printed, 'plain'); read = parseMoney(p.read, 'plain'); } catch { continue; }
        if (printed !== read) {
          const d = read - printed;
          issues.push({ path: 'file', message: p.what === 'Account summary'
            ? `The statement's own account summary does not add up as read (“${p.source}”): the figures give ${show(read)} but the new balance printed is ${show(printed)}, ${show(d < 0n ? -d : d)} apart. A figure was misread.`
            : `The statement says “${p.source}”, but the ${p.count} lines read under ${p.what} total ${show(read)}: ${show(d < 0n ? -d : d)} ${d > 0n ? 'too much' : 'too little'}. A line was missed, misread or placed under the wrong heading.` });
        } else notes.push(`${p.what} match the statement's own figure (“${p.source}”).`);
      }
    }
    if (opening === null || closing === null)
      issues.push({ path: 'balances', message: ofx
        ? `Enter the ${opening === null && closing === null ? 'opening and the closing balance' : opening === null ? 'opening balance' : 'closing balance'} from the statement. An OFX file has no opening balance, and this is the first statement for the account (or the previous one does not end before this one starts)${closing === null ? '; its ledger balance is not for the end of the period' : ''}.`
        : 'Enter the opening and the closing balance from the statement; this file has no running balance to take them from, and none was found in its text.' });

    // the rule that matters: the statement adds up
    const sum = lines.reduce((a, l) => a + l.amount, 0n);
    if (opening !== null && closing !== null && opening + sum !== closing) {
      const diff = closing - (opening + sum);
      issues.push({
        path: 'balances',
        message: `The statement does not add up. Opening balance ${shown(opening)} plus the ${lines.length} lines (${shown(sum)}) is ${shown(opening + sum)}, but the closing balance is ${shown(closing)}: ${shown(diff < 0n ? -diff : diff)} ${diff * side > 0n ? 'is missing from the lines' : 'is too much in the lines'}. A misread amount, a missing row or the wrong sign setting would cause this.`,
      });
    }

    // the period
    const dates = lines.map((l) => l.date).sort();
    const periodFrom = input.periodFrom ?? ofx?.periodFrom ?? dates[0]!; // an OFX file states the period it covers
    // a card statement prints the date its billing cycle closed; a charge can be dated before the cycle began, so line dates do not bound it
    const cardClose = pdf?.hints?.closingDate && pdf.hints.closingDate >= dates[dates.length - 1]! ? pdf.hints.closingDate : null;
    const periodTo = input.periodTo ?? ofx?.periodTo ?? cardClose ?? dates[dates.length - 1]!;
    if (periodTo < periodFrom) issues.push({ path: 'period', message: 'The period ends before it starts.' });
    else if (dates[0]! < periodFrom || dates[dates.length - 1]! > periodTo) issues.push({ path: 'period', message: `Some lines are dated outside the period ${periodFrom} to ${periodTo}.` });

    // identity of each line, so overlapping statements never count a transaction twice
    const seen = new Map<string, number>();
    const withPrint = lines.map((l) => {
      const key = `${l.date}|${l.amount}|${normalizeDescription(l.description)}`;
      const occurrence = (seen.get(key) ?? 0) + 1;
      seen.set(key, occurrence);
      const fingerprint = createHash('sha256').update(`${account.id}|${key}|${occurrence}`).digest('hex');
      return { ...l, fingerprint, duplicate: false };
    });
    const known = new Set<string>();
    for (let i = 0; i < withPrint.length; i += 400) {
      const chunk = withPrint.slice(i, i + 400).map((l) => l.fingerprint);
      for (const r of db.prepare(`SELECT fingerprint FROM bank_lines WHERE account_id = ? AND fingerprint IN (${chunk.map(() => '?').join(',')})`).all(account.id, ...chunk) as Row[]) known.add(r.fingerprint);
    }
    withPrint.forEach((l) => { l.duplicate = known.has(l.fingerprint); });
    const dups = withPrint.filter((l) => l.duplicate);
    const skippedAmount = dups.reduce((a, l) => a + l.amount, 0n);
    if (dups.length && !input.skipDuplicates)
      issues.push({ path: 'duplicates', message: `${dups.length} of these lines are already in the books from an earlier statement (for example ${dups[0]!.date} “${dups[0]!.description}” ${show(dups[0]!.amount)}). Choose to skip them if this statement overlaps an earlier one.` });
    else if (dups.length) notes.push(`${dups.length} lines already in the books from an earlier statement are skipped.`);

    // it must continue from the previous statement, or say why not
    const prev = db.prepare('SELECT CAST(closing_balance AS TEXT) AS closing, period_to FROM bank_statements WHERE account_id = ? AND period_to < ? ORDER BY period_to DESC LIMIT 1').get(account.id, cardClose && !input.periodFrom ? periodTo : periodFrom) as Row | undefined;
    const previous = prev ? { closing: num(prev.closing), periodTo: prev.period_to as string } : null;
    if (previous && opening !== null && previous.closing !== opening) {
      if (!input.gapReason?.trim())
        issues.push({ path: 'gap', message: `The opening balance (${shown(opening)}) is not the closing balance of the previous statement (${shown(previous.closing)}, ending ${previous.periodTo}). A statement may be missing. If that is expected, say why.` });
      else notes.push(`The opening balance differs from the previous statement's closing balance; reason given: ${input.gapReason.trim()}`);
    }
    const overlap = db.prepare('SELECT filename FROM bank_statements WHERE account_id = ? AND period_from <= ? AND period_to >= ? LIMIT 1').get(account.id, periodTo, periodFrom) as Row | undefined;
    if (overlap) notes.push(`This period overlaps the statement “${overlap.filename}”.`);

    return done({ delimiter, ignoredRows: read.ignoredRows, lines: withPrint, opening, closing, periodFrom, periodTo, skippedAmount, previous });
  }

  const present = (a: Analysis) => ({
    ok: a.ok,
    issues: a.issues,
    notes: a.notes,
    account: { id: a.account.id, code: a.account.code, name: a.account.name, type: a.account.type },
    delimiter: a.delimiter,
    sha256: a.sha256,
    ignoredRows: a.ignoredRows,
    lineCount: a.lines.length,
    duplicateCount: a.lines.filter((l) => l.duplicate).length,
    opening: a.opening === null ? null : show(a.opening * BigInt(a.account.side)),
    closing: a.closing === null ? null : show(a.closing * BigInt(a.account.side)),
    periodFrom: a.periodFrom,
    periodTo: a.periodTo,
    previousClosing: a.previous ? show(a.previous.closing * BigInt(a.account.side)) : null,
    // what the file says, as the account sees it: deposits plus, withdrawals minus
    lines: a.lines.slice(0, PREVIEW_LINES).map((l) => ({ seq: l.seq, date: l.date, description: l.description, amount: show(l.amount), balance: l.balance === null ? null : show(l.balance), duplicate: l.duplicate, raw: l.raw })),
    linesShown: Math.min(a.lines.length, PREVIEW_LINES),
  });

  function previewStatement(input: unknown) {
    requirePerm('bank.write');
    return present(analyze(input));
  }

  // ================================================================= importing (saved only if it adds up)
  function importStatement(input: unknown) {
    requirePerm('bank.write');
    const a = analyze(input);
    if (!a.ok) throw refuse(422, 'statement_refused', 'The statement was not imported. It must add up and be read without problems first.', a.issues.slice(0, 20));
    const stored = a.lines.filter((l) => !l.duplicate);
    return tx(() => {
      const id = randomUUID();
      db.prepare(
        `INSERT INTO bank_statements(id, account_id, source, filename, sha256, file_data, period_from, period_to, opening_balance, closing_balance,
           line_count, skipped_count, skipped_amount, gap_reason, created_by, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(id, a.account.id, a.input.pdfBase64 !== undefined ? 'pdf' : a.input.ofx !== undefined ? 'ofx' : 'csv', a.input.filename, a.sha256, a.fileBytes, a.periodFrom, a.periodTo, a.opening, a.closing,
        stored.length, a.lines.length - stored.length, a.skippedAmount, a.input.gapReason?.trim() || null, ctx.actor(), ctx.now());
      const ins = db.prepare('INSERT INTO bank_lines(id, statement_id, account_id, seq, date, description, amount, balance_after, fingerprint) VALUES (?,?,?,?,?,?,?,?,?)');
      for (const l of stored) ins.run(randomUUID(), id, a.account.id, l.seq, l.date, l.description, l.amount, l.balance, l.fingerprint);
      ctx.log('bank_statements', id, 'import', {
        account: a.account.code, filename: a.input.filename, sha256: a.sha256, periodFrom: a.periodFrom, periodTo: a.periodTo,
        lines: stored.length, skipped: a.lines.length - stored.length, opening: show(a.opening! * BigInt(a.account.side)), closing: show(a.closing! * BigInt(a.account.side)),
        gapReason: a.input.gapReason?.trim() || null,
      });
      return getStatement(id);
    });
  }

  // ================================================================= reading back
  const STATEMENT_SQL = `SELECT s.id, s.account_id, a.code AS account_code, a.name AS account_name, a.type AS account_type, s.source, s.filename, s.sha256,
      s.period_from, s.period_to, CAST(s.opening_balance AS TEXT) AS opening, CAST(s.closing_balance AS TEXT) AS closing, s.line_count, s.skipped_count,
      s.gap_reason, s.created_at, u.name AS created_by,
      (SELECT COUNT(*) FROM bank_lines l WHERE l.statement_id = s.id AND l.state = 'new') AS n_new,
      (SELECT COUNT(*) FROM bank_lines l WHERE l.statement_id = s.id AND l.state = 'matched') AS n_matched,
      (SELECT COUNT(*) FROM bank_lines l WHERE l.statement_id = s.id AND l.state = 'drafted') AS n_drafted,
      (SELECT COUNT(*) FROM bank_lines l WHERE l.statement_id = s.id AND l.state = 'ignored') AS n_ignored,
      (SELECT COUNT(*) FROM bank_lines l WHERE l.statement_id = s.id AND l.state = 'drafted' AND EXISTS (SELECT 1 FROM journal_entries r WHERE r.reversal_of = l.entry_id)) AS n_reversed
    FROM bank_statements s JOIN accounts a ON a.id = s.account_id LEFT JOIN users u ON u.id = s.created_by`;
  /** How many bank reconciliations were started from this statement. (A file being upgraded step by step may not have the table yet.) */
  const reconciledCount = (statementId: string) =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'reconciliations'").get() ? Number((db.prepare('SELECT COUNT(*) AS n FROM reconciliations WHERE statement_id = ?').get(statementId) as Row).n) : 0;
  const statementDto = (r: Row) => {
    const side = r.account_type === 'asset' ? 1n : -1n;
    return {
      id: r.id, accountId: r.account_id, account: `${r.account_code} ${r.account_name}`, accountType: r.account_type, source: r.source, filename: r.filename, sha256: r.sha256,
      periodFrom: r.period_from, periodTo: r.period_to, opening: show(num(r.opening) * side), closing: show(num(r.closing) * side),
      lineCount: r.line_count, skippedCount: r.skipped_count, gapReason: r.gap_reason, importedAt: r.created_at, importedBy: r.created_by,
      counts: { new: r.n_new, matched: r.n_matched, drafted: r.n_drafted, ignored: r.n_ignored, reversed: r.n_reversed },
      removable: r.n_matched + r.n_drafted + r.n_ignored + reconciledCount(r.id) === 0,
    };
  };
  function listStatements(q: { accountId?: string } = {}) {
    requirePerm('read');
    const rows = (q.accountId
      ? db.prepare(`${STATEMENT_SQL} WHERE s.account_id = ? ORDER BY s.period_to DESC, s.created_at DESC`).all(q.accountId)
      : db.prepare(`${STATEMENT_SQL} ORDER BY s.period_to DESC, s.created_at DESC`).all()) as Row[];
    return rows.map(statementDto);
  }
  function getStatement(id: string) {
    requirePerm('read');
    const r = db.prepare(`${STATEMENT_SQL} WHERE s.id = ?`).get(id) as Row | undefined;
    if (!r) throw refuse(404, 'not_found', 'Statement not found');
    return statementDto(r);
  }

  const LINE_SQL = `SELECT l.id, l.statement_id, l.account_id, l.seq, l.date, l.description, CAST(l.amount AS TEXT) AS amount, CAST(l.balance_after AS TEXT) AS balance,
      l.state, l.payment_id, l.bill_payment_id, l.entry_id, l.note, l.decided_at, u.name AS decided_by,
      s.filename AS statement,
      p.number AS payment_number, c.name AS customer, bp.number AS bill_payment_number, v.name AS vendor,
      e.number AS entry_number, e.status AS entry_status,
      EXISTS (SELECT 1 FROM mail_entry_drafts md WHERE md.entry_id = l.entry_id) AS from_receipt,
      EXISTS (SELECT 1 FROM journal_entries rv WHERE rv.reversal_of = l.entry_id) AS entry_reversed
    FROM bank_lines l
    JOIN bank_statements s ON s.id = l.statement_id
    LEFT JOIN users u ON u.id = l.decided_by
    LEFT JOIN payments p ON p.id = l.payment_id LEFT JOIN customers c ON c.id = p.customer_id
    LEFT JOIN bill_payments bp ON bp.id = l.bill_payment_id LEFT JOIN vendors v ON v.id = bp.vendor_id
    LEFT JOIN journal_entries e ON e.id = l.entry_id`;
  const truthy = (v: unknown) => v === 1 || v === 1n;
  const lineDto = (r: Row) => ({
    id: r.id, statementId: r.statement_id, statement: r.statement, accountId: r.account_id, seq: r.seq, date: r.date, description: r.description,
    amount: show(num(r.amount)), balance: r.balance === null ? null : show(num(r.balance)), state: r.state as 'new' | 'matched' | 'drafted' | 'ignored',
    note: r.note, decidedAt: r.decided_at, decidedBy: r.decided_by,
    match: r.payment_id ? { kind: 'payment', id: r.payment_id, number: r.payment_number, party: r.customer }
      : r.bill_payment_id ? { kind: 'bill_payment', id: r.bill_payment_id, number: r.bill_payment_number, party: r.vendor } : null,
    entry: r.entry_id ? { id: r.entry_id, number: r.entry_number, status: r.entry_status, fromReceipt: r.from_receipt === 1 || r.from_receipt === 1n, reversed: truthy(r.entry_reversed) } : null,
    /** what needs a person: a line whose entry was posted and then reversed no longer stands for anything in the books */
    attention: r.state === 'drafted' && truthy(r.entry_reversed) ? ('entry_reversed' as const) : null,
  });
  function listLines(q: { accountId?: string; statementId?: string; state?: string; limit?: number; offset?: number } = {}) {
    requirePerm('read');
    const where: string[] = [];
    const params: unknown[] = [];
    if (q.accountId) { where.push('l.account_id = ?'); params.push(q.accountId); }
    if (q.statementId) { where.push('l.statement_id = ?'); params.push(q.statementId); }
    if (q.state === 'open') {
      // what waits for a person: lines nobody decided about, and lines whose entry was reversed
      where.push("(l.state = 'new' OR (l.state = 'drafted' AND EXISTS (SELECT 1 FROM journal_entries rv WHERE rv.reversal_of = l.entry_id)))");
    } else if (q.state) {
      if (!['new', 'matched', 'drafted', 'ignored'].includes(q.state)) throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'state', message: 'Must be new, matched, drafted, ignored or open' }]);
      where.push('l.state = ?'); params.push(q.state);
    }
    const w = where.length ? ` WHERE ${where.join(' AND ')}` : '';
    const limit = Math.min(Math.max(Number(q.limit ?? 200) || 200, 1), 1000);
    const offset = Math.max(Number(q.offset ?? 0) || 0, 0);
    const total = (db.prepare(`SELECT COUNT(*) AS n FROM bank_lines l${w}`).get(...params) as Row).n as number;
    const rows = db.prepare(`${LINE_SQL}${w} ORDER BY l.date DESC, l.statement_id, l.seq DESC LIMIT ? OFFSET ?`).all(...params, limit, offset) as Row[];
    return { total, lines: rows.map(lineDto) };
  }
  function lineRow(id: string): Row {
    const r = db.prepare(`${LINE_SQL} WHERE l.id = ?`).get(id) as Row | undefined;
    if (!r) throw refuse(404, 'not_found', 'Bank line not found');
    return r;
  }

  function statementFile(id: string) {
    requirePerm('read');
    const r = db.prepare('SELECT filename, source, sha256, file_data FROM bank_statements WHERE id = ?').get(id) as Row | undefined;
    if (!r) throw refuse(404, 'not_found', 'Statement not found');
    const bytes = Buffer.from(r.file_data as Uint8Array);
    if (createHash('sha256').update(bytes).digest('hex') !== r.sha256)
      throw refuse(500, 'statement_file_corrupt', 'The stored copy of this file no longer matches what was imported. Restore a backup to recover it.');
    return { filename: r.filename as string, bytes, source: r.source as 'csv' | 'pdf' | 'ofx' };
  }

  // ================================================================= deciding about a line
  const decide = (id: string, patch: { state: string; payment_id?: string | null; bill_payment_id?: string | null; entry_id?: string | null; note?: string | null }) => {
    db.prepare('UPDATE bank_lines SET state = ?, payment_id = ?, bill_payment_id = ?, entry_id = ?, note = ?, decided_by = ?, decided_at = ? WHERE id = ?')
      .run(patch.state, patch.payment_id ?? null, patch.bill_payment_id ?? null, patch.entry_id ?? null, patch.note ?? null, patch.state === 'new' ? null : ctx.actor(), patch.state === 'new' ? null : ctx.now(), id);
  };
  const requireNew = (r: Row) => {
    if (r.state !== 'new') throw refuse(409, 'already_decided', `This line is already ${r.state === 'matched' ? 'matched' : r.state === 'drafted' ? 'turned into a draft entry' : 'ignored'}. Undo it first to change it.`);
  };

  /** Posted payments and bill payments that could be this line: same account, same amount, nearby in time, and not already used. */
  function suggestions(id: string) {
    requirePerm('read');
    const l = lineRow(id);
    if (l.state !== 'new') return [];
    const amount = num(l.amount);
    const out: Row[] = [];
    if (amount > 0n) {
      out.push(...(db.prepare(
        `SELECT p.id, p.number, p.date, p.reference, p.method, c.name AS party, abs(julianday(p.date) - julianday(?)) AS days
         FROM payments p JOIN customers c ON c.id = p.customer_id
         WHERE p.status = 'posted' AND p.account_id = ? AND p.amount = ? AND abs(julianday(p.date) - julianday(?)) <= 30
           AND p.id NOT IN (SELECT payment_id FROM bank_lines WHERE payment_id IS NOT NULL)
         ORDER BY days, p.number DESC LIMIT 10`).all(l.date, l.account_id, amount, l.date) as Row[]).map((r) => ({ kind: 'payment', ...r })));
    } else {
      out.push(...(db.prepare(
        `SELECT p.id, p.number, p.date, p.reference, p.method, v.name AS party, abs(julianday(p.date) - julianday(?)) AS days
         FROM bill_payments p JOIN vendors v ON v.id = p.vendor_id
         WHERE p.status = 'posted' AND p.account_id = ? AND p.amount = ? AND abs(julianday(p.date) - julianday(?)) <= 30
           AND p.id NOT IN (SELECT bill_payment_id FROM bank_lines WHERE bill_payment_id IS NOT NULL)
         ORDER BY days, p.number DESC LIMIT 10`).all(l.date, l.account_id, -amount, l.date) as Row[]).map((r) => ({ kind: 'bill_payment', ...r })));
    }
    // A receipt read from mail already made the entry for this money: the line can be that entry, so it is entered once.
    const net = `(SELECT COALESCE(SUM(l.debit) - SUM(l.credit), 0) FROM journal_lines l WHERE l.entry_id = e.id AND l.account_id = ?)`;
    out.push(...(db.prepare(
      `SELECT e.id, e.number, e.date, e.status AS method, COALESCE(NULLIF(g.sender_name, ''), g.sender_address) AS party, g.subject AS reference, abs(julianday(e.date) - julianday(?)) AS days
       FROM mail_entry_drafts d JOIN journal_entries e ON e.id = d.entry_id JOIN mail_captures c ON c.id = d.capture_id JOIN mail_messages g ON g.id = c.message_id
       WHERE e.reversal_of IS NULL AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reversal_of = e.id)
         AND e.id NOT IN (SELECT entry_id FROM bank_lines WHERE entry_id IS NOT NULL)
         AND ${net} = ? AND abs(julianday(e.date) - julianday(?)) <= 30
       ORDER BY days, e.date DESC LIMIT 10`).all(l.date, l.account_id, amount, l.date) as Row[]).map((r) => ({ kind: 'receipt', ...r })));
    // The same transfer, entered already from the other account's statement.
    const seen = new Set(out.map((r) => r.id));
    out.push(...(db.prepare(
      `SELECT e.id, e.number, e.date, e.status AS method, e.memo AS party, '' AS reference, abs(julianday(e.date) - julianday(?)) AS days
       FROM journal_entries e
       WHERE e.reversal_of IS NULL AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reversal_of = e.id)
         AND NOT EXISTS (SELECT 1 FROM bank_lines bl WHERE bl.entry_id = e.id AND bl.account_id = ?)
         AND ${net} = ? AND abs(julianday(e.date) - julianday(?)) <= 5
       ORDER BY days, e.date DESC LIMIT 10`).all(l.date, l.account_id, l.account_id, amount, l.date) as Row[])
      .filter((r) => !seen.has(r.id) && isTransfer(r.id as string)).map((r) => ({ kind: 'transfer', ...r })));
    // An invoice that would be this payment is only shown: money is paid through the bill, and then the payment matches here.
    if (amount < 0n) {
      out.push(...(db.prepare(
        `SELECT b.id, b.number, b.bill_date AS date, b.status AS method, v.name AS party, b.vendor_ref AS reference, abs(julianday(b.bill_date) - julianday(?)) AS days
         FROM bills b JOIN vendors v ON v.id = b.vendor_id
         WHERE ((b.status = 'posted' AND EXISTS (SELECT 1 FROM bill_balances bb WHERE bb.bill_id = b.id AND bb.balance = ?)) OR (b.status = 'draft' AND b.total = ?))
           AND abs(julianday(b.bill_date) - julianday(?)) <= 90
         ORDER BY days, b.bill_date DESC LIMIT 5`).all(l.date, -amount, -amount, l.date) as Row[]).map((r) => ({ kind: 'bill', ...r })));
    }
    return out.map((r) => ({ kind: r.kind as string, id: r.id as string, number: r.number as number | null, date: r.date as string, party: r.party as string, reference: r.reference as string, method: r.method as string, daysApart: Math.round(Number(r.days)) }));
  }

  /** Two lines, both on the person's own accounts (bank, cash, card, loan). Receivables, payables and deposits are not: their entries are sales and bills. */
  const isTransfer = (entryId: string) => {
    const r = db.prepare(`SELECT COUNT(*) AS n, SUM(a.type IN ('asset','liability') AND a.id NOT IN (
      SELECT COALESCE(receivables_account_id, '') FROM company_settings UNION SELECT COALESCE(deposits_account_id, '') FROM company_settings
      UNION SELECT COALESCE(payables_account_id, '') FROM company_settings UNION SELECT COALESCE(prepayments_account_id, '') FROM company_settings)) AS own FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE l.entry_id = ?`).get(entryId) as Row;
    return Number(r.n) === 2 && Number(r.own) === 2;
  };

  function matchLine(id: string, input: unknown) {
    requirePerm('bank.write');
    const m = ctx.validate(bankMatchInput, input);
    const l = lineRow(id);
    requireNew(l);
    const amount = num(l.amount);
    const bad = (message: string, status = 422) => refuse(status, 'cannot_match', message, [{ path: m.paymentId ? 'paymentId' : m.entryId ? 'entryId' : 'billPaymentId', message }]);
    if (m.entryId) {
      const receipt = db.prepare('SELECT 1 FROM mail_entry_drafts WHERE entry_id = ?').get(m.entryId);
      const e = db.prepare('SELECT reversal_of FROM journal_entries WHERE id = ?').get(m.entryId) as Row | undefined;
      if (!e || (!receipt && !isTransfer(m.entryId))) throw bad('That is not an entry made from a receipt, or a transfer between your accounts', 404);
      if (e.reversal_of || db.prepare('SELECT 1 FROM journal_entries WHERE reversal_of = ?').get(m.entryId)) throw bad('That entry was reversed');
      const moved = num((db.prepare('SELECT COALESCE(SUM(debit) - SUM(credit), 0) AS n FROM journal_lines WHERE entry_id = ? AND account_id = ?').get(m.entryId, l.account_id) as Row).n);
      if (moved !== amount) throw bad(`That entry moves this account by ${show(moved)}, not ${show(amount)}`);
      if (db.prepare('SELECT 1 FROM bank_lines WHERE entry_id = ? AND account_id = ?').get(m.entryId, l.account_id)) throw bad('That entry is already linked to another line of this account', 409);
      tx(() => {
        decide(id, { state: 'drafted', entry_id: m.entryId });
        ctx.log('bank_lines', id, receipt ? 'link_receipt' : 'link_transfer', { entryId: m.entryId, amount: show(amount), date: l.date });
      });
      return lineDto(lineRow(id));
    }
    if (m.paymentId) {
      const p = db.prepare('SELECT status, account_id, amount, date FROM payments WHERE id = ?').get(m.paymentId) as Row | undefined;
      if (!p) throw bad('That payment does not exist', 404);
      if (amount < 0n) throw bad('A withdrawal cannot be matched to a customer payment; look for a bill payment');
      if (p.status !== 'posted') throw bad('That payment is not posted');
      if (p.account_id !== l.account_id) throw bad('That payment went into a different account');
      if (num(p.amount) !== amount) throw bad(`That payment is for ${show(num(p.amount))}, not ${show(amount)}`);
      if (db.prepare('SELECT 1 FROM bank_lines WHERE payment_id = ?').get(m.paymentId)) throw bad('That payment is already matched to another bank line', 409);
    } else {
      const p = db.prepare('SELECT status, account_id, amount FROM bill_payments WHERE id = ?').get(m.billPaymentId) as Row | undefined;
      if (!p) throw bad('That bill payment does not exist', 404);
      if (amount > 0n) throw bad('A deposit cannot be matched to a bill payment; look for a customer payment');
      if (p.status !== 'posted') throw bad('That bill payment is not posted');
      if (p.account_id !== l.account_id) throw bad('That bill payment came from a different account');
      if (num(p.amount) !== -amount) throw bad(`That bill payment is for ${show(num(p.amount))}, not ${show(-amount)}`);
      if (db.prepare('SELECT 1 FROM bank_lines WHERE bill_payment_id = ?').get(m.billPaymentId)) throw bad('That bill payment is already matched to another bank line', 409);
    }
    tx(() => {
      decide(id, { state: 'matched', payment_id: m.paymentId ?? null, bill_payment_id: m.billPaymentId ?? null });
      ctx.log('bank_lines', id, 'match', { paymentId: m.paymentId ?? null, billPaymentId: m.billPaymentId ?? null, amount: show(amount), date: l.date });
    });
    return lineDto(lineRow(id));
  }

  /** Makes a draft journal entry: the bank account on one side, the account the person chose on the other. It is a draft; posting it is a separate step. */
  function codeLine(id: string, input: unknown) {
    requirePerm('bank.write');
    const c = ctx.validate(bankCodeInput, input);
    const l = lineRow(id);
    requireNew(l);
    if (c.accountId === l.account_id) throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'accountId', message: 'Choose the account the money went to or came from, not the bank account itself' }]);
    const amount = num(l.amount);
    const abs = toCanonical(amount < 0n ? -amount : amount);
    const memo = (c.memo?.trim() || l.description).slice(0, 200);
    const side = (accountId: string, debit: boolean) => ({ accountId, debit: debit ? abs : '0', credit: debit ? '0' : abs });
    return tx(() => {
      const entry = ctx.ops().createDraft({
        date: l.date, memo,
        lines: amount > 0n ? [side(l.account_id, true), side(c.accountId, false)] : [side(c.accountId, true), side(l.account_id, false)],
      });
      decide(id, { state: 'drafted', entry_id: entry.id });
      ctx.log('bank_lines', id, 'draft_entry', { entryId: entry.id, accountId: c.accountId, amount: show(amount), date: l.date });
      return lineDto(lineRow(id));
    });
  }


  // ================================================================= matching rules (KP-12): the person's own instructions, which only ever suggest
  const RULE_SQL = `SELECT r.id, r.position, r.name, r.match_kind, r.match_text, r.direction, CAST(r.min_amount AS TEXT) AS min_amount, CAST(r.max_amount AS TEXT) AS max_amount,
      r.bank_account_id, r.account_id, r.active, r.created_at, r.updated_at,
      a.code AS a_code, a.name AS a_name, a.archived AS a_archived, b.code AS b_code, b.name AS b_name,
      (r.account_id IN (SELECT receivables_account_id FROM company_settings UNION SELECT deposits_account_id FROM company_settings UNION SELECT payables_account_id FROM company_settings UNION SELECT prepayments_account_id FROM company_settings)) AS a_control
    FROM bank_rules r JOIN accounts a ON a.id = r.account_id LEFT JOIN accounts b ON b.id = r.bank_account_id`;
  const ruleDto = (r: Row) => ({
    id: r.id as string, position: Number(r.position), name: r.name as string, matchKind: r.match_kind as 'contains' | 'starts_with' | 'equals', text: r.match_text as string,
    direction: r.direction as 'any' | 'in' | 'out', minAmount: r.min_amount === null ? null : show(num(r.min_amount)), maxAmount: r.max_amount === null ? null : show(num(r.max_amount)),
    bankAccountId: (r.bank_account_id ?? null) as string | null, bankAccount: r.b_code ? `${r.b_code} ${r.b_name}` : null,
    accountId: r.account_id as string, account: `${r.a_code} ${r.a_name}`, active: truthy(r.active),
    /** why the rule cannot suggest right now, in plain words (it is passed over until fixed), or null */
    problem: truthy(r.a_archived) ? 'Its account is archived, so this rule is passed over. Choose another account.' : truthy(r.a_control) ? 'Its account is kept by sales and purchase documents, so this rule is passed over.' : null,
  });
  function listRules() {
    requirePerm('read');
    return (db.prepare(`${RULE_SQL} ORDER BY r.position, r.id`).all() as Row[]).map(ruleDto);
  }
  /** The rules that can suggest, in the person's order, as the suggester takes them. */
  function loadRules(): SuggestRule[] {
    return (db.prepare(`${RULE_SQL} WHERE r.active = 1 ORDER BY r.position, r.id`).all() as Row[]).map((r) => ({
      id: r.id as string, name: r.name as string, matchKind: r.match_kind as SuggestRule['matchKind'], text: r.match_text as string, direction: r.direction as SuggestRule['direction'],
      minAmount: r.min_amount === null ? null : num(r.min_amount), maxAmount: r.max_amount === null ? null : num(r.max_amount),
      bankAccountId: (r.bank_account_id ?? null) as string | null, accountId: r.account_id as string,
    }));
  }
  /** Reads and checks what a person typed for a rule. Everything the database also refuses is said here first, in words. */
  function checkRule(input: unknown) {
    const v = ctx.validate(bankRuleInput, input);
    const bad = (path: string, message: string, code = 'validation_failed') => refuse(422, code, code === 'validation_failed' ? 'Some fields are not valid' : message, [{ path, message }]);
    const size = (raw: string | null | undefined, path: string): bigint | null => {
      if (raw === null || raw === undefined || raw.trim() === '') return null;
      let n: bigint;
      try { n = parseAmount(raw); } catch { throw bad(path, 'Not an amount'); }
      if (n < 0n) throw bad(path, 'Use the size of the line without a minus sign; the direction says in or out');
      if (!isWithinPlaces(n, places())) throw bad(path, `Use at most ${places()} decimal places`);
      return n;
    };
    const min = size(v.minAmount, 'minAmount');
    const max = size(v.maxAmount, 'maxAmount');
    if (min !== null && max !== null && min > max) throw bad('maxAmount', 'The largest size is smaller than the smallest');
    const target = db.prepare('SELECT id, code, name, archived FROM accounts WHERE id = ?').get(v.accountId) as Row | undefined;
    if (!target) throw bad('accountId', 'That account does not exist');
    if (target.archived === 1) throw bad('accountId', `${target.code} ${target.name} is archived`);
    const st = ctx.getSettings();
    if ([st.receivablesAccountId, st.depositsAccountId, st.payablesAccountId, st.prepaymentsAccountId].includes(target.id))
      throw bad('accountId', `${target.code} ${target.name} is kept by sales and purchase documents, not by a rule`, 'control_account');
    const bankId = v.bankAccountId ?? null;
    if (bankId) {
      const b = db.prepare('SELECT type FROM accounts WHERE id = ?').get(bankId) as Row | undefined;
      if (!b) throw bad('bankAccountId', 'That account does not exist');
      if (b.type !== 'asset' && b.type !== 'liability') throw bad('bankAccountId', 'Choose a bank, cash or card account (an asset or a liability)');
    }
    return { v, min, max, bankId };
  }
  const ruleRow = (id: string) => {
    const r = db.prepare(`${RULE_SQL} WHERE r.id = ?`).get(id) as Row | undefined;
    if (!r) throw refuse(404, 'not_found', 'Rule not found');
    return r;
  };
  /** Puts every rule in the stated order, 1, 2, 3… with no gaps. Two steps because two rules never share a place, not even for a moment. */
  const renumber = (ids: string[]) => {
    db.prepare('UPDATE bank_rules SET position = position + 100000').run();
    const set = db.prepare('UPDATE bank_rules SET position = ? WHERE id = ?');
    ids.forEach((id, i) => set.run(i + 1, id));
  };
  function createRule(input: unknown) {
    requirePerm('bank.write');
    const { v, min, max, bankId } = checkRule(input);
    return tx(() => {
      const id = randomUUID();
      const position = Number((db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS p FROM bank_rules').get() as Row).p);
      db.prepare('INSERT INTO bank_rules(id, position, name, match_kind, match_text, direction, min_amount, max_amount, bank_account_id, account_id, active, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, position, v.name, v.matchKind, v.text, v.direction, min, max, bankId, v.accountId, v.active ? 1 : 0, ctx.actor(), ctx.now(), ctx.now());
      ctx.log('bank_rules', id, 'create', { name: v.name, kind: v.matchKind, text: v.text, direction: v.direction, accountId: v.accountId, position });
      return ruleDto(ruleRow(id));
    });
  }
  function updateRule(id: string, input: unknown) {
    requirePerm('bank.write');
    ruleRow(id);
    const { v, min, max, bankId } = checkRule(input);
    return tx(() => {
      db.prepare('UPDATE bank_rules SET name = ?, match_kind = ?, match_text = ?, direction = ?, min_amount = ?, max_amount = ?, bank_account_id = ?, account_id = ?, active = ?, updated_at = ? WHERE id = ?')
        .run(v.name, v.matchKind, v.text, v.direction, min, max, bankId, v.accountId, v.active ? 1 : 0, ctx.now(), id);
      ctx.log('bank_rules', id, 'update', { name: v.name, kind: v.matchKind, text: v.text, direction: v.direction, accountId: v.accountId, active: v.active });
      return ruleDto(ruleRow(id));
    });
  }
  function deleteRule(id: string) {
    requirePerm('bank.write');
    const r = ruleRow(id);
    tx(() => {
      db.prepare('DELETE FROM bank_rules WHERE id = ?').run(id);
      renumber((db.prepare('SELECT id FROM bank_rules ORDER BY position, id').all() as Row[]).map((x) => x.id as string));
      ctx.log('bank_rules', id, 'delete', { name: r.name, text: r.match_text });
    });
    return { deleted: true };
  }
  function orderRules(input: unknown) {
    requirePerm('bank.write');
    const { ids } = ctx.validate(bankRuleOrderInput, input);
    const have = (db.prepare('SELECT id FROM bank_rules ORDER BY position, id').all() as Row[]).map((x) => x.id as string);
    if (ids.length !== have.length || new Set(ids).size !== ids.length || !ids.every((i) => have.includes(i)))
      throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'ids', message: 'Name every rule exactly once' }]);
    tx(() => { renumber(ids); ctx.log('bank_rules', 'order', 'reorder', { ids }); });
    return listRules();
  }

  // ================================================================= proposing and applying for many lines at once
  /** Reads everything the proposals are made from. Reads only. */
  function gatherForProposals(input: unknown) {
    requirePerm('bank.write');
    const q = ctx.validate(bankProposeInput, input ?? {});
    const st = ctx.getSettings();
    const control = new Set([st.receivablesAccountId, st.depositsAccountId, st.payablesAccountId, st.prepaymentsAccountId]);
    const accounts = (db.prepare('SELECT id, code, name, type, archived FROM accounts ORDER BY code').all() as Row[])
      .map((a) => ({ id: a.id as string, code: a.code as string, name: a.name as string, type: a.type as string, archived: a.archived === 1, control: control.has(a.id) }));
    const rows = db.prepare(`SELECT l.id, l.date, l.description, CAST(l.amount AS TEXT) AS amount, l.account_id FROM bank_lines l
      WHERE l.state = 'new'${q.statementId ? ' AND l.statement_id = ?' : ''} ORDER BY l.date, l.statement_id, l.seq`).all(...(q.statementId ? [q.statementId] : [])) as Row[];
    const lines = rows.map((r) => ({ id: r.id as string, date: r.date as string, description: r.description as string, amount: num(r.amount), accountId: r.account_id as string }));
    const matches = new Map<string, Candidate[]>();
    const taken = new Set<string>(); // one payment is offered to one line only
    for (const l of lines) {
      const c = suggestions(l.id).filter((x) => x.kind !== 'transfer' && !taken.has(x.id)).map((x) => ({ kind: x.kind as 'payment' | 'bill_payment', id: x.id, number: x.number, party: x.party }));
      if (c.length === 1) taken.add(c[0]!.id);
      matches.set(l.id, c);
    }
    // a transfer between two of the person's own accounts shows on both statements; the first import made an entry, so the second must not make another
    const twins = new Map<string, Twin>();
    const typeOf = new Map(accounts.map((a) => [a.id, a]));
    const takenTwin = new Set<string>(); // one entry can be one line of an account, not two
    for (const l of lines) {
      const mag = l.amount < 0n ? -l.amount : l.amount;
      const found = (db.prepare(`SELECT e.id, e.number, e.date FROM journal_entries e
        WHERE e.status IN ('draft','posted') AND e.reversal_of IS NULL AND abs(julianday(e.date) - julianday(?)) <= 5
          AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reversal_of = e.id)
          AND (SELECT COUNT(*) FROM journal_lines x WHERE x.entry_id = e.id) = 2
          AND NOT EXISTS (SELECT 1 FROM bank_lines bl WHERE bl.entry_id = e.id AND bl.account_id = ?)
          AND NOT EXISTS (SELECT 1 FROM journal_lines x WHERE x.entry_id = e.id AND x.debit != ? AND x.credit != ?)
        ORDER BY abs(julianday(e.date) - julianday(?)) LIMIT 5`).all(l.date, l.accountId, Number(mag), Number(mag), l.date) as Row[]);
      let warn: Twin | null = null, same: Twin | null = null;
      for (const e of found) {
        const moves = db.prepare('SELECT account_id, CAST(debit - credit AS TEXT) AS net FROM journal_lines WHERE entry_id = ?').all(e.id) as Row[];
        const accts = moves.map((r) => typeOf.get(r.account_id as string)).filter(Boolean) as { id: string; code: string; name: string; type: string }[];
        if (accts.length !== 2 || !isTransfer(e.id as string)) continue;
        // money that moved the other way in this account is not this line entered before: a payment out right after its funding came in
        if (moves.some((r) => r.account_id === l.accountId && num(r.net) === -l.amount)) continue;
        const mine = moves.some((r) => r.account_id === l.accountId && num(r.net) === l.amount) && !takenTwin.has(`${e.id}|${l.accountId}`);
        const twin: Twin = { number: (e.number as number | null) ?? null, date: e.date as string, between: `${accts[0]!.code} ${accts[0]!.name} and ${accts[1]!.code} ${accts[1]!.name}`,
          entryId: e.id as string, same: mine, otherAccountId: accts.find((a) => a.id !== l.accountId)?.id ?? accts[0]!.id };
        if (mine) { same = twin; break; }
        warn ??= twin;
      }
      if (same) takenTwin.add(`${same.entryId}|${l.accountId}`);
      const twin = same ?? warn;
      if (twin) twins.set(l.id, twin);
    }
    const history = (db.prepare(`SELECT l.description, CAST(l.amount AS TEXT) AS amount, (SELECT jl.account_id FROM journal_lines jl WHERE jl.entry_id = l.entry_id AND jl.account_id != l.account_id LIMIT 1) AS account_id
      FROM bank_lines l WHERE l.state = 'drafted' AND l.entry_id IS NOT NULL`).all() as Row[]).filter((h) => h.account_id).map((h) => ({ description: h.description as string, accountId: h.account_id as string, inbound: num(h.amount) > 0n }));
    // the plain rules first; the lines they could not place are the ones worth putting to Apple's on-device model
    const rules = loadRules();
    const first = suggest({ lines, accounts, matches, history, rules, twins });
    const unplaced = new Set(first.unplaced);
    return { lines, accounts, matches, history, rules, twins, ask: lines.filter((l) => unplaced.has(l.id)) };
  }
  type Gathered = ReturnType<typeof gatherForProposals>;

  /** The rules run again with whatever the model answered, and the result is shaped for the screen. */
  function finishProposals(g: Gathered, ai: AiOutcome) {
    const out = suggest({ lines: g.lines, accounts: g.accounts, matches: g.matches, history: g.history, rules: g.rules, twins: g.twins, ...(ai.picks.size ? { ai: ai.picks } : {}) });
    const byId = new Map(g.lines.map((l) => [l.id, l]));
    return {
      newAccounts: out.newAccounts,
      /** whether Apple's on-device model was available and how many lines it placed, so the screen can say so */
      assist: { status: ai.status, placed: ai.picks.size, provider: ai.provider ?? null, reason: ai.reason ?? null },
      proposals: out.proposals.map((p) => { const l = byId.get(p.lineId)!; return { ...p, date: l.date, description: l.description, amount: show(l.amount) }; }),
    };
  }

  /** What the engine would do with every waiting line. Reads only; the person looks at it, changes what they like, and sends back what to apply. */
  function proposeEntries(input: unknown) {
    const g = gatherForProposals(input);
    return finishProposals(g, askModel(g.ask, g.accounts, ctx.aiRoute()));
  }

  /** The same, for every kind of AI: waits for an outside service without holding the engine still. */
  async function proposeEntriesAsync(input: unknown) {
    const g = gatherForProposals(input);
    return finishProposals(g, await askModelLive(g.ask, g.accounts, ctx.aiRoute(), () => {}));
  }

  // ---- the same, as a background job the screen can watch: how many lines have been looked at, which one is next
  type Job = { id: string; total: number; done: number; current: string | null; result: ReturnType<typeof finishProposals> | null; failed: boolean; at: number };
  const jobs = new Map<string, Job>();
  const JOB_KEEP_MS = 10 * 60_000;

  function startProposals(input: unknown) {
    const g = gatherForProposals(input);
    for (const [k, j] of jobs) if (Date.now() - j.at > JOB_KEEP_MS) jobs.delete(k);
    const total = g.lines.length;
    const alreadyDone = total - g.ask.length; // lines the rules placed need no waiting
    const job: Job = { id: randomUUID(), total, done: alreadyDone, current: null, result: null, failed: false, at: Date.now() };
    jobs.set(job.id, job);
    askModelLive(g.ask, g.accounts, ctx.aiRoute(), (done, _n, next) => { job.done = alreadyDone + done; job.current = next ? next.description : null; })
      .then((ai) => { job.result = finishProposals(g, ai); job.done = total; job.current = null; })
      .catch(() => { job.failed = true; });
    return { jobId: job.id, total };
  }

  function proposalProgress(id: string) {
    requirePerm('bank.write');
    const j = jobs.get(id);
    if (!j) throw refuse(404, 'not_found', 'That search is no longer running. Start it again.');
    if (j.failed) { jobs.delete(id); throw refuse(500, 'internal', 'The search could not be completed. Try again.'); }
    if (j.result) { jobs.delete(id); return { done: true as const, total: j.total, processed: j.total, current: null, result: j.result }; }
    return { done: false as const, total: j.total, processed: j.done, current: j.current, result: null };
  }

  /** Creates the accounts the person agreed to, then a draft entry or a match for each chosen line. All of it or none of it; nothing is posted. */
  function applyProposals(input: unknown) {
    requirePerm('bank.write');
    const a = ctx.validate(bankApplyInput, input);
    return tx(() => {
      const made = new Map<string, string>();
      const needed = new Set(a.items.map((i) => i.newAccountKey).filter(Boolean) as string[]);
      for (const n of a.newAccounts) {
        if (!needed.has(n.key)) continue; // an account no chosen line uses is not created
        made.set(n.key, ctx.ops().createAccount({ code: n.code, name: n.name, type: n.type }).id);
      }
      let drafts = 0, matched = 0, linked = 0;
      for (const i of [...a.items].sort((x, y) => Number(!!x.linkLineId) - Number(!!y.linkLineId))) {
        const l = lineRow(i.lineId);
        try {
          if (i.entryId || i.linkLineId) {
            const entryId = i.entryId ?? (lineRow(i.linkLineId!).entry_id as string | null);
            if (!entryId) throw refuse(422, 'cannot_match', 'The other side of this transfer was not entered, so there is nothing to link to');
            matchLine(i.lineId, { entryId }); linked++; continue;
          }
          if (i.paymentId || i.billPaymentId) { matchLine(i.lineId, { paymentId: i.paymentId, billPaymentId: i.billPaymentId }); matched++; continue; }
          const accountId = i.accountId ?? (i.newAccountKey ? made.get(i.newAccountKey) : undefined);
          if (!accountId) throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'accountId', message: 'Choose an account' }]);
          codeLine(i.lineId, { accountId });
          drafts++;
        } catch (e) {
          if (e instanceof ApiError) throw refuse(e.status, e.code, `${l.date} ${String(l.description).slice(0, 40)}: ${e.message}`, e.issues);
          throw e;
        }
      }
      ctx.log('bank_lines', 'batch', 'apply_proposals', { drafts, matched, linked, newAccounts: made.size });
      return { drafts, matched, linked, newAccounts: made.size };
    });
  }

  function ignoreLine(id: string, input: unknown) {
    requirePerm('bank.write');
    const g = ctx.validate(bankIgnoreInput, input);
    const l = lineRow(id);
    requireNew(l);
    tx(() => { decide(id, { state: 'ignored', note: g.reason }); ctx.log('bank_lines', id, 'ignore', { reason: g.reason }); });
    return lineDto(lineRow(id));
  }

  function undoLine(id: string) {
    requirePerm('bank.write');
    const l = lineRow(id);
    if (l.state === 'new') return lineDto(l);
    if (l.state === 'drafted' && (l.from_receipt === 1 || l.from_receipt === 1n)) {
      // the entry belongs to the receipt, not to the line: undoing only lets go of it
      return tx(() => { decide(id, { state: 'new' }); ctx.log('bank_lines', id, 'undo', { was: 'linked_receipt', entryId: l.entry_id }); return lineDto(lineRow(id)); });
    }
    if (l.state === 'drafted' && truthy(l.entry_reversed)) {
      // the entry was posted and then reversed: the line stands for nothing in the books. A person lets it go; the entry and its reversal stay as they are.
      return tx(() => { decide(id, { state: 'new' }); ctx.log('bank_lines', id, 'release_reversed', { entryId: l.entry_id, amount: show(num(l.amount)), date: l.date }); return lineDto(lineRow(id)); });
    }
    if (l.state === 'drafted') {
      if (l.entry_status !== 'draft')
        throw refuse(409, 'entry_posted', 'The entry made from this line is posted and locked. To undo it, reverse that entry in the journal.');
      if (db.prepare('SELECT 1 FROM bank_lines WHERE entry_id = ? AND id <> ?').get(l.entry_id, id)) {
        // the other account's statement stands on this entry too: only this line lets go of it
        return tx(() => { decide(id, { state: 'new' }); ctx.log('bank_lines', id, 'undo', { was: 'linked_transfer', entryId: l.entry_id }); return lineDto(lineRow(id)); });
      }
      return tx(() => {
        ctx.ops().deleteDraft(l.entry_id as string); // a database trigger sets the line free as the draft goes
        if ((lineRow(id).state as string) !== 'new') decide(id, { state: 'new' });
        ctx.log('bank_lines', id, 'undo', { was: 'drafted', entryId: l.entry_id });
        return lineDto(lineRow(id));
      });
    }
    return tx(() => {
      decide(id, { state: 'new' });
      ctx.log('bank_lines', id, 'undo', { was: l.state });
      return lineDto(lineRow(id));
    });
  }

  function removeStatement(id: string) {
    requirePerm('bank.write');
    const s = getStatement(id);
    if (!s.removable) throw refuse(409, 'statement_in_use', 'Some lines of this statement were already matched, drafted or ignored, or a bank reconciliation was started from it. Undo them first.');
    tx(() => {
      db.prepare('DELETE FROM bank_lines WHERE statement_id = ?').run(id);
      db.prepare('DELETE FROM bank_statements WHERE id = ?').run(id);
      ctx.log('bank_statements', id, 'remove', { filename: s.filename, sha256: s.sha256, lines: s.lineCount });
    });
    return { removed: true };
  }

  /** How many lines wait for a decision, for the dashboard's attention list. */
  function undecidedCount(): number {
    return Number((db.prepare("SELECT COUNT(*) AS n FROM bank_lines WHERE state = 'new'").get() as Row).n);
  }

  /** How many lines point at an entry that was posted and then reversed, for the dashboard's attention list. */
  function reversedCount(): number {
    return Number((db.prepare("SELECT COUNT(*) AS n FROM bank_lines l WHERE l.state = 'drafted' AND EXISTS (SELECT 1 FROM journal_entries r WHERE r.reversal_of = l.entry_id)").get() as Row).n);
  }

  // ================================================================= proof (the health check)
  /**
   * The same transfer entered from each statement: two entries, one standing only for a line of one account and one only for a line of the other,
   * both moving that second account by the same amount within a few days. Two real payments have both their lines on their entries, so are not named.
   * Of the two, the one to keep is the posted one; between equals, the bank's (the card's copy goes); between two banks, the side the money left.
   */
  function enteredTwice() {
    const found = db.prepare(`
      SELECT l1.id AS l1, l2.id AS l2, e1.id AS e1, e2.id AS e2
      FROM bank_lines l1
      JOIN journal_entries e1 ON e1.id = l1.entry_id
      JOIN journal_lines j ON j.entry_id = e1.id AND j.account_id <> l1.account_id
      JOIN bank_lines l2 ON l2.account_id = j.account_id AND l2.state = 'drafted' AND l2.date BETWEEN date(e1.date, '-5 days') AND date(e1.date, '+5 days')
        AND l2.amount = j.debit - j.credit AND l2.entry_id <> e1.id
      JOIN journal_entries e2 ON e2.id = l2.entry_id
      WHERE e1.reversal_of IS NULL AND e2.reversal_of IS NULL
        AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reversal_of IN (e1.id, e2.id))
        AND (SELECT COUNT(*) FROM bank_lines x WHERE x.entry_id = e1.id) = 1
        AND (SELECT COUNT(*) FROM bank_lines x WHERE x.entry_id = e2.id) = 1
      ORDER BY l2.date, abs(julianday(e2.date) - julianday(e1.date))`).all() as Row[];
    const side = (lineId: string) => {
      const r = db.prepare(`SELECT l.id AS line_id, l.date, l.description, CAST(l.amount AS TEXT) AS amount, a.code, a.name, a.type, e.id AS entry_id, e.number, e.status
        FROM bank_lines l JOIN accounts a ON a.id = l.account_id JOIN journal_entries e ON e.id = l.entry_id WHERE l.id = ?`).get(lineId) as Row;
      return { lineId: r.line_id as string, entryId: r.entry_id as string, number: (r.number as number | null) ?? null, status: r.status as string, date: r.date as string,
        description: r.description as string, account: `${r.code} ${r.name}`, accountType: r.type as string, amount: num(r.amount) };
    };
    const rank = (x: ReturnType<typeof side>) => (x.status === 'posted' ? 4 : 0) + (x.accountType === 'asset' ? 2 : 0) + (x.amount < 0n ? 1 : 0);
    const used = new Set<string>();
    // the kept entry has to be able to stand for the dropped copy's line: it moves that account by that amount
    const covers = (keep: ReturnType<typeof side>, drop: ReturnType<typeof side>, dropAccount: string) =>
      num((db.prepare('SELECT COALESCE(SUM(debit) - SUM(credit), 0) AS n FROM journal_lines WHERE entry_id = ? AND account_id = ?').get(keep.entryId, dropAccount) as Row).n) === drop.amount;
    const accountOf = (lineId: string) => (db.prepare('SELECT account_id FROM bank_lines WHERE id = ?').get(lineId) as Row).account_id as string;
    const out: { keep: ReturnType<typeof side>; drop: ReturnType<typeof side>; sameAccounts: boolean }[] = [];
    for (const r of found) {
      const a = r.e1 as string, b = r.e2 as string;
      if (used.has(a) || used.has(b) || !isTransfer(a) || !isTransfer(b)) continue;
      used.add(a); used.add(b);
      const x = side(r.l1 as string), y = side(r.l2 as string);
      // x covers y by how the pair was found; y covers x only when the two entries name the same two accounts
      const sameAccounts = covers(y, x, accountOf(x.lineId));
      out.push(!sameAccounts || rank(x) >= rank(y) ? { keep: x, drop: y, sameAccounts } : { keep: y, drop: x, sameAccounts });
    }
    return out;
  }

  const sideDto = ({ amount, accountType: _type, ...x }: ReturnType<typeof enteredTwice>[number]['keep']) => ({ ...x, amount: show(amount < 0n ? -amount : amount) });
  function listEnteredTwice() {
    return enteredTwice().map((p) => ({ keep: sideDto(p.keep), drop: sideDto(p.drop), sameAccounts: p.sameAccounts }));
  }

  /** Takes the second copy of each chosen pair out of the books and lets its statement line stand on the first. All of them or none. */
  function fixEnteredTwice(input: unknown) {
    requirePerm('bank.write');
    const a = ctx.validate(bankTwiceFixInput, input);
    return tx(() => {
      const now = new Map(enteredTwice().map((p) => [`${p.keep.entryId}|${p.drop.entryId}`, p]));
      let reversed = 0, deleted = 0;
      for (const chosen of a.pairs) {
        const p = now.get(`${chosen.keepEntryId}|${chosen.dropEntryId}`);
        if (!p) throw refuse(409, 'not_a_pair', 'One of those pairs has changed since the list was shown. Open the list again.');
        try {
          if (p.drop.status === 'draft') { undoLine(p.drop.lineId); deleted++; }
          else { ctx.ops().reverseEntry(p.drop.entryId); undoLine(p.drop.lineId); reversed++; }
          matchLine(p.drop.lineId, { entryId: p.keep.entryId });
        } catch (e) {
          if (e instanceof ApiError) throw refuse(e.status, e.code, `${p.drop.date} ${p.drop.description.slice(0, 40)}: ${e.message}`, e.issues);
          throw e;
        }
      }
      ctx.log('bank_lines', 'batch', 'fix_entered_twice', { reversed, deleted });
      return { reversed, deleted };
    });
  }

  function healthProblems(): { totals: string[]; links: string[]; twice: string[] } {
    const totals: string[] = [];
    const links: string[] = [];
    for (const s of db.prepare(
      `SELECT s.id, s.filename, CAST(s.opening_balance + s.skipped_amount + COALESCE((SELECT SUM(amount) FROM bank_lines WHERE statement_id = s.id), 0) - s.closing_balance AS TEXT) AS diff,
              s.line_count, (SELECT COUNT(*) FROM bank_lines WHERE statement_id = s.id) AS n FROM bank_statements s`).all() as Row[]) {
      if (s.n !== s.line_count) totals.push(`${s.filename}: it says ${s.line_count} lines but holds ${s.n}`);
      else if (num(s.diff) !== 0n) totals.push(`${s.filename}: opening balance plus its lines is ${show(num(s.diff))} away from the closing balance`);
    }
    for (const r of db.prepare(
      `SELECT l.id, l.date, l.state, CAST(l.amount AS TEXT) AS amount, l.account_id, l.payment_id, l.bill_payment_id, l.entry_id,
              p.status AS p_status, p.account_id AS p_account, CAST(p.amount AS TEXT) AS p_amount,
              bp.status AS bp_status, bp.account_id AS bp_account, CAST(bp.amount AS TEXT) AS bp_amount,
              e.status AS e_status,
              CAST((SELECT COALESCE(SUM(jl.debit) - SUM(jl.credit), 0) FROM journal_lines jl WHERE jl.entry_id = l.entry_id AND jl.account_id = l.account_id) AS TEXT) AS e_net
       FROM bank_lines l LEFT JOIN payments p ON p.id = l.payment_id LEFT JOIN bill_payments bp ON bp.id = l.bill_payment_id LEFT JOIN journal_entries e ON e.id = l.entry_id
       WHERE l.state IN ('matched','drafted')`).all() as Row[]) {
      const where = `the line of ${r.date} for ${show(num(r.amount))}`;
      if (r.payment_id && (r.p_status !== 'posted' || r.p_account !== r.account_id || num(r.p_amount) !== num(r.amount))) links.push(`${where} is matched to a payment that is not a posted payment into the same account for that amount`);
      if (r.bill_payment_id && (r.bp_status !== 'posted' || r.bp_account !== r.account_id || num(r.bp_amount) !== -num(r.amount))) links.push(`${where} is matched to a bill payment that is not a posted payment from the same account for that amount`);
      if (r.entry_id && !r.e_status) links.push(`${where} points to an entry that does not exist`);
      if (r.entry_id && r.e_status === 'posted' && num(r.e_net) !== num(r.amount)) links.push(`${where} was posted with an amount on the bank account that is not the bank's`);
    }
    return { totals, links, twice: enteredTwice().map(({ keep, drop }) => `entries #${keep.number ?? 'draft'} and #${drop.number ?? 'draft'} (${sideDto(keep).amount}, ${drop.date})`) };
  }

  return {
    api: {
      pdfToRead, readPdfAhead, readPdfTable, detectStatement, previewStatement, importStatement, listStatements, getStatement, statementFile, removeStatement,
      listLines, listBankRules: listRules, createBankRule: createRule, updateBankRule: updateRule, deleteBankRule: deleteRule, orderBankRules: orderRules, bankLineSuggestions: suggestions, matchBankLine: matchLine, codeBankLine: codeLine, proposeBankEntries: proposeEntries, proposeBankEntriesAsync: proposeEntriesAsync, startBankProposals: startProposals, bankProposalProgress: proposalProgress, applyBankProposals: applyProposals, ignoreBankLine: ignoreLine, undoBankLine: undoLine, listEnteredTwice, fixEnteredTwice,
    },
    undecidedCount,
    reversedCount,
    healthProblems,
  };
}
