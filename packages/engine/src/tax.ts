// The tax-year report (PLAN.md MI-66, Phase 6 of the mail-intake plan): what one company posted in a tax year, grouped by the tax
// category of each income and expense account, with a way down to the entries and the documents behind every figure.
//
// Rules this file holds:
//  * Only POSTED entries count, and the year-end closing entries are left out (they would cancel every figure).
//  * The year is the company's own fiscal year that STARTS in the year asked for (MI-35). A company whose year does not start in
//    January says so in a warning, because a return is normally one calendar year.
//  * Nothing is guessed: an account with no category is listed on its own, with its amount, and counted in a warning.
//  * Amounts are exact (integers in the program's smallest unit) and never mixed across currencies: the screen only adds companies
//    that share a currency.
import { createHash } from 'node:crypto';
import { ApiError } from './errors.ts';
import { cell } from './dataio.ts';
import { TAX_CATEGORIES, TAX_GROUPS, parseAmount, toCanonical, type TaxGroup } from '../../shared/src/index.ts';

type Row = Record<string, any>;
type Db = { prepare(sql: string): { all(...a: any[]): unknown[]; get(...a: any[]): unknown } };

export type TaxAccountLine = { accountId: string; code: string; name: string; amount: string };
export type TaxCategoryLine = { key: string; label: string; total: string; accounts: TaxAccountLine[] };
export type TaxGroupLine = { group: TaxGroup; label: string; total: string; categories: TaxCategoryLine[] };
export type TaxDocument = { kind: 'attachment' | 'mail'; id: string; filename: string; contentType: string; size: number; from: string };
export type TaxYearReport = {
  company: { name: string; currency: string };
  year: number; from: string; to: string; label: string; fiscalYearStartMonth: number;
  groups: TaxGroupLine[];
  /** Accounts that moved in the year and have no category yet: never added into any line. */
  uncategorised: { accountId: string; code: string; name: string; type: string; amount: string }[];
  totals: { businessIncome: string; cogs: string; businessExpenses: string; businessNet: string; personalIncome: string; personalDeductions: string };
  warnings: string[];
};

export function createTax(ctx: {
  db: Db; requirePerm: (p: 'read' | 'data.export') => void;
  getSettings: () => { name: string; currency: string; fiscalYearStartMonth: number };
  fyRange: (startYear: number) => { start: string; end: string; label: string };
}) {
  const { db, requirePerm, getSettings, fyRange } = ctx;

  function yearOf(input: unknown): number {
    const y = Number((input as { year?: unknown } | null)?.year);
    if (!Number.isInteger(y) || y < 1990 || y > 2200) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'year', message: 'Give the tax year, for example 2025' }]);
    return y;
  }

  function taxYearReport(input: unknown): TaxYearReport {
    requirePerm('read');
    const year = yearOf(input);
    const s = getSettings();
    const r = fyRange(year);
    const rows = db.prepare(
      `SELECT a.id, a.code, a.name, a.type, a.tax_category,
              CAST(COALESCE(SUM(l.debit), 0) AS TEXT) AS debit, CAST(COALESCE(SUM(l.credit), 0) AS TEXT) AS credit
         FROM journal_lines l
         JOIN journal_entries e ON e.id = l.entry_id AND e.status = 'posted' AND e.source <> 'year_end_close'
         JOIN accounts a ON a.id = l.account_id AND a.type IN ('revenue','expense')
        WHERE e.date >= ? AND e.date <= ?
        GROUP BY a.id ORDER BY a.code`,
    ).all(r.start, r.end) as Row[];

    const byCat = new Map<string, TaxAccountLine[]>();
    const sums = new Map<string, bigint>();
    const uncategorised: TaxYearReport['uncategorised'] = [];
    for (const a of rows) {
      const d = BigInt(a.debit); const c = BigInt(a.credit);
      const amount = a.type === 'revenue' ? c - d : d - c; // income and expense both read as positive when they behave normally
      if (!a.tax_category) { uncategorised.push({ accountId: a.id, code: a.code, name: a.name, type: a.type, amount: toCanonical(amount) }); continue; }
      if (!byCat.has(a.tax_category)) byCat.set(a.tax_category, []);
      byCat.get(a.tax_category)!.push({ accountId: a.id, code: a.code, name: a.name, amount: toCanonical(amount) });
      sums.set(a.tax_category, (sums.get(a.tax_category) ?? 0n) + amount);
    }
    const groupTotal = new Map<TaxGroup, bigint>();
    const groups: TaxGroupLine[] = TAX_GROUPS.map(({ group, label }) => {
      const categories = TAX_CATEGORIES.filter((c) => c.group === group && byCat.has(c.key)).map((c) => ({
        key: c.key, label: c.label, total: toCanonical(sums.get(c.key) ?? 0n), accounts: byCat.get(c.key)!,
      }));
      const total = TAX_CATEGORIES.filter((c) => c.group === group).reduce((t, c) => t + (sums.get(c.key) ?? 0n), 0n);
      groupTotal.set(group, total);
      return { group, label, total: toCanonical(total), categories };
    }).filter((g) => g.categories.length > 0);
    const gt = (g: TaxGroup) => groupTotal.get(g) ?? 0n;

    const warnings: string[] = [];
    if (s.fiscalYearStartMonth !== 1) warnings.push(`${s.name}: its fiscal year starts in month ${s.fiscalYearStartMonth}, so the figures cover ${r.start} to ${r.end}, not a calendar year.`);
    if (uncategorised.length > 0) warnings.push(`${s.name}: ${uncategorised.length} account${uncategorised.length === 1 ? ' has' : 's have'} no tax category and ${uncategorised.length === 1 ? 'is' : 'are'} not in any line below. Set the category on the Accounts screen.`);
    const drafts = Number((db.prepare("SELECT COUNT(*) AS n FROM journal_entries WHERE status = 'draft' AND date >= ? AND date <= ?").get(r.start, r.end) as Row).n);
    if (drafts > 0) warnings.push(`${s.name}: ${drafts} draft ${drafts === 1 ? 'entry is' : 'entries are'} dated in this year and not counted until posted.`);

    const businessNet = gt('business_income') - gt('cogs') - gt('business_expense');
    return {
      company: { name: s.name, currency: s.currency }, year, from: r.start, to: r.end, label: r.label, fiscalYearStartMonth: s.fiscalYearStartMonth,
      groups, uncategorised,
      totals: {
        businessIncome: toCanonical(gt('business_income')), cogs: toCanonical(gt('cogs')), businessExpenses: toCanonical(gt('business_expense')),
        businessNet: toCanonical(businessNet), personalIncome: toCanonical(gt('personal_income')), personalDeductions: toCanonical(gt('personal_deduction')),
      },
      warnings,
    };
  }

  /** The documents behind one entry: files on the entry, on the invoice/bill/payment it came from, and the mailed receipt it was read from. */
  function documentsOf(entryId: string): TaxDocument[] {
    const out: TaxDocument[] = [];
    const att = (sql: string, from: string, ...args: unknown[]) => {
      for (const d of db.prepare(sql).all(...args) as Row[]) out.push({ kind: 'attachment', id: d.id, filename: d.filename, contentType: d.content_type, size: Number(d.size), from });
    };
    att("SELECT id, filename, content_type, size FROM attachments WHERE parent_kind = 'journal_entry' AND parent_id = ? ORDER BY created_at, filename", 'the entry', entryId);
    const sources: [string, string, string][] = [
      ['invoice', 'invoices', 'the invoice'], ['credit_memo', 'credit_memos', 'the credit memo'], ['payment', 'payments', 'the payment'],
      ['bill', 'bills', 'the bill'], ['vendor_credit', 'vendor_credits', 'the vendor credit'], ['bill_payment', 'bill_payments', 'the bill payment'],
    ];
    for (const [kind, table, from] of sources)
      att(`SELECT id, filename, content_type, size FROM attachments WHERE parent_kind = ? AND parent_id IN (SELECT id FROM ${table} WHERE entry_id = ? OR void_entry_id = ?) ORDER BY created_at, filename`, from, kind, entryId, entryId);
    for (const d of db.prepare(
      `SELECT d.id, d.filename, d.content_type, d.size FROM mail_entry_drafts m JOIN mail_captures c ON c.id = m.capture_id JOIN mail_documents d ON d.id = c.document_id WHERE m.entry_id = ?`,
    ).all(entryId) as Row[]) out.push({ kind: 'mail', id: d.id, filename: d.filename, contentType: d.content_type, size: Number(d.size), from: 'the mailed receipt' });
    return out;
  }

  /** Every posted entry that moved one account in the tax year, each with its documents: the way down from a figure. */
  function taxEntries(input: unknown) {
    requirePerm('read');
    const year = yearOf(input);
    const accountId = String((input as { accountId?: unknown } | null)?.accountId ?? '');
    const a = db.prepare("SELECT id, code, name, type FROM accounts WHERE id = ? AND type IN ('revenue','expense')").get(accountId) as Row | undefined;
    if (!a) throw new ApiError(404, 'not_found', 'Income or expense account not found');
    const r = fyRange(year);
    const lines = db.prepare(
      `SELECT e.id AS entry_id, e.number, e.date, e.memo, e.source, CAST(SUM(l.debit) AS TEXT) AS debit, CAST(SUM(l.credit) AS TEXT) AS credit
         FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id AND e.status = 'posted' AND e.source <> 'year_end_close'
        WHERE l.account_id = ? AND e.date >= ? AND e.date <= ? GROUP BY e.id ORDER BY e.date, e.number`,
    ).all(accountId, r.start, r.end) as Row[];
    return {
      account: { id: a.id, code: a.code, name: a.name, type: a.type }, year, from: r.start, to: r.end,
      entries: lines.map((l) => {
        const d = BigInt(l.debit); const c = BigInt(l.credit);
        return { entryId: l.entry_id, number: Number(l.number), date: l.date, memo: l.memo, source: l.source, amount: toCanonical(a.type === 'revenue' ? c - d : d - c), documents: documentsOf(l.entry_id) };
      }),
    };
  }

  /** The bytes of one document of this company's books, re-checked against its stored hash. */
  function taxDocument(input: unknown) {
    requirePerm('data.export'); // a document is the evidence itself: whoever may only look at screens does not take files out (owner's rule, 2026-12-14)
    const kind = String((input as { kind?: unknown } | null)?.kind ?? '');
    const id = String((input as { id?: unknown } | null)?.id ?? '');
    const sql = kind === 'attachment' ? 'SELECT filename, content_type, size, sha256, data FROM attachments WHERE id = ?'
      : kind === 'mail' ? 'SELECT filename, content_type, size, sha256, data FROM mail_documents WHERE id = ?' : null;
    if (!sql) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'kind', message: 'attachment or mail' }]);
    const d = db.prepare(sql).get(id) as Row | undefined;
    if (!d) throw new ApiError(404, 'not_found', 'Document not found');
    // A mail document is handed over here only once it has been released; a held or rejected one is for the connector and the owner alone, through
    // the capture screens, which keep the record of who read it (mail.getCaptureFile).
    if (kind === 'mail' && !db.prepare("SELECT 1 FROM mail_captures WHERE document_id = ? AND state = 'released'").get(id)) throw new ApiError(404, 'not_found', 'Document not found');
    const bytes = Buffer.from(d.data as Buffer);
    if (bytes.length !== Number(d.size) || createHash('sha256').update(bytes).digest('hex') !== d.sha256)
      throw new ApiError(500, 'attachment_corrupt', 'This file no longer matches what was stored. Restore a backup to recover it.');
    return { filename: d.filename as string, contentType: d.content_type as string, bytes };
  }

  return { taxYearReport, taxEntries, taxDocument };
}

// ---------------------------------------------------------------- export for taxapp

const MONTH = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function periodText(r: TaxYearReport): string {
  const [fy, fm] = [Number(r.from.slice(0, 4)), Number(r.from.slice(5, 7))];
  const [ty, tm] = [Number(r.to.slice(0, 4)), Number(r.to.slice(5, 7))];
  return fy === ty ? `${MONTH[fm - 1]} - ${MONTH[tm - 1]} ${ty}` : `${MONTH[fm - 1]} ${fy} - ${MONTH[tm - 1]} ${ty}`;
}

/**
 * The year as a Profit and Loss in the layout accounting software exports and taxapp already imports (sections Income / Cost of
 * Goods Sold / Expenses / Other Income, a Total column, a Net Income line). A last column, "Tax line", carries the category chosen
 * here, so nothing has to be guessed from the account names. taxapp ignores that column today; a later version can read it.
 * Every account that moved is included, so the report's own Net Income ties to its lines.
 */
export function taxReportCsv(report: TaxYearReport, produced: string): string {
  type Section = 'income' | 'cogs' | 'expenses' | 'other';
  const items: { section: Section; name: string; amount: bigint; key: string }[] = [];
  const put = (section: Section, name: string, amount: string, key: string) => items.push({ section, name, amount: parseAmount(amount), key });
  for (const g of report.groups) for (const c of g.categories) for (const a of c.accounts)
    put(g.group === 'business_income' ? 'income' : g.group === 'cogs' ? 'cogs' : g.group === 'personal_income' ? 'other' : 'expenses', a.name, a.amount, c.key);
  for (const u of report.uncategorised) put(u.type === 'revenue' ? 'income' : 'expenses', u.name, u.amount, '');

  const out: string[][] = [[report.company.name], ['Profit and Loss'], [periodText(report)], [], ['', 'Total', 'Tax line']];
  const total: Record<Section, bigint> = { income: 0n, cogs: 0n, expenses: 0n, other: 0n };
  const section = (key: Section, title: string, totalTitle: string) => {
    const mine = items.filter((x) => x.section === key);
    if (mine.length === 0) return;
    out.push([title]);
    for (const x of mine) { out.push([x.name, toCanonical(x.amount), x.key]); total[key] += x.amount; }
    out.push([totalTitle, toCanonical(total[key])]);
  };
  section('income', 'Income', 'Total Income');
  section('cogs', 'Cost of Goods Sold', 'Total Cost of Goods Sold');
  out.push(['Gross Profit', toCanonical(total.income - total.cogs)]);
  section('expenses', 'Expenses', 'Total Expenses');
  out.push(['Net Operating Income', toCanonical(total.income - total.cogs - total.expenses)]);
  section('other', 'Other Income', 'Total Other Income');
  out.push(['Net Income', toCanonical(total.income - total.cogs - total.expenses + total.other)], [], [`Accrual Basis  ${produced}`]);
  return '﻿' + out.map((r) => r.map((c) => cell(c, true)).join(',')).join('\r\n') + '\r\n';
}
