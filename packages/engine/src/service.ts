// The engine's business logic. This is the only place that computes or decides anything.
import { appleReady, appleSupported } from './ai-suggest.ts';
import { ocrStatus } from './ocr.ts';
import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { EXPECTED_TRIGGERS, schemaProblems, type Db } from './db.ts';
import { createSales } from './sales.ts';
import { createReports, defaultCashFlow, type LedgerAccount } from './reports.ts';
import { accrualOnly } from './basis.ts';
import { createTax, taxReportCsv } from './tax.ts';
import { createTaxReturn } from './tax-return.ts';
import { createProductivity } from './productivity.ts';
import { createRecurringTimer } from './recurring-timer.ts';
import { createLogo } from './logo.ts';
import { createLoginItemSetting } from './login-item.ts';
import { renderInvoicePdf, renderStatementPdf } from './pdf.ts';
import { createAllowance } from './allowance.ts';
import { createProfile, initialsOf, shownName } from './profile.ts';
import { createDashboard, type PeriodKey } from './dashboard.ts';
import { createDataIo } from './dataio.ts';
import { createBank } from './bank.ts';
import { createReconcile } from './reconcile.ts';
import { createBillScan } from './bill-scan.ts';
import { askCloudDocument } from './ai-document.ts';
import { askCloudCleanup } from './mail-cleanup.ts';
import { createPayables } from './payables.ts';
import { createControlClearing } from './control-clearing.ts';
import { createChecks } from './checks.ts';
import { z, type ZodType } from 'zod';
import {
  accountInput,
  accountUpdateInput,
  companySettingsInput,
  createUserInput,
  fiscalYearInput,
  isoDate,
  loginInput,
  periodKey,
  reportQuery,
  setPasswordInput,
  updateUserInput,
  reopenInput,
  journalEntryInput,
  parseAmount,
  toCanonical,
  taxCategoryProblem,
  defaultTaxCategory,
  accentProblem,
  type JournalEntryInput,
} from '../../shared/src/index.ts';

export { ApiError } from './errors.ts';
import { ApiError } from './errors.ts';
import { chartWidth, codeAt, padCode, MAX_WIDTH, MIN_WIDTH } from './codes.ts';
import type { CheckpointStore } from './checkpoints.ts';
import type { SecretStore } from './secrets.ts';
import { createMicrosoftClient, type MicrosoftClient } from './mail-microsoft.ts';
import { createGraphClient, type GraphClient } from './mail-graph.ts';
import { createMail } from './mail.ts';
import { createAi } from './ai-service.ts';

/** Run a shared schema. This is the engine's own, independent re-validation of every input. */
function validate<T>(schema: ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (r.success) return r.data;
  throw new ApiError(
    422,
    'validation_failed',
    'Some fields are not valid',
    r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
  );
}

const SEED_OWNER_ID = 'user-owner';
/** Journal entry sources that belong to a sales document. They are voided from the document, never reversed by hand. */
export const DOC_SOURCES = ['invoice', 'payment', 'credit_memo', 'deposit_application', 'refund', 'write_off', 'bill', 'bill_payment', 'vendor_credit', 'prepayment_application', 'vendor_refund', 'bill_write_off', 'control_clearing'];

type Row = Record<string, any>;

export type YearClosePreview = {
  startYear: number; label: string; start: string; end: string; closed: boolean; closedAt: string | null;
  closingEntryNumber: number | null; blockers: { code: string; message: string }[];
  lines: { accountId: string; code: string; name: string; debit: string; credit: string }[];
  totalRevenue: string; totalExpenses: string; netIncome: string;
};

export type StarterTemplate = 'standard' | 'personal' | 'empty';
export type CompanyInit = { name?: string; currency?: string; fiscalYearStartMonth?: number; template?: StarterTemplate; /** A tax return file instead of books: the return's year and the taxpayer's name. */ kind?: 'books' | 'return'; taxYear?: number; filerName?: string; /** The Administrator the file starts with (already checked by the caller): their sign-in name, their names and password. */ owner?: { username: string; firstName: string | null; lastName: string | null; passwordHash: string } };

/** The starter chart of accounts for new companies. Everything here can be edited afterwards. */
const STARTER_CHARTS: Record<StarterTemplate, [string, string, 'asset' | 'liability' | 'equity' | 'revenue' | 'expense'][]> = {
  standard: [
    ['1000', 'Cash and Bank', 'asset'], ['1100', 'Accounts Receivable', 'asset'], ['1200', 'Inventory', 'asset'],
    ['1300', 'Prepaid Expenses', 'asset'], ['1350', 'Vendor Prepayments', 'asset'], ['1500', 'Equipment', 'asset'],
    ['2000', 'Accounts Payable', 'liability'], ['2100', 'Sales Tax Payable', 'liability'], ['2200', 'Accrued Expenses', 'liability'],
    ['2300', 'Credit Card', 'liability'], ['2400', 'Customer Deposits', 'liability'], ['2500', 'Loans Payable', 'liability'],
    ['3000', "Owner's Equity", 'equity'], ['3100', 'Retained Earnings', 'equity'], ['3200', "Owner's Draws", 'equity'],
    ['4000', 'Sales Revenue', 'revenue'], ['4100', 'Service Revenue', 'revenue'], ['4900', 'Other Income', 'revenue'],
    ['5000', 'Cost of Goods Sold', 'expense'],
    ['6000', 'Rent Expense', 'expense'], ['6100', 'Office Supplies', 'expense'], ['6200', 'Utilities', 'expense'],
    ['6300', 'Wages and Salaries', 'expense'], ['6400', 'Insurance', 'expense'], ['6500', 'Professional Fees', 'expense'],
    ['6600', 'Advertising', 'expense'], ['6700', 'Bank Fees', 'expense'], ['6800', 'Travel and Meals', 'expense'],
    ['6900', 'Depreciation Expense', 'expense'], ['6910', 'Bad Debt Expense', 'expense'], ['6950', 'Interest Expense', 'expense'], ['6990', 'Miscellaneous Expense', 'expense'],
  ],
  // A household (MI-39). Codes keep clear of the ones other features rely on (1100, 1350, 2000, 2400, 6910 are made on demand by the sales and purchase features;
  // 3900, 4990 and 6990 are used for balances brought forward). Spending is given no business tax line (see seedIfEmpty).
  personal: [
    ['1000', 'Checking Account', 'asset'], ['1010', 'Savings Account', 'asset'], ['1020', 'Cash on Hand', 'asset'],
    ['1500', 'Home', 'asset'], ['1600', 'Vehicles', 'asset'], ['1700', 'Retirement and Investment Accounts', 'asset'],
    ['2300', 'Credit Card', 'liability'], ['2500', 'Mortgage', 'liability'], ['2510', 'Car Loan', 'liability'], ['2520', 'Student Loan', 'liability'],
    ['3000', 'Net Worth', 'equity'],
    ['4000', 'Salary and Wages', 'revenue'], ['4100', 'Self-Employment Income', 'revenue'], ['4200', 'Interest Income', 'revenue'], ['4300', 'Dividend Income', 'revenue'],
    ['4400', 'Gifts Received', 'revenue'], ['4900', 'Other Income', 'revenue'],
    ['6000', 'Groceries', 'expense'], ['6050', 'Dining Out', 'expense'], ['6100', 'Rent', 'expense'], ['6150', 'Mortgage Interest', 'expense'],
    ['6200', 'Utilities', 'expense'], ['6250', 'Phone and Internet', 'expense'], ['6300', 'Transportation', 'expense'], ['6400', 'Insurance', 'expense'],
    ['6450', 'Medical and Dental', 'expense'], ['6500', 'Clothing', 'expense'], ['6550', 'Education', 'expense'], ['6600', 'Childcare', 'expense'],
    ['6650', 'Entertainment', 'expense'], ['6700', 'Travel', 'expense'], ['6750', 'Gifts and Donations', 'expense'], ['6800', 'Home Maintenance', 'expense'],
    ['6850', 'Subscriptions', 'expense'], ['6900', 'Personal Care', 'expense'], ['6950', 'Income Taxes Paid', 'expense'], ['6980', 'Miscellaneous Expense', 'expense'],
  ],
  empty: [],
};

type Perm = 'read' | 'data.export' | 'bank.write' | 'entries.write' | 'sales.write' | 'accounts.write' | 'periods.manage' | 'settings.manage' | 'users.manage' | 'files.manage';
const ROLE_PERMS: Record<string, Perm[]> = {
  viewer: ['read'],
  bookkeeper: ['read', 'data.export', 'bank.write', 'entries.write', 'sales.write', 'accounts.write'],
  owner: ['read', 'data.export', 'bank.write', 'entries.write', 'sales.write', 'accounts.write', 'periods.manage', 'settings.manage', 'users.manage', 'files.manage'],
};
const SESSION_HOURS = 12;
/** A sign-in that has not been used for this long ends by itself. */
const IDLE_MINUTES = 120;
const MAX_FAILED_LOGINS = 5;
const LOCK_SECONDS = 60;

// Password hashing: scrypt with the cost current guidance asks for (N = 2^17, r = 8, p = 1, about 0.4 s and 128 MB). The cost is written into every
// stored hash, so older, cheaper hashes still verify and are replaced by a current one the next time that person signs in.
const SCRYPT_N = 1 << 17;
const SCRYPT_MAXMEM = 512 * 1024 * 1024;
export function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  const h = scryptSync(pw, salt, 32, { N: SCRYPT_N, r: 8, p: 1, maxmem: SCRYPT_MAXMEM });
  return `scrypt$${SCRYPT_N}$8$1$${salt.toString('hex')}$${h.toString('hex')}`;
}
export function verifyPassword(pw: string, stored: string): boolean {
  const [kind, n, r, p, salt, hash] = stored.split('$');
  if (kind !== 'scrypt' || !hash) return false;
  const h = scryptSync(pw, Buffer.from(salt, 'hex'), hash.length / 2, { N: Number(n), r: Number(r), p: Number(p), maxmem: SCRYPT_MAXMEM });
  return timingSafeEqual(h, Buffer.from(hash, 'hex'));
}
/** True when a stored hash was made with a lower cost than today's. */
const needsRehash = (stored: string) => Number(stored.split('$')[1]) < SCRYPT_N;
const ANCHOR_EVERY = 20; // audit records between checkpoints
let dummyHash: string | null = null; // used so a missing user takes as long to reject as a wrong password

export function createService(
  db: Db,
  opts: { /** True while this computer serves other computers (hub mode): nobody is ever signed in automatically then. */ hubMode?: () => boolean; deviceId?: string; today?: () => string; clock?: () => Date; init?: CompanyInit; strictActor?: boolean; checkpoints?: CheckpointStore; secrets?: SecretStore; /** Microsoft's sign-in service; tests pass a stand-in so nothing reaches the network. */ microsoft?: MicrosoftClient; /** Reads a mailbox through Microsoft Graph; tests pass a stand-in so nothing reaches the network. */ graph?: GraphClient; /** Whether this company file is encrypted (mail is never captured into one that is not, MI-16). The workspace answers for the open file; the default is no. */ isEncrypted?: () => boolean; /** Runs work soon, after the request that asked for it (a move in a mailbox). Tests collect it to run when they choose. */ defer?: (work: () => Promise<unknown>) => void; /** Whether Apple's on-device model can be chosen on this computer. Tests on other systems pass () => true. */ appleSupported?: () => boolean } = {},
) {
  const deviceId = opts.deviceId ?? 'device-local';
  const now = () => (opts.clock ? opts.clock() : new Date()).toISOString();
  const today = opts.today ?? (() => now().slice(0, 10));

  // Who is acting. The server sets this around each request. With `strictActor` (every real company file) nothing runs without one: work that
  // outlives its request has to carry its user with it. Direct callers (tests) leave it off and act as the seeded owner.
  let actorId: string | null = null;
  const actor = () => {
    if (actorId) return actorId;
    if (opts.strictActor) throw new ApiError(401, 'login_required', 'This action has no signed-in user.');
    return SEED_OWNER_ID;
  };
  function as<T>(userId: string, fn: () => T): T {
    const prev = actorId;
    actorId = userId;
    try { return fn(); } finally { actorId = prev; }
  }
  /** While the engine host itself does work for an owner (the recurring timer), the change log is signed with this name, never with the owner's. */
  let auditAs: string | null = null;
  function asSystem<T>(userId: string, label: string, fn: () => T): T {
    const prev = auditAs;
    auditAs = label;
    try { return as(userId, fn); } finally { auditAs = prev; }
  }
  function requirePerm(p: Perm) {
    const u = db.prepare('SELECT role, active FROM users WHERE id = ?').get(actor()) as Row | undefined;
    if (!u || u.active !== 1 || !(ROLE_PERMS[u.role] ?? []).includes(p))
      throw new ApiError(403, 'forbidden', `Your role (${u?.role ?? 'unknown'}) is not allowed to do that.`);
  }

  /** A transaction. Inside another one it becomes a savepoint, so a step can fail and be undone without losing the whole job. */
  let txDepth = 0;
  /** Seal changes wait for the outermost commit, so a rolled-back close never leaves a seal behind. */
  let afterCommit: (() => void)[] = [];
  function tx<T>(fn: () => T): T {
    const name = `sp${txDepth}`;
    db.exec(txDepth === 0 ? 'BEGIN' : `SAVEPOINT ${name}`);
    txDepth++;
    try {
      const r = fn();
      txDepth--;
      db.exec(txDepth === 0 ? 'COMMIT' : `RELEASE ${name}`);
      if (txDepth === 0 && afterCommit.length) { const todo = afterCommit; afterCommit = []; for (const f of todo) { try { f(); } catch { /* the books are saved; the next check says what is missing */ } } }
      if (txDepth === 0 && opts.checkpoints && writesSinceAnchor >= ANCHOR_EVERY) { try { anchorAudit(); } catch { /* the books are saved; the next time will do */ } }
      return r;
    } catch (e) {
      txDepth--;
      if (txDepth === 0) afterCommit = [];
      db.exec(txDepth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${name}; RELEASE ${name}`);
      throw e;
    }
  }

  /** The fingerprint of an audit row: its own content plus the fingerprint of the row before it (empty for the first). */
  const auditHash = (prev: string, r: { at: string; user_id: string; device_id: string; table_name: string; record_id: string; action: string; detail: string }) =>
    createHash('sha256').update(JSON.stringify([prev, r.at, r.user_id, r.device_id, r.table_name, r.record_id, r.action, r.detail])).digest('hex');
  function log(table: string, recordId: string, action: string, detail: unknown, asUser?: string) {
    const row = { at: now(), user_id: asUser ?? auditAs ?? actor(), device_id: deviceId, table_name: table, record_id: recordId, action, detail: JSON.stringify(detail) };
    const prev = (db.prepare('SELECT hash FROM change_log WHERE hash IS NOT NULL ORDER BY id DESC LIMIT 1').get() as Row | undefined)?.hash ?? '';
    writesSinceAnchor++;
    db.prepare('INSERT INTO change_log(at, user_id, device_id, table_name, record_id, action, detail, hash) VALUES (?,?,?,?,?,?,?,?)')
      .run(row.at, row.user_id, row.device_id, row.table_name, row.record_id, row.action, row.detail, auditHash(prev, row));
  }
  /** Reads the whole chain again. Returns what is wrong (the first broken row), or null; and where the chain ends. */
  function auditChain(): { problem: string | null; rows: number; head: string } {
    let prev = '';
    let n = 0;
    let seenHashed = false;
    for (const r of db.prepare('SELECT id, at, user_id, device_id, table_name, record_id, action, detail, hash FROM change_log ORDER BY id').all() as Row[]) {
      if (r.hash == null) { if (seenHashed) return { problem: `audit record ${r.id} has no fingerprint`, rows: n, head: prev }; continue; }
      seenHashed = true;
      if (auditHash(prev, r as any) !== r.hash) return { problem: `audit record ${r.id} does not match its fingerprint, or a record before it was removed or changed`, rows: n, head: prev };
      prev = r.hash; n++;
    }
    return { problem: null, rows: n, head: prev };
  }
  /** The fingerprint of the nth chained record (1 is the first), or null when the chain is shorter. */
  const chainHashAt = (n: number): string | null =>
    (db.prepare('SELECT hash FROM change_log WHERE hash IS NOT NULL ORDER BY id LIMIT 1 OFFSET ?').get(n - 1) as Row | undefined)?.hash as string | null ?? null;
  /**
   * Compares the chain with the checkpoints kept outside the file: every one must still be exactly where it was written down.
   * Returns what is wrong, or null (also when this setup keeps no checkpoints).
   */
  function checkAnchors(): { problem: string | null; count: number } {
    const store = opts.checkpoints;
    if (!store) return { problem: null, count: 0 };
    const list = store.load();
    const kept = store.newestKept();
    if (kept && !list.some((c) => c.genuine && c.rows >= kept.rows && (c.rows > kept.rows || c.head === kept.head)))
      return { problem: `the checkpoints kept outside the company file were cut back or removed (the keychain remembers ${kept.rows} records)`, count: list.length };
    const forged = list.find((c) => !c.genuine);
    if (forged) return { problem: `a checkpoint kept outside the company file (after ${forged.rows} records) was changed`, count: list.length };
    for (const c of list) {
      const have = chainHashAt(c.rows);
      if (have === null) return { problem: `the audit trail was cut short: ${c.rows} records were written down on ${c.at.slice(0, 10)} but the file has fewer`, count: list.length };
      if (have !== c.head) return { problem: `the audit trail was rewritten: record ${c.rows} is not the one written down on ${c.at.slice(0, 10)}`, count: list.length };
    }
    return { problem: null, count: list.length };
  }
  // ---------- period seals (docs/PLAN-ADDENDUM.md B3) ----------
  /** A fingerprint of everything posted in a month: entry number, date, memo and every line. Any later change to posted data in a closed month alters it. */
  function periodFingerprint(key: string): string {
    const h = createHash('sha256');
    const rows = db.prepare(`SELECT e.number, e.date, e.memo, e.source, l.line_no, l.account_id, CAST(l.debit AS TEXT) AS debit, CAST(l.credit AS TEXT) AS credit, l.memo AS lmemo
      FROM journal_entries e LEFT JOIN journal_lines l ON l.entry_id = e.id WHERE e.status = 'posted' AND substr(e.date, 1, 7) = ? ORDER BY e.number, l.line_no`).all(key) as Row[];
    for (const r of rows) h.update(JSON.stringify([r.number, r.date, r.memo, r.source, r.line_no, r.account_id, r.debit, r.credit, r.lmemo])).update('\n');
    return h.digest('hex');
  }
  const sealPeriod = (key: string) => { const store = opts.checkpoints; if (store) afterCommit.push(() => store.saveSeal(key, periodFingerprint(key), now())); };
  const unsealPeriod = (key: string) => { const store = opts.checkpoints; if (store) afterCommit.push(() => store.dropSeal(key)); };
  /** Every closed month must still hold exactly what it held when it was closed. */
  function checkSeals(): { problem: string | null; count: number } {
    const store = opts.checkpoints;
    if (!store) return { problem: null, count: 0 };
    const seals = store.loadSeals();
    const problems: string[] = [];
    for (const sl of seals) {
      if (!sl.genuine) { problems.push(`the seal of ${sl.period} kept outside the file was changed`); continue; }
      const st = db.prepare('SELECT status FROM periods WHERE key = ?').get(sl.period) as Row | undefined;
      if (st?.status !== 'closed') { problems.push(`${sl.period} was reopened without the program's record`); continue; }
      if (periodFingerprint(sl.period) !== sl.fingerprint) problems.push(`posted entries of ${sl.period} changed after it was closed`);
    }
    return { problem: problems.length ? problems.slice(0, 3).join('; ') : null, count: seals.length };
  }

  /**
   * The owner accepts the file as it stands. For a file that was moved to another computer: the notes kept outside it were signed with that other
   * computer's key, so they cannot be proved genuine here. This is allowed only when nothing contradicts the file: the whole chain still adds up,
   * every note (signed by this computer or not) still sits exactly where it says in the chain, so does the keychain's memory of the newest one,
   * and every closed month still holds what was sealed. Then the owner gives their own password and a reason; the acceptance is written into the
   * audit trail, and fresh notes and seals are made with this computer's key. A note that DOES contradict the file is real evidence and is never accepted.
   */
  function acceptOutsideCheckpoints(input: unknown, confirm?: string | null) {
    requirePerm('users.manage');
    const { reason } = validate(reopenInput, input);
    const store = opts.checkpoints;
    if (!store) throw new ApiError(409, 'no_checkpoints', 'This setup keeps no checkpoints outside the company file, so there is nothing to accept.');
    if (checkAnchors().problem === null && checkSeals().problem === null) throw new ApiError(409, 'nothing_to_accept', 'Nothing needs accepting: the checkpoints kept outside the company file agree with it.');
    const chain = auditChain();
    if (chain.problem) throw new ApiError(409, 'audit_chain_broken', `The audit trail inside the file does not add up (${chain.problem}), so it cannot be accepted. Restore a good backup.`);
    const notes = store.load();
    for (const c of notes) {
      const have = chainHashAt(c.rows);
      if (have === null) throw new ApiError(409, 'contradicted', `The audit trail was cut short: ${c.rows} records were written down on ${c.at.slice(0, 10)} but the file has fewer. That is not a moved file, so it cannot be accepted. Find the newer copy, or restore a good backup.`);
      if (have !== c.head) throw new ApiError(409, 'contradicted', `The audit trail was rewritten: record ${c.rows} is not the one written down on ${c.at.slice(0, 10)}. That is not a moved file, so it cannot be accepted. Restore a good backup.`);
    }
    const kept = store.newestKept();
    if (kept) {
      const have = chainHashAt(kept.rows);
      if (have === null || have !== kept.head) throw new ApiError(409, 'contradicted', `The keychain remembers ${kept.rows} records that this file does not have, so it cannot be accepted. Find the newer copy, or restore a good backup.`);
    }
    const seals = store.loadSeals();
    for (const sl of seals) {
      const st = db.prepare('SELECT status FROM periods WHERE key = ?').get(sl.period) as Row | undefined;
      if (st?.status !== 'closed' || periodFingerprint(sl.period) !== sl.fingerprint)
        throw new ApiError(409, 'contradicted', `${sl.period} no longer holds what was sealed when it was closed, so the file cannot be accepted. Restore a good backup.`);
    }
    confirmSelf(confirm, 'accept_outside_checkpoints');
    tx(() => log('company_file', '1', 'accept_outside_checkpoints', { reason, notes: notes.length, notesNotSignedHere: notes.filter((c) => !c.genuine).length, seals: seals.length, sealsNotSignedHere: seals.filter((c) => !c.genuine).length }));
    store.forgetNotes();
    for (const sl of seals) store.saveSeal(sl.period, sl.fingerprint, sl.at);
    anchorAudit();
    return { accepted: true as const };
  }

  /** Writes down where the chain stands now, but only when the newest checkpoint still holds (a damaged trail is never blessed). */
  let writesSinceAnchor = 0;
  function anchorAudit(whole = false): void {
    const store = opts.checkpoints;
    if (!store) return;
    if (whole && auditChain().problem) return; // opening a file: the whole trail must be sound before it is written down
    if (whole) { // months closed before there were seals (or in a file just restored) are sealed now, while the trail is sound
      const have = new Set(store.loadSeals().map((x) => x.period));
      for (const r of db.prepare("SELECT key FROM periods WHERE status = 'closed'").all() as Row[]) if (!have.has(r.key as string)) store.saveSeal(r.key as string, periodFingerprint(r.key as string), now());
    }
    const list = store.load();
    const last = list[list.length - 1];
    if (last && (!last.genuine || chainHashAt(last.rows) !== last.head)) return;
    const row = db.prepare('SELECT COUNT(*) AS n FROM change_log WHERE hash IS NOT NULL').get() as Row;
    const rows = Number(row.n);
    if (rows === 0 || (last && last.rows === rows)) return;
    const head = chainHashAt(rows);
    if (head) store.save(rows, head, now());
    writesSinceAnchor = 0;
  }

  // ---------- setup / seed ----------
  function seedIfEmpty() {
    const has = db.prepare('SELECT COUNT(*) AS n FROM company_settings').get() as Row;
    if (Number(has.n) > 0) return;
    const init = { name: 'My Company', currency: 'USD', fiscalYearStartMonth: 1, template: 'standard' as StarterTemplate, ...opts.init };
    tx(() => {
      db.prepare("INSERT INTO users(id, name, username, role, active, created_at) VALUES (?, 'owner', 'owner', 'owner', 1, ?)").run(SEED_OWNER_ID, now());
      db.prepare(
        `INSERT INTO company_settings(id, name, currency, fiscal_year_start_month, amount_decimals, unit_decimals,
           tax_rounding, date_format, number_format, product_name, accent_color, auto_sign_in_user_id, updated_at, kind)
         VALUES (1, ?, ?, ?, 2, 2, 'line', 'MM/DD/YYYY', 'us', 'Bookkeeping', '#2563eb', ?, ?, ?)`,
      ).run(init.name, init.currency, init.fiscalYearStartMonth, SEED_OWNER_ID, now(), init.kind ?? 'books');
      if (init.owner) { // the Administrator chosen in the first-launch wizard: their own password from the start, and no automatic sign-in for anyone
        const ow = init.owner;
        db.prepare('UPDATE users SET username = ?, first_name = ?, last_name = ?, name = ?, password_hash = ? WHERE id = ?').run(ow.username, ow.firstName, ow.lastName, shownName(ow.firstName, ow.lastName, ow.username), ow.passwordHash, SEED_OWNER_ID);
        db.prepare('UPDATE company_settings SET auto_sign_in_user_id = NULL WHERE id = 1').run();
        log('users', SEED_OWNER_ID, 'create_owner', { username: ow.username, passwordSet: true }, SEED_OWNER_ID);
      }
      if (init.kind === 'return') taxReturn.start(init.taxYear as number, init.filerName as string); // a return has no chart of accounts
      else for (const [code, name, type] of STARTER_CHARTS[init.template]) insertAccount({ code, name, type, ...(init.template === 'personal' && type === 'expense' ? { taxCategory: null } : {}) }); // household spending is not a business expense: no Schedule C line
    });
  }

  // ---------- settings ----------
  const settingsFromRow = (r: Row) => ({
    name: r.name,
    currency: r.currency,
    fiscalYearStartMonth: Number(r.fiscal_year_start_month),
    amountDecimals: Number(r.amount_decimals),
    unitDecimals: Number(r.unit_decimals),
    taxRounding: r.tax_rounding,
    dateFormat: r.date_format,
    numberFormat: r.number_format,
    productName: r.product_name,
    kind: (r.kind ?? 'books') as 'books' | 'return',
    accentColor: r.accent_color,
    logoVersion: logo.version(),
    appleIntelligence: Number(r.apple_intelligence) === 1,
    aiRemote: r.ai_remote as 'none' | 'anthropic' | 'openai',
    aiModel: r.ai_model as string,
    aiMaxLines: Number(r.ai_max_lines),
    retainedEarningsAccountId: (r.retained_earnings_account_id ?? '') as string,
    receivablesAccountId: (r.receivables_account_id ?? '') as string,
    depositsAccountId: (r.deposits_account_id ?? '') as string,
    badDebtAccountId: (r.bad_debt_account_id ?? '') as string,
    allowanceAccountId: (r.allowance_account_id ?? '') as string,
    invoicePrefix: r.invoice_prefix as string,
    paymentPrefix: r.payment_prefix as string,
    creditMemoPrefix: r.credit_memo_prefix as string,
    refundPrefix: r.refund_prefix as string,
    writeoffPrefix: r.writeoff_prefix as string,
    defaultTermsDays: Number(r.default_terms_days),
    payablesAccountId: (r.payables_account_id ?? '') as string,
    prepaymentsAccountId: (r.prepayments_account_id ?? '') as string,
    billPrefix: r.bill_prefix as string,
    billPaymentPrefix: r.bill_payment_prefix as string,
    vendorCreditPrefix: r.vendor_credit_prefix as string,
    vendorRefundPrefix: r.vendor_refund_prefix as string,
    billWriteoffPrefix: r.bill_writeoff_prefix as string,
    billWriteoffAccountId: (r.bill_writeoff_account_id ?? '') as string,
  });

  function getSettings() {
    const locked = Number((db.prepare('SELECT (SELECT COUNT(*) FROM invoices) + (SELECT COUNT(*) FROM credit_memos) + (SELECT COUNT(*) FROM payments) AS n').get() as Row).n) > 0;
    const plocked = Number((db.prepare('SELECT (SELECT COUNT(*) FROM bills) + (SELECT COUNT(*) FROM vendor_credits) + (SELECT COUNT(*) FROM bill_payments) AS n').get() as Row).n) > 0;
    return { ...settingsFromRow(db.prepare('SELECT * FROM company_settings WHERE id = 1').get() as Row), salesAccountsLocked: locked, payablesAccountsLocked: plocked };
  }

  function updateSettings(input: unknown) {
    requirePerm('settings.manage');
    const s = validate(companySettingsInput, input);
    const before = getSettings();
    const re = db.prepare('SELECT type, archived FROM accounts WHERE id = ?').get(s.retainedEarningsAccountId) as Row | undefined;
    if (!re || re.type !== 'equity' || re.archived === 1)
      throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'retainedEarningsAccountId', message: 'Choose an active equity account' }]);
    const wantType: [keyof typeof s, string, string][] = [
      ['receivablesAccountId', 'asset', 'an active asset account'], ['depositsAccountId', 'liability', 'an active liability account'], ['badDebtAccountId', 'expense', 'an active expense account'],
    ];
    for (const [key, type, words] of wantType) {
      const a = db.prepare('SELECT type, archived FROM accounts WHERE id = ?').get(s[key] as string) as Row | undefined;
      if (!a || a.type !== type || a.archived === 1)
        throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: key, message: `Choose ${words}` }]);
    }
    for (const [key, type, words] of [['payablesAccountId', 'liability', 'an active liability account'], ['prepaymentsAccountId', 'asset', 'an active asset account']] as const) {
      const a = db.prepare('SELECT type, archived FROM accounts WHERE id = ?').get(s[key] as string) as Row | undefined;
      if (!a || a.type !== type || a.archived === 1)
        throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: key, message: `Choose ${words}` }]);
    }
    if (new Set([s.receivablesAccountId, s.depositsAccountId, s.badDebtAccountId, s.retainedEarningsAccountId, s.payablesAccountId, s.prepaymentsAccountId]).size !== 6)
      throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'payablesAccountId', message: 'Receivables, customer deposits, payables, vendor prepayments, bad debt and retained earnings must be six different accounts' }]);
    if ((before.payablesAccountId !== s.payablesAccountId || before.prepaymentsAccountId !== s.prepaymentsAccountId)
      && (db.prepare('SELECT (SELECT COUNT(*) FROM bills) + (SELECT COUNT(*) FROM vendor_credits) + (SELECT COUNT(*) FROM bill_payments) AS n').get() as Row).n > 0)
      throw new ApiError(409, 'payables_accounts_locked', 'The payables and vendor prepayments accounts cannot change once purchase documents exist.');
    const sched = (before.receivablesAccountId !== s.receivablesAccountId || before.depositsAccountId !== s.depositsAccountId);
    if (sched && (db.prepare('SELECT (SELECT COUNT(*) FROM invoices) + (SELECT COUNT(*) FROM credit_memos) + (SELECT COUNT(*) FROM payments) AS n').get() as Row).n > 0)
      throw new ApiError(409, 'sales_accounts_locked', 'The receivables and customer deposits accounts cannot change once sales documents exist.');
    for (const [key, label] of [['receivablesAccountId', 'Accounts receivable'], ['depositsAccountId', 'Customer deposits'], ['payablesAccountId', 'Accounts payable'], ['prepaymentsAccountId', 'Vendor prepayments']] as const) {
      const c = db.prepare('SELECT cash_flow, code FROM accounts WHERE id = ?').get(s[key] as string) as Row;
      if (c.cash_flow !== 'operating')
        throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: key, message: `${label} must be an account whose cash flow class is operating. Change it on the Accounts screen first (account ${c.code}).` }]);
    }
    if (s.amountDecimals < before.amountDecimals) {
      const step = 10 ** (6 - s.amountDecimals);
      const fine = Number((db.prepare('SELECT (SELECT COUNT(*) FROM invoice_balances WHERE balance % @s <> 0) + (SELECT COUNT(*) FROM payment_remainders WHERE remainder % @s <> 0) + (SELECT COUNT(*) FROM credit_remainders WHERE remainder % @s <> 0) + (SELECT COUNT(*) FROM bill_balances WHERE balance % @s <> 0) + (SELECT COUNT(*) FROM bill_payment_remainders WHERE remainder % @s <> 0) + (SELECT COUNT(*) FROM vendor_credit_remainders WHERE remainder % @s <> 0) AS n').get({ s: step } as any) as Row).n);
      if (fine > 0)
        throw new ApiError(409, 'amounts_in_progress', `${fine} open invoice(s), payment(s) or credit memo(s) have amounts finer than ${s.amountDecimals} decimal places. Settle them first, or keep the current setting.`);
    }
    if (s.fiscalYearStartMonth !== before.fiscalYearStartMonth && (db.prepare('SELECT COUNT(*) AS n FROM fiscal_years').get() as Row).n > 0)
      throw new ApiError(409, 'fiscal_year_locked', 'The fiscal year start month cannot change once a fiscal year has been closed.');
    if (s.appleIntelligence && !before.appleIntelligence && !(opts.appleSupported ?? appleSupported)()) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'appleIntelligence', message: 'Apple Intelligence is only available on a Mac.' }]);
    if (s.appleIntelligence && s.aiRemote !== 'none') throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'aiRemote', message: 'Only one AI can be in use: Apple Intelligence or an outside service.' }]);
    if (s.aiRemote !== before.aiRemote || s.aiModel !== before.aiModel) ai.checkChoice(s.aiRemote, s.aiModel); // an outside service needs a key on this computer, an agreement and a model
    // A brand colour nobody can read (white button text and links under 4.5 to 1) is refused when it is CHANGED to; one saved before this rule does not block other settings, and the screens adjust it.
    if (s.accentColor.toLowerCase() !== before.accentColor.toLowerCase()) {
      const why = accentProblem(s.accentColor);
      if (why) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'accentColor', message: why }]);
    }
    const posted = db.prepare("SELECT COUNT(*) AS n FROM journal_entries WHERE status = 'posted'").get() as Row;
    tx(() => {
      db.prepare(
        `UPDATE company_settings SET name=?, currency=?, fiscal_year_start_month=?, amount_decimals=?, unit_decimals=?,
           tax_rounding=?, date_format=?, number_format=?, product_name=?, accent_color=?, apple_intelligence=?, ai_remote=?, ai_model=?, ai_max_lines=?, retained_earnings_account_id=?,
           receivables_account_id=?, deposits_account_id=?, bad_debt_account_id=?, invoice_prefix=?, payment_prefix=?, credit_memo_prefix=?,
           refund_prefix=?, writeoff_prefix=?, default_terms_days=?, payables_account_id=?, prepayments_account_id=?, bill_prefix=?, bill_payment_prefix=?,
           vendor_credit_prefix=?, vendor_refund_prefix=?, updated_at=? WHERE id = 1`,
      ).run(
        s.name, s.currency, s.fiscalYearStartMonth, s.amountDecimals, s.unitDecimals, s.taxRounding,
        s.dateFormat, s.numberFormat, s.productName, s.accentColor, s.appleIntelligence ? 1 : 0, s.aiRemote, s.aiRemote !== 'none' ? s.aiModel : '', s.aiMaxLines, s.retainedEarningsAccountId,
        s.receivablesAccountId, s.depositsAccountId, s.badDebtAccountId, s.invoicePrefix, s.paymentPrefix, s.creditMemoPrefix,
        s.refundPrefix, s.writeoffPrefix, s.defaultTermsDays, s.payablesAccountId, s.prepaymentsAccountId, s.billPrefix, s.billPaymentPrefix,
        s.vendorCreditPrefix, s.vendorRefundPrefix, now(),
      );
      log('company_settings', '1', 'update', { before, after: s });
    });
    const warnings: string[] = [];
    if (Number(posted.n) > 0 && before.amountDecimals !== s.amountDecimals)
      warnings.push('Decimal places changed. Applies to new entries only. Posted entries keep their stored amounts.');
    if (Number(posted.n) > 0 && before.currency !== s.currency)
      warnings.push('Currency changed on a company that already has posted entries. Amounts were not converted.');
    return { settings: getSettings(), warnings };
  }

  // ---------- accounts ----------
  const accountFromRow = (r: Row) => ({
    id: r.id, code: r.code, name: r.name, type: r.type, normalBalance: r.normal_balance, archived: r.archived === 1,
    hasHistory: Number(r.has_history ?? 0) === 1,
    hasBalance: Number(r.has_balance ?? 0) === 1,
    isRetainedEarnings: Number(r.is_retained_earnings ?? 0) === 1,
    cashFlow: (r.cash_flow ?? null) as string | null,
    taxCategory: (r.tax_category ?? null) as string | null,
    isControl: Number(r.is_control ?? 0) === 1,
  });
  const ACCOUNT_SQL = `SELECT a.*, EXISTS(SELECT 1 FROM journal_lines l WHERE l.account_id = a.id) AS has_history,
    COALESCE((SELECT SUM(l.debit) - SUM(l.credit) FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id AND e.status = 'posted'
              WHERE l.account_id = a.id), 0) <> 0 AS has_balance,
    EXISTS(SELECT 1 FROM company_settings s WHERE s.retained_earnings_account_id = a.id) AS is_retained_earnings,
    EXISTS(SELECT 1 FROM company_settings s WHERE a.id IN (s.receivables_account_id, s.deposits_account_id, s.payables_account_id, s.prepayments_account_id)) AS is_control FROM accounts a`;

  function insertAccount(a: { code: string; name: string; type: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense'; cashFlow?: string; taxCategory?: string | null }) {
    const id = randomUUID();
    const normal = a.type === 'asset' || a.type === 'expense' ? 'debit' : 'credit';
    db.prepare('INSERT INTO accounts(id, code, name, type, normal_balance, created_at, cash_flow, tax_category) VALUES (?,?,?,?,?,?,?,?)').run(
      id, a.code, a.name, a.type, normal, now(), a.cashFlow ?? defaultCashFlow(a.type, a.name),
      a.taxCategory === undefined ? defaultTaxCategory(a.type, a.name) : a.taxCategory,
    );
    return id;
  }

  function listAccounts() {
    return (db.prepare(`${ACCOUNT_SQL} ORDER BY a.code`).all() as Row[]).map(accountFromRow);
  }

  function createAccount(input: unknown) {
    requirePerm('accounts.write');
    const a = validate(accountInput, input);
    const dup = db.prepare('SELECT 1 FROM accounts WHERE code = ?').get(a.code);
    if (dup) throw new ApiError(409, 'duplicate_code', `Account code ${a.code} already exists`);
    if (a.cashFlow !== undefined) { // the same rule as changing it later: only what fits the type
      const allowed = a.type === 'asset' ? ['cash', 'operating', 'investing'] : a.type === 'liability' ? ['operating', 'financing'] : a.type === 'equity' ? ['financing'] : [];
      if (!allowed.includes(a.cashFlow))
        throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'cashFlow', message: allowed.length ? `A ${a.type} account can be ${allowed.join(', ')}` : `A ${a.type} account has no place on the cash flow statement` }]);
    }
    if (a.taxCategory !== undefined && a.taxCategory !== '') {
      const why = taxCategoryProblem(a.type, a.taxCategory);
      if (why) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'taxCategory', message: why }]);
    }
    return tx(() => {
      const id = insertAccount({ ...a, taxCategory: a.taxCategory === '' ? null : a.taxCategory });
      log('accounts', id, 'create', a);
      return accountFromRow(db.prepare(`${ACCOUNT_SQL} WHERE a.id = ?`).get(id) as Row);
    });
  }

  // ---------- journal entries ----------
  function loadEntry(id: string) {
    const e = db.prepare('SELECT * FROM journal_entries WHERE id = ?').get(id) as Row | undefined;
    if (!e) throw new ApiError(404, 'not_found', 'Journal entry not found');
    const lines = db
      .prepare(
        `SELECT l.id, l.line_no, l.account_id, a.code AS account_code, a.name AS account_name,
                CAST(l.debit AS TEXT) AS debit, CAST(l.credit AS TEXT) AS credit, l.memo
         FROM journal_lines l JOIN accounts a ON a.id = l.account_id
         WHERE l.entry_id = ? ORDER BY l.line_no`,
      )
      .all(id) as Row[];
    const rb = db.prepare('SELECT number FROM journal_entries WHERE reversal_of = ?').get(id) as Row | undefined;
    let d = 0n;
    let c = 0n;
    const outLines = lines.map((l) => {
      d += BigInt(l.debit);
      c += BigInt(l.credit);
      return {
        id: l.id, lineNo: Number(l.line_no), accountId: l.account_id, accountCode: l.account_code,
        accountName: l.account_name, debit: toCanonical(BigInt(l.debit)), credit: toCanonical(BigInt(l.credit)), memo: l.memo,
      };
    });
    return {
      id: e.id,
      number: e.number === null ? null : Number(e.number),
      date: e.date,
      memo: e.memo,
      status: e.status as 'draft' | 'posted',
      reversalOf: e.reversal_of as string | null,
      reversedBy: rb ? Number(rb.number) : null,
      source: e.source,
      createdAt: e.created_at,
      postedAt: e.posted_at as string | null,
      totalDebit: toCanonical(d),
      totalCredit: toCanonical(c),
      lines: outLines,
      /** The bank and card statement lines this entry stands for: a transfer can be on two. */
      onStatements: (db.prepare(`SELECT b.id, b.date, b.description, CAST(b.amount AS TEXT) AS amount, a.code, a.name, s.filename
          FROM bank_lines b JOIN accounts a ON a.id = b.account_id JOIN bank_statements s ON s.id = b.statement_id
          WHERE b.entry_id = ? ORDER BY b.date, a.code`).all(id) as Row[]).map((r) => ({
        lineId: r.id as string, date: r.date as string, description: r.description as string, amount: toCanonical(BigInt(r.amount as string)), account: `${r.code} ${r.name}`, filename: r.filename as string,
      })),
    };
  }

  function listEntries(status?: string) {
    const rows = (status
      ? db.prepare('SELECT id FROM journal_entries WHERE status = ? ORDER BY date DESC, COALESCE(number, 1e18) DESC, created_at DESC').all(status)
      : db.prepare('SELECT id FROM journal_entries ORDER BY date DESC, COALESCE(number, 1e18) DESC, created_at DESC').all()) as Row[];
    return rows.map((r) => loadEntry(r.id));
  }

  function parseEntry(input: unknown): JournalEntryInput {
    const places = getSettings().amountDecimals;
    const entry = validate(journalEntryInput(places), input);
    const ids = new Set(entry.lines.map((l) => l.accountId));
    const st = getSettings();
    for (const id of ids) {
      if (id === st.receivablesAccountId || id === st.depositsAccountId || id === st.payablesAccountId || id === st.prepaymentsAccountId) {
        const a = db.prepare('SELECT code, name FROM accounts WHERE id = ?').get(id) as Row;
        throw new ApiError(422, 'control_account', `${a.code} ${a.name} is maintained by sales and purchase documents. Use those instead of a manual entry.`, [{ path: 'lines', message: `${a.name} cannot be used in a manual entry` }]);
      }
      const acc = db.prepare('SELECT archived FROM accounts WHERE id = ?').get(id) as Row | undefined;
      if (!acc) throw new ApiError(422, 'validation_failed', 'Unknown account', [{ path: 'lines', message: `Account ${id} does not exist` }]);
      if (acc.archived === 1)
        throw new ApiError(422, 'validation_failed', 'Archived account', [{ path: 'lines', message: 'An archived account cannot be used in new entries' }]);
    }
    return entry;
  }

  /** Totals for a form, computed by the engine so the UI never does accounting math. */
  function previewEntry(input: unknown) {
    const places = getSettings().amountDecimals;
    const parsed = journalEntryInput(places).safeParse(input);
    if (!parsed.success)
      return {
        valid: false,
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        totalDebit: null, totalCredit: null, difference: null, balanced: false, periodClosed: false,
      };
    let d = 0n;
    let c = 0n;
    for (const l of parsed.data.lines) {
      d += parseAmount(l.debit);
      c += parseAmount(l.credit);
    }
    return {
      valid: true, issues: [], totalDebit: toCanonical(d), totalCredit: toCanonical(c),
      difference: toCanonical(d - c), balanced: d === c, periodClosed: isPeriodClosed(parsed.data.date),
    };
  }

  function writeLines(entryId: string, entry: JournalEntryInput) {
    const ins = db.prepare(
      'INSERT INTO journal_lines(id, entry_id, line_no, account_id, debit, credit, memo) VALUES (?,?,?,?,?,?,?)',
    );
    entry.lines.forEach((l, i) => {
      ins.run(randomUUID(), entryId, i + 1, l.accountId, parseAmount(l.debit), parseAmount(l.credit), l.memo);
    });
  }

  function createDraft(input: unknown) {
    requirePerm('entries.write');
    const entry = parseEntry(input);
    return tx(() => {
      const id = randomUUID();
      db.prepare(
        `INSERT INTO journal_entries(id, date, memo, status, created_by, device_id, created_at)
         VALUES (?,?,?, 'draft', ?, ?, ?)`,
      ).run(id, entry.date, entry.memo, actor(), deviceId, now());
      writeLines(id, entry);
      log('journal_entries', id, 'create_draft', entry);
      return loadEntry(id);
    });
  }

  function requireDraft(id: string) {
    const e = loadEntry(id);
    if (e.status !== 'draft')
      throw new ApiError(409, 'entry_posted', 'This entry is posted and locked. To correct it, reverse it and enter a new one.');
    return e;
  }

  function updateDraft(id: string, input: unknown) {
    requirePerm('entries.write');
    requireDraft(id);
    const entry = parseEntry(input);
    return tx(() => {
      db.prepare('UPDATE journal_entries SET date = ?, memo = ? WHERE id = ?').run(entry.date, entry.memo, id);
      db.prepare('DELETE FROM journal_lines WHERE entry_id = ?').run(id);
      writeLines(id, entry);
      log('journal_entries', id, 'update_draft', entry);
      return loadEntry(id);
    });
  }

  function deleteDraft(id: string) {
    requirePerm('entries.write');
    requireDraft(id);
    tx(() => {
      db.prepare('DELETE FROM journal_entries WHERE id = ?').run(id);
      log('journal_entries', id, 'delete_draft', {});
    });
    return { deleted: true };
  }

  function postEntry(id: string) {
    requirePerm('entries.write');
    const e = requireDraft(id);
    checkPostable(e);
    return tx(() => {
      postCore(id);
      return loadEntry(id);
    });
  }

  /** The rules a draft must meet to be posted; throws the reason when it does not. The one place for them, used by posting and by "which drafts could be posted". */
  function checkPostable(e: { lines: unknown[]; date: string; totalDebit: string; totalCredit: string }) {
    if (e.lines.length < 2) throw new ApiError(422, 'cannot_post', 'An entry needs at least two lines');
    requireOpenPeriod(e.date);
    if (e.totalDebit !== e.totalCredit)
      throw new ApiError(422, 'not_balanced', `Entry is not balanced: debits ${e.totalDebit} and credits ${e.totalCredit} must be equal`);
  }

  /** The drafts that would post right now, so the screen can offer "Post all" only when it would do something. */
  function postableDrafts() {
    requirePerm('entries.write');
    const ids = (db.prepare("SELECT id FROM journal_entries WHERE status = 'draft' ORDER BY date, created_at, id").all() as Row[]).map((r) => r.id as string);
    const ok = ids.filter((id) => { try { checkPostable(requireDraft(id)); return true; } catch { return false; } });
    return { count: ok.length, ids: ok };
  }

  /**
   * Posts every draft entry, oldest date first. Each is posted exactly as postEntry would (same checks, same locked-period rule, same triggers),
   * on its own savepoint: one that cannot be posted is left as a draft and reported with the reason, and does not stop or undo the others.
   */
  function postAllDrafts() {
    requirePerm('entries.write');
    return postEach(allDrafts());
  }

  /**
   * The same, for only the drafts named: what a search or filter on the screen leaves. Its own route on purpose: an older server does not know
   * it and refuses, where an extra field on post-all would be ignored and every draft posted.
   */
  function postChosenDrafts(input: unknown) {
    requirePerm('entries.write');
    const ids = (input as { ids?: unknown } | null)?.ids;
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'ids', message: 'Say which drafts to post' }]);
    const wanted = new Set(ids);
    return postEach(allDrafts().filter((d) => wanted.has(d.id)));
  }

  function allDrafts() {
    return db.prepare("SELECT id, date, memo FROM journal_entries WHERE status = 'draft' ORDER BY date, created_at, id").all() as Row[];
  }

  function postEach(drafts: Row[]) {
    const posted: { id: string; number: number | null; date: string; memo: string }[] = [];
    const skipped: { id: string; date: string; memo: string; reason: string }[] = [];
    for (const d of drafts) {
      try {
        const e = postEntry(d.id) as { number: number | null };
        posted.push({ id: d.id, number: e.number, date: d.date, memo: d.memo });
      } catch (err) {
        skipped.push({ id: d.id, date: d.date, memo: d.memo, reason: err instanceof Error ? err.message : 'Could not be posted' });
      }
    }
    return { posted, skipped };
  }

  /** Gives the draft its next number and posts it. Runs inside the caller's transaction. */
  function postCore(id: string) {
    const max = db.prepare('SELECT COALESCE(MAX(number), 0) AS m FROM journal_entries').get() as Row;
    const number = Number(max.m) + 1;
    db.prepare('UPDATE journal_entries SET number = ?, status = ?, posted_at = ?, posted_by = ? WHERE id = ?').run(
      number, 'posted', now(), actor(), id,
    );
    log('journal_entries', id, 'post', { number });
  }

  // ---------- periods ----------
  const keyOf = (date: string) => date.slice(0, 7);

  function isPeriodClosed(date: string): boolean {
    const r = db.prepare("SELECT 1 FROM periods WHERE key = ? AND status = 'closed'").get(keyOf(date));
    return !!r;
  }
  function requireOpenPeriod(date: string) {
    if (isPeriodClosed(date))
      throw new ApiError(422, 'period_closed', `Period ${keyOf(date)} is closed. Post in an open period, or reopen this one first.`);
  }
  const lastDay = (key: string) => {
    const [y, m] = key.split('-').map(Number);
    return `${key}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
  };

  /** Twelve monthly periods of a fiscal year, following the company's fiscal-year start month. */
  function listPeriods(fyStartYear?: number) {
    const startMonth = getSettings().fiscalYearStartMonth;
    const t = today();
    const ty = Number(t.slice(0, 4));
    const tm = Number(t.slice(5, 7));
    const year = fyStartYear ?? (tm >= startMonth ? ty : ty - 1);
    const periods = [];
    for (let i = 0; i < 12; i++) {
      const m0 = startMonth - 1 + i;
      const y = year + Math.floor(m0 / 12);
      const m = (m0 % 12) + 1;
      const key = `${y}-${String(m).padStart(2, '0')}`;
      const row = db.prepare('SELECT * FROM periods WHERE key = ?').get(key) as Row | undefined;
      const cnt = db
        .prepare(
          `SELECT SUM(status = 'posted') AS posted, SUM(status = 'draft') AS drafts
           FROM journal_entries WHERE substr(date, 1, 7) = ?`,
        )
        .get(key) as Row;
      const fyRow = db.prepare('SELECT 1 FROM fiscal_years WHERE substr(start_date, 1, 7) <= ? AND ? <= substr(end_date, 1, 7)').get(key, key);
      periods.push({
        key, start: `${key}-01`, end: lastDay(key), inClosedYear: !!fyRow,
        status: (row?.status ?? 'open') as 'open' | 'closed',
        closedAt: (row?.closed_at ?? null) as string | null,
        reopenedAt: (row?.reopened_at ?? null) as string | null,
        reopenReason: (row?.reopen_reason ?? null) as string | null,
        posted: Number(cnt.posted ?? 0), drafts: Number(cnt.drafts ?? 0),
        ended: t > lastDay(key),
      });
    }
    return {
      fiscalYearStart: year, startMonth,
      label: startMonth === 1 ? String(year) : `${year}-${year + 1}`,
      periods,
    };
  }

  function closePeriod(rawKey: string) {
    requirePerm('periods.manage');
    const key = validate(periodKey, rawKey);
    const existing = db.prepare('SELECT status FROM periods WHERE key = ?').get(key) as Row | undefined;
    if (existing?.status === 'closed') throw new ApiError(409, 'already_closed', `Period ${key} is already closed`);
    if (today() <= lastDay(key)) throw new ApiError(422, 'period_not_ended', `Period ${key} has not ended yet, so it cannot be closed`);
    const drafts = db.prepare("SELECT COUNT(*) AS n FROM journal_entries WHERE status = 'draft' AND substr(date, 1, 7) = ?").get(key) as Row;
    if (Number(drafts.n) > 0)
      throw new ApiError(422, 'has_drafts', `${drafts.n} draft entr${Number(drafts.n) === 1 ? 'y is' : 'ies are'} dated in ${key}. Post or delete them before closing.`);
    const unfinished = closeProblem(key); if (unfinished) throw unfinished;
    tx(() => {
      db.prepare(
        `INSERT INTO periods(key, status, closed_at, closed_by) VALUES (?, 'closed', ?, ?)
         ON CONFLICT(key) DO UPDATE SET status = 'closed', closed_at = excluded.closed_at, closed_by = excluded.closed_by`,
      ).run(key, now(), actor());
      log('periods', key, 'close', {});
      sealPeriod(key);
    });
    return listPeriods().periods.find((p) => p.key === key) ?? { key, status: 'closed' };
  }

  function reopenPeriod(rawKey: string, input: unknown) {
    requirePerm('periods.manage');
    const key = validate(periodKey, rawKey);
    const { reason } = validate(reopenInput, input);
    const existing = db.prepare('SELECT status FROM periods WHERE key = ?').get(key) as Row | undefined;
    if (existing?.status !== 'closed') throw new ApiError(409, 'not_closed', `Period ${key} is not closed`);
    const inClosedYear = db.prepare('SELECT start_year FROM fiscal_years WHERE substr(start_date, 1, 7) <= ? AND ? <= substr(end_date, 1, 7)').get(key, key) as Row | undefined;
    if (inClosedYear) throw new ApiError(409, 'year_closed', `Period ${key} belongs to a closed fiscal year. Reopen the fiscal year first.`);
    tx(() => {
      db.prepare("UPDATE periods SET status = 'open', reopened_at = ?, reopened_by = ?, reopen_reason = ? WHERE key = ?").run(now(), actor(), reason, key);
      log('periods', key, 'reopen', { reason });
      unsealPeriod(key);
    });
    return { key, status: 'open' };
  }

  // ---------- reversal ----------
  type Orig = ReturnType<typeof loadEntry>;
  /** Why an entry cannot be reversed on a date, or null if it can. Used by the reversal itself AND by the screen. */
  function reversalProblem(orig: Orig, date: string, o: { allowClosing?: boolean } = {}): ApiError | null {
    if (orig.source === 'year_end_close' && !o.allowClosing)
      return new ApiError(409, 'closing_entry', 'This is a year-end closing entry. Reopen the fiscal year instead of reversing it.');
    if (DOC_SOURCES.includes(orig.source)) return new ApiError(409, 'document_entry', 'This entry belongs to a sales document. Void the document instead.');
    if (orig.source === 'void') return new ApiError(409, 'document_entry', 'This entry voids a sales document and cannot be reversed. Create the document again instead.');
    if (orig.status !== 'posted') return new ApiError(409, 'not_posted', 'Only posted entries can be reversed. Drafts can simply be edited or deleted.');
    const already = db.prepare('SELECT number FROM journal_entries WHERE reversal_of = ?').get(orig.id) as Row | undefined;
    if (already) return new ApiError(409, 'already_reversed', `Entry ${orig.number} was already reversed by entry ${already.number}`);
    if (orig.reversalOf) return new ApiError(409, 'is_reversal', 'A reversing entry cannot itself be reversed');
    const cleared = reconcile.reversalProblem(orig.id);
    if (cleared) return cleared;
    if (!isoDate.safeParse(date).success) return new ApiError(422, 'validation_failed', 'Invalid date', [{ path: 'date', message: 'Use a real date written YYYY-MM-DD' }]);
    if (isPeriodClosed(date)) return new ApiError(422, 'period_closed', `Period ${keyOf(date)} is closed. Post in an open period, or reopen this one first.`);
    if (orig.source !== 'year_end_close') {
      const archived = db
        .prepare(`SELECT a.code FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE l.entry_id = ? AND a.archived = 1 LIMIT 1`)
        .get(orig.id) as Row | undefined;
      if (archived) return new ApiError(422, 'archived_account', `Account ${archived.code} is archived. Restore it before reversing this entry.`);
    }
    return null;
  }

  /** The screen asks this before offering the buttons, so it never offers what the engine would refuse. */
  function checkReversal(id: string, input: { date?: string } = {}) {
    const orig = loadEntry(id);
    const p = reversalProblem(orig, input.date ?? orig.date);
    return p ? { ok: false as const, code: p.code, message: p.message } : { ok: true as const };
  }

  /** Adds a new posted entry with debits and credits swapped. Runs inside the caller's transaction. */
  function reverseCore(id: string, date: string | undefined, o: { allowClosing?: boolean } = {}) {
    const orig = loadEntry(id);
    const useDate = date ?? orig.date;
    const problem = reversalProblem(orig, useDate, o);
    if (problem) throw problem;
    const newId = randomUUID();
    db.prepare(
      `INSERT INTO journal_entries(id, date, memo, status, reversal_of, source, created_by, device_id, created_at)
       VALUES (?,?,?, 'draft', ?, ?, ?, ?, ?)`,
    ).run(newId, useDate, `Reversal of entry ${orig.number}`, id, orig.source === 'year_end_close' ? 'year_end_close' : 'reversal', actor(), deviceId, now());
    const ins = db.prepare(
      'INSERT INTO journal_lines(id, entry_id, line_no, account_id, debit, credit, memo) VALUES (?,?,?,?,?,?,?)',
    );
    for (const l of orig.lines) ins.run(randomUUID(), newId, l.lineNo, l.accountId, parseAmount(l.credit), parseAmount(l.debit), l.memo);
    postCore(newId);
    log('journal_entries', newId, 'reverse', { of: id, date: useDate });
    log('journal_entries', id, 'reversed_by', { by: newId });
    return { orig, newId };
  }

  function reverseEntry(id: string, input: { date?: string } = {}) {
    requirePerm('entries.write');
    return tx(() => loadEntry(reverseCore(id, input.date).newId));
  }

  /** One click: reverse the entry, then open a draft copy of the original to correct and post. */
  function reverseAndReenter(id: string, input: { date?: string } = {}) {
    requirePerm('entries.write');
    return tx(() => {
      const { orig, newId } = reverseCore(id, input.date);
      const reversal = loadEntry(newId);
      const draftId = randomUUID();
      db.prepare(
        `INSERT INTO journal_entries(id, date, memo, status, source, created_by, device_id, created_at)
         VALUES (?,?,?, 'draft', 'manual', ?, ?, ?)`,
      ).run(draftId, reversal.date, orig.memo, actor(), deviceId, now());
      // Copied as stored. Amounts keep their original precision; editing re-checks the current setting.
      db.prepare(
        `INSERT INTO journal_lines(id, entry_id, line_no, account_id, debit, credit, memo)
         SELECT lower(hex(randomblob(16))), ?, line_no, account_id, debit, credit, memo FROM journal_lines WHERE entry_id = ?`,
      ).run(draftId, id);
      log('journal_entries', draftId, 'create_draft', { copiedFrom: id });
      return { reversal, draft: loadEntry(draftId) };
    });
  }

  // ---------- account maintenance ----------
  function accountBalance(id: string): bigint {
    const r = db
      .prepare(
        `SELECT CAST(COALESCE(SUM(l.debit) - SUM(l.credit), 0) AS TEXT) AS bal
         FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id AND e.status = 'posted' WHERE l.account_id = ?`,
      )
      .get(id) as Row;
    return BigInt(r.bal);
  }
  function requireAccount(id: string) {
    const r = db.prepare(`${ACCOUNT_SQL} WHERE a.id = ?`).get(id) as Row | undefined;
    if (!r) throw new ApiError(404, 'not_found', 'Account not found');
    return accountFromRow(r);
  }

  /**
   * Renumbering the whole chart to one width (4 digits to 8). Nothing is stored by code, only by account, so history, balances, reports and the month seals
   * are untouched; only the codes change. By default each numeric code gets zeros after its first two digits (1010 to 10000010), which keeps the order and the
   * meaning of the first digits. `changes` sets a code by hand. Without `apply` it only returns the plan; with it, the plan must have no problems, the owner
   * confirms with the password, a safety backup is made, every code is changed in one step, and one audit record lists the old and new codes.
   */
  function renumberAccounts(input: unknown, confirm?: string | null, beforeApply?: () => void) {
    requirePerm('users.manage');
    const body = (input ?? {}) as { width?: unknown; changes?: unknown; apply?: unknown; reason?: unknown };
    const width = body.width === undefined ? 8 : Number(body.width);
    if (!Number.isInteger(width) || width < MIN_WIDTH || width > MAX_WIDTH) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'width', message: `A whole number from ${MIN_WIDTH} to ${MAX_WIDTH}` }]);
    const chosen = new Map<string, string>();
    if (body.changes !== undefined) {
      if (!Array.isArray(body.changes)) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'changes', message: 'A list of { id, code }' }]);
      for (const c of body.changes as { id?: unknown; code?: unknown }[]) {
        if (typeof c?.id !== 'string' || typeof c?.code !== 'string') throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'changes', message: 'A list of { id, code }' }]);
        chosen.set(c.id, c.code.trim());
      }
    }
    const accts = db.prepare('SELECT id, code, name, type, archived FROM accounts ORDER BY code').all() as { id: string; code: string; name: string; type: string; archived: number }[];
    for (const id of chosen.keys()) if (!accts.some((a) => a.id === id)) throw new ApiError(404, 'not_found', 'One of the accounts to renumber does not exist');
    const rows = accts.map((a) => {
      const hand = chosen.get(a.id);
      const padded = padCode(a.code, width);
      const newCode = hand !== undefined ? hand : padded;
      const how = hand !== undefined ? 'chosen' : padded === null ? 'needs' : padded === a.code ? 'same' : 'padded';
      return { id: a.id, code: a.code, name: a.name, type: a.type, archived: a.archived === 1, newCode, how, problem: null as string | null };
    });
    const count = new Map<string, number>();
    for (const r of rows) if (r.newCode) count.set(r.newCode, (count.get(r.newCode) ?? 0) + 1);
    for (const r of rows) {
      if (!r.newCode) r.problem = `Needs a code of ${width} digits by hand`;
      else if (!new RegExp(`^[0-9]{${width}}$`).test(r.newCode)) r.problem = `Must be exactly ${width} digits`;
      else if ((count.get(r.newCode) ?? 0) > 1) r.problem = `${r.newCode} would be used by more than one account`;
    }
    const problems = rows.filter((r) => r.problem).length;
    const changed = rows.filter((r) => r.newCode !== r.code).length;
    if (body.apply !== true) return { width, rows, problems, changed, applied: false as const };

    if (problems) throw new ApiError(422, 'renumber_blocked', `${problems} account${problems === 1 ? '' : 's'} still need${problems === 1 ? 's' : ''} a valid ${width}-digit code. Nothing was changed.`);
    if (!changed) throw new ApiError(409, 'nothing_to_change', `Every account already has a ${width}-digit code.`);
    const { reason } = validate(reopenInput, { reason: body.reason });
    confirmSelf(confirm, 'renumber_accounts');
    beforeApply?.();
    tx(() => {
      const set = db.prepare('UPDATE accounts SET code = ? WHERE id = ?');
      const moving = rows.filter((r) => r.newCode !== r.code);
      // out of the way first (to a code nobody has), so no two accounts ever hold the same code at any moment, even when two swap
      let p = 'RN'; while (accts.some((a) => a.code.startsWith(`${p}-`))) p += 'N';
      moving.forEach((r, i) => set.run(`${p}-${i}`, r.id));
      for (const r of moving) set.run(r.newCode, r.id);
      log('accounts', 'all', 'renumber', { reason, width, count: moving.length, changes: moving.map((r) => ({ id: r.id, before: r.code, after: r.newCode })) });
    });
    return { width, rows: rows.map((r) => ({ ...r, code: r.newCode! })), problems: 0, changed, applied: true as const };
  }

  function updateAccount(id: string, input: unknown) {
    requirePerm('accounts.write');
    const before = requireAccount(id);
    const a = validate(accountUpdateInput, input);
    const dup = db.prepare('SELECT 1 FROM accounts WHERE code = ? AND id <> ?').get(a.code, id);
    if (dup) throw new ApiError(409, 'duplicate_code', `Account code ${a.code} already exists`);
    return tx(() => {
      db.prepare('UPDATE accounts SET code = ?, name = ? WHERE id = ?').run(a.code, a.name, id);
      log('accounts', id, 'update', { before: { code: before.code, name: before.name }, after: a });
      return requireAccount(id);
    });
  }

  function setCashFlow(id: string, input: unknown) {
    requirePerm('accounts.write');
    const a = requireAccount(id);
    const value = String((input as { cashFlow?: unknown } | null)?.cashFlow ?? '');
    const problem = reports.api.cashFlowProblem(id, value);
    if (problem) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'cashFlow', message: problem }]);
    return tx(() => {
      db.prepare('UPDATE accounts SET cash_flow = ? WHERE id = ?').run(value, id);
      log('accounts', id, 'set_cash_flow', { before: a.cashFlow, after: value });
      return requireAccount(id);
    });
  }

  /** Where this account belongs on a tax return. An empty value clears it (the report then lists the account as not categorised). */
  function setTaxCategory(id: string, input: unknown) {
    requirePerm('accounts.write');
    const a = requireAccount(id);
    const value = String((input as { taxCategory?: unknown } | null)?.taxCategory ?? '');
    if (value !== '') {
      const why = taxCategoryProblem(a.type as string, value);
      if (why) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'taxCategory', message: why }]);
    }
    return tx(() => {
      db.prepare('UPDATE accounts SET tax_category = ? WHERE id = ?').run(value === '' ? null : value, id);
      log('accounts', id, 'set_tax_category', { before: a.taxCategory, after: value === '' ? null : value });
      return requireAccount(id);
    });
  }

  function setArchived(id: string, archived: boolean) {
    requirePerm('accounts.write');
    const a = requireAccount(id);
    if (a.archived === archived) return a;
    if (archived && a.isRetainedEarnings)
      throw new ApiError(409, 'retained_earnings_account', 'This is the retained earnings account. Choose another one in Settings before archiving it.');
    if (archived && accountBalance(id) !== 0n)
      throw new ApiError(409, 'nonzero_balance', `Account ${a.code} still has a balance of ${toCanonical(accountBalance(id))}. Clear it before archiving.`);
    return tx(() => {
      db.prepare('UPDATE accounts SET archived = ? WHERE id = ?').run(archived ? 1 : 0, id);
      log('accounts', id, archived ? 'archive' : 'unarchive', {});
      return requireAccount(id);
    });
  }

  function deleteAccount(id: string) {
    requirePerm('accounts.write');
    const a = requireAccount(id);
    if (a.isRetainedEarnings) throw new ApiError(409, 'retained_earnings_account', 'This is the retained earnings account. Choose another one in Settings before deleting it.');
    if (a.hasHistory) throw new ApiError(409, 'has_history', `Account ${a.code} has transactions. It can be archived but not deleted.`);
    tx(() => {
      db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
      log('accounts', id, 'delete', { code: a.code, name: a.name });
    });
    return { deleted: true };
  }

  // ---------- audit trail ----------
  function listAudit(opts: { recordId?: string; limit?: number } = {}) {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
    const base = `SELECT c.*, COALESCE(u.name, c.user_id) AS user_name FROM change_log c LEFT JOIN users u ON u.id = c.user_id`;
    const rows = (opts.recordId
      ? db.prepare(`${base} WHERE c.record_id = ? ORDER BY c.id DESC LIMIT ?`).all(opts.recordId, limit)
      : db.prepare(`${base} ORDER BY c.id DESC LIMIT ?`).all(limit)) as Row[];
    return rows.map((r) => ({
      id: Number(r.id), at: r.at, user: r.user_name as string, deviceId: r.device_id,
      table: r.table_name, recordId: r.record_id, action: r.action, detail: JSON.parse(r.detail),
    }));
  }

  /** Records an action on the company file itself (backup, restore, password change). Never include secrets. */
  function logFileEvent(action: string, detail: unknown) {
    requirePerm('files.manage');
    log('company_file', '1', action, detail);
  }

  // ---------- users and sign-in ----------
  type PublicUser = {
    id: string; username: string; name: string; firstName: string | null; lastName: string | null; initials: string;
    /** Changes whenever the picture does, so screens know when to fetch it again. Null when there is no picture. */
    avatarVersion: string | null;
    role: string; active: boolean; hasPassword: boolean; createdAt: string | null; autoSignIn: boolean;
    /** May connect a mailbox (an owner always may). */
    connector: boolean;
  };
  const autoId = () => (db.prepare('SELECT auto_sign_in_user_id AS id FROM company_settings WHERE id = 1').get() as Row | undefined)?.id as string | null | undefined;
  const publicUser = (r: Row): PublicUser => ({
    id: r.id, username: r.username, name: r.name, firstName: r.first_name ?? null, lastName: r.last_name ?? null,
    initials: initialsOf(r.first_name ?? null, r.last_name ?? null, r.username), avatarVersion: r.avatar_sha256 ? String(r.avatar_sha256).slice(0, 16) : null,
    role: r.role, active: r.active === 1,
    hasPassword: !!r.password_hash, createdAt: r.created_at ?? null, autoSignIn: r.id === (autoId() ?? null), connector: r.connector === 1 && r.role !== 'viewer',
  });
  const userById = (id: string) => db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Row | undefined;
  const sha = (t: string) => createHash('sha256').update(t).digest('hex');
  const addSeconds = (sec: number) => new Date((opts.clock ? opts.clock() : new Date()).getTime() + sec * 1000).toISOString();

  /** The user who is signed in automatically, if the company allows it. */
  function autoSignInUser(): PublicUser | null {
    if (opts.hubMode?.()) return null; // in hub mode nobody is signed in automatically, at the server's own window either
    const id = autoId();
    const u = id ? userById(id) : undefined;
    return u && u.active === 1 ? publicUser(u) : null;
  }

  /**
   * Who a token belongs to, or null. `where` says where the token is being shown: the id of the joined computer it arrived from, or null at the
   * server's own window. A token is good only where it was made; shown anywhere else it is ended on the spot (it may have been copied) and the
   * attempt is written to the audit trail. Without `where` (inside the engine, tests) the place is not checked.
   */
  function userForToken(token: string, where?: { device: string | null }): PublicUser | null {
    const r = db
      .prepare(
        `SELECT u.*, s.id AS session_id, s.device_id AS session_device, s.last_seen_at AS seen, s.created_at AS session_created FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND s.expires_at > ? AND COALESCE(s.last_seen_at, s.created_at) > ? AND u.active = 1`,
      )
      .get(sha(token), now(), addSeconds(-IDLE_MINUTES * 60)) as Row | undefined;
    if (!r) return null;
    if (where && (r.session_device ?? null) !== where.device) {
      tx(() => {
        db.prepare('DELETE FROM sessions WHERE id = ?').run(r.session_id);
        log('users', r.id, 'session_wrong_place', { made: r.session_device ? 'on a connected computer' : 'at the server', shown: where.device ? 'on another connected computer' : 'at the server' }, r.id);
      });
      return null;
    }
    // note use at most once a minute, so reading is not a write every time
    if (!r.seen || r.seen < addSeconds(-60)) db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(now(), r.session_id);
    return publicUser(r);
  }

  // Sign-in guessing is slowed the same way for a name that exists and one that does not, so the answers never say which names are real:
  // five wrong tries lock that name, each lock longer than the last (a minute, two, four... up to a quarter of an hour), and a
  // program-wide limit stops guessing across many names at once. While locked, nothing is hashed, so guessing cannot use up the processor.
  const ghosts = new Map<string, { fails: number; until: number }>();
  const lockRounds = new Map<string, number>();
  let recentFails: number[] = [];
  const GLOBAL_FAILS_PER_MINUTE = 30;
  const nowMs = () => (opts.clock ? opts.clock() : new Date()).getTime();
  const lockedError = (secs: number) => new ApiError(429, 'locked', `Too many wrong passwords. Try again in ${Math.max(1, Math.ceil(secs))} seconds.`);
  const lockLength = (key: string) => Math.min(LOCK_SECONDS * 2 ** (lockRounds.get(key) ?? 0), 900);

  // Wrong passwords that arrive over the network are counted on their own, per joined computer, so nobody on the network can lock the
  // owner out at the server's own window or use up the window's share: the person's stored lock is only ever moved by tries made at the
  // computer that holds the books. A computer is limited per name (five wrong tries, then a longer wait each time) and in all (30 a minute);
  // all computers together are limited per name (25 in a quarter of an hour), which locks that name on the network only.
  const netNames = new Map<string, { fails: number; until: number; rounds: number }>(); // `${device}|${name}`
  const netDevices = new Map<string, number[]>();
  const netUsers = new Map<string, number[]>();
  const NET_USER_FAILS = 25;
  let unknownLoggedAt = 0;
  const recent = (m: Map<string, number[]>, k: string, t: number, ms: number) => { const l = (m.get(k) ?? []).filter((x) => t - x < ms); m.set(k, l); if (m.size > 1000) m.delete(m.keys().next().value as string); return l; };

  function login(input: unknown, via: { device: string } | null = null) {
    const { username, password } = validate(loginInput, input);
    const u = db.prepare('SELECT * FROM users WHERE username = ?').get(username) as Row | undefined;
    const bad = () => new ApiError(401, 'bad_credentials', 'Wrong username or password');
    const t = nowMs();
    recentFails = recentFails.filter((x) => t - x < 60_000);
    const nameKey = via ? `${via.device}|${username}` : '';
    if (via) {
      const mine = recent(netDevices, via.device, t, 60_000);
      if (mine.length >= GLOBAL_FAILS_PER_MINUTE) throw lockedError((mine[0] + 60_000 - t) / 1000);
      const n = netNames.get(nameKey);
      if (n && n.until > t) throw lockedError((n.until - t) / 1000);
      const all = recent(netUsers, username, t, 15 * 60_000);
      if (all.length >= NET_USER_FAILS) throw lockedError((all[0] + 15 * 60_000 - t) / 1000);
    } else if (recentFails.length >= GLOBAL_FAILS_PER_MINUTE) throw lockedError((recentFails[0] + 60_000 - t) / 1000);
    const real = !!u && !!u.password_hash && u.active === 1;
    const key = real ? u!.id : `name:${username}`;
    // is this name locked?
    if (real) {
      if (u!.locked_until && u!.locked_until > now()) throw lockedError((new Date(u!.locked_until).getTime() - new Date(now()).getTime()) / 1000);
    } else {
      const g = ghosts.get(key);
      if (g && g.until > t) throw lockedError((g.until - t) / 1000);
    }
    const fail = () => {
      if (via) {
        recent(netDevices, via.device, t, 60_000).push(t);
        recent(netUsers, username, t, 15 * 60_000).push(t);
        const n = netNames.get(nameKey) ?? { fails: 0, until: 0, rounds: 0 };
        n.fails += 1;
        if (n.fails >= MAX_FAILED_LOGINS) { n.until = t + Math.min(LOCK_SECONDS * 2 ** n.rounds, 900) * 1000; n.rounds += 1; n.fails = 0; }
        netNames.set(nameKey, n);
        if (netNames.size > 1000) netNames.delete(netNames.keys().next().value as string);
        if (real) log('users', u!.id, 'login_failed', { via: 'network', device: via.device }, u!.id); // written, but the person's own lock is not touched
        else if (t - unknownLoggedAt > 60_000) { unknownLoggedAt = t; logSecurityEvent('login_failed_unknown_name', { via: 'network', device: via.device }); } // never the name: it may be a password typed in the wrong box
        return bad();
      }
      recentFails.push(t);
      if (real) {
        const failed = Number(u!.failed_logins) + 1;
        if (failed >= MAX_FAILED_LOGINS) {
          const secs = lockLength(key);
          lockRounds.set(key, (lockRounds.get(key) ?? 0) + 1);
          db.prepare('UPDATE users SET failed_logins = 0, locked_until = ? WHERE id = ?').run(addSeconds(secs), u!.id);
          log('users', u!.id, 'login_locked', { afterFailures: failed, seconds: secs }, u!.id);
        } else {
          db.prepare('UPDATE users SET failed_logins = ? WHERE id = ?').run(failed, u!.id);
          log('users', u!.id, 'login_failed', { failures: failed }, u!.id);
        }
      } else {
        if (t - unknownLoggedAt > 60_000) { unknownLoggedAt = t; logSecurityEvent('login_failed_unknown_name', { via: 'window' }); }
        const g = ghosts.get(key) ?? { fails: 0, until: 0 };
        g.fails += 1;
        if (g.fails >= MAX_FAILED_LOGINS) { g.until = t + lockLength(key) * 1000; g.fails = 0; lockRounds.set(key, (lockRounds.get(key) ?? 0) + 1); }
        ghosts.set(key, g);
        if (ghosts.size > 1000) ghosts.delete(ghosts.keys().next().value as string); // an attacker inventing names cannot grow this without end
      }
      return bad();
    };
    if (!real) {
      verifyPassword(password, (dummyHash ??= hashPassword('not-a-real-password')));
      throw fail();
    }
    if (!verifyPassword(password, u!.password_hash)) throw fail();
    lockRounds.delete(key);
    if (via) netNames.delete(nameKey);
    if (needsRehash(u!.password_hash)) db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(password), u!.id);
    const token = randomBytes(32).toString('hex');
    tx(() => {
      db.prepare('DELETE FROM sessions WHERE expires_at <= ? OR COALESCE(last_seen_at, created_at) <= ?').run(now(), addSeconds(-IDLE_MINUTES * 60));
      db.prepare('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?').run(u!.id);
      db.prepare('INSERT INTO sessions(id, user_id, token_hash, created_at, expires_at, last_seen_at, device_id) VALUES (?,?,?,?,?,?,?)')
        .run(randomUUID(), u!.id, sha(token), now(), addSeconds(SESSION_HOURS * 3600), now(), via?.device ?? null);
      log('users', u!.id, 'login', {}, u!.id);
    });
    return { token, user: publicUser(userById(u!.id)!) };
  }

  function logout(token: string) {
    const s = db.prepare('SELECT user_id FROM sessions WHERE token_hash = ?').get(sha(token)) as Row | undefined;
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha(token));
    if (s) log('users', s.user_id, 'logout', {}, s.user_id);
    return { signedOut: true };
  }

  /** The places this person is signed in (the one asking is marked), so a forgotten one can be ended. */
  function listSessions(token: string | null) {
    const me = actor();
    const mine = token ? sha(token) : null;
    return (db.prepare('SELECT token_hash, created_at, last_seen_at, expires_at FROM sessions WHERE user_id = ? AND expires_at > ? AND COALESCE(last_seen_at, created_at) > ? ORDER BY created_at DESC')
      .all(me, now(), addSeconds(-IDLE_MINUTES * 60)) as Row[]).map((r) => ({ createdAt: r.created_at as string, lastSeenAt: (r.last_seen_at ?? r.created_at) as string, expiresAt: r.expires_at as string, current: r.token_hash === mine }));
  }
  /** Ends every other sign-in of this person ("sign out everywhere else"). */
  function signOutOthers(token: string | null) {
    const me = actor();
    const n = (db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND token_hash <> ?').get(me, token ? sha(token) : '') as Row).n;
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').run(me, token ? sha(token) : '');
    log('users', me, 'sign_out_others', { ended: Number(n) });
    return { ended: Number(n) };
  }
  /** An owner ends every sign-in of anyone (a lost laptop). */
  function endSessionsOf(userId: string) {
    requirePerm('users.manage');
    if (!userById(userId)) throw new ApiError(404, 'not_found', 'User not found');
    const n = (db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(userId) as Row).n;
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
    log('users', userId, 'sessions_ended', { ended: Number(n), by: actor() });
    return { ended: Number(n) };
  }
  /**
   * The newest entry in the audit trail for one record: its number goes out with the record (`rev`) and comes back with an edit, so an edit made
   * on a screen that is out of date is refused instead of silently replacing what someone else saved a moment ago. 0 when nothing is recorded.
   */
  function recordRevision(table: string, id: string): { rev: number; at: string | null; by: string | null } {
    const r = db.prepare('SELECT c.id, c.at, COALESCE(u.name, c.user_id) AS who FROM change_log c LEFT JOIN users u ON u.id = c.user_id WHERE c.table_name = ? AND c.record_id = ? ORDER BY c.id DESC LIMIT 1').get(table, id) as Row | undefined;
    return r ? { rev: Number(r.id), at: r.at as string, by: r.who as string } : { rev: 0, at: null, by: null };
  }
  /** The revision of every record of one kind, for a list whose rows are opened for editing (see recordRevision). */
  function revisionsOf(table: string): Map<string, number> {
    return new Map((db.prepare('SELECT record_id, MAX(id) AS rev FROM change_log WHERE table_name = ? GROUP BY record_id').all(table) as Row[]).map((r) => [r.record_id as string, Number(r.rev)]));
  }
  /** Where the audit trail stands now and who wrote its last line. Screens poll this to learn that someone else changed something. */
  function changeVersion(): { version: number; at: string | null; by: { id: string; name: string } | null } {
    const r = db.prepare('SELECT c.id, c.at, c.user_id, COALESCE(u.name, c.user_id) AS who FROM change_log c LEFT JOIN users u ON u.id = c.user_id ORDER BY c.id DESC LIMIT 1').get() as Row | undefined;
    return r ? { version: Number(r.id), at: r.at as string, by: { id: r.user_id as string, name: r.who as string } } : { version: 0, at: null, by: null };
  }
  /** Every sign-in of everyone ends, the signed-in owner's included. Used when the server is turned on or off, so nobody stays signed in across the change. */
  function endAllSessions(by = 'system') {
    const n = (db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as Row).n;
    db.prepare('DELETE FROM sessions').run();
    log('users', by, 'sessions_ended_all', { ended: Number(n) }, by);
    return { ended: Number(n) };
  }
  /** A refused request is recorded (who, what), so a person probing for what they may do leaves a trace. */
  /** Ends the sign-ins made on one connected computer (or on every connected computer when none is named). Sign-ins at the server's own window stay. */
  function endDeviceSessions(deviceId?: string): number {
    const r = deviceId ? db.prepare('DELETE FROM sessions WHERE device_id = ?').run(deviceId) : db.prepare('DELETE FROM sessions WHERE device_id IS NOT NULL').run();
    return Number(r.changes);
  }

  function logDenied(userId: string, method: string, path: string) {
    log('users', userId, 'denied', { method, path: path.slice(0, 200) }, userId);
  }

  /**
   * Called when hub mode is about to be on for this company (and whenever a company is opened in hub mode). Refuses while any active user has
   * no password of their own, then switches automatic sign-in off. Nothing changes if it refuses.
   */
  function prepareForHub() {
    const missing = Number((db.prepare('SELECT COUNT(*) AS n FROM users WHERE active = 1 AND password_hash IS NULL').get() as Row).n);
    if (missing > 0) throw new ApiError(409, 'hub_needs_passwords', `Every user needs a password before this computer can serve other computers. ${missing} ${missing === 1 ? 'user has' : 'users have'} none yet.`);
    if (autoId()) tx(() => {
      db.prepare('UPDATE company_settings SET auto_sign_in_user_id = NULL, updated_at = ? WHERE id = 1').run(now());
      log('company_settings', '1', 'auto_sign_in', { userId: null, reason: 'hub mode' }, 'system');
    });
  }

  /** Records a security event about a device (joined, refused, removed). Called by the engine, never reachable from a route by itself. */
  function logSecurityEvent(action: string, detail: unknown, asUser = 'system') {
    log('devices', '1', action, detail, asUser);
  }

  /** Who is signed in, what they may do, and how the company signs people in. */
  function sessionFor(user: PublicUser | null) {
    return {
      user, loginRequired: !user, autoSignInEnabled: !!autoSignInUser(),
      permissions: user ? ROLE_PERMS[user.role] : [], companyName: getSettings().name,
    };
  }

  function listUsers() {
    requirePerm('users.manage');
    return (db.prepare('SELECT * FROM users ORDER BY created_at, username').all() as Row[]).map(publicUser);
  }

  /** A password that contains the person's own username is guessed in the first minute. */
  function refuseUsernameInPassword(username: string, password: string | undefined | null) {
    if (password && username.length >= 3 && password.toLowerCase().includes(username.toLowerCase()))
      throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'password', message: 'The password must not contain the username.' }]);
  }

  /**
   * Step-up: an action that could hand the whole company to someone else asks the person for their OWN password again, even though they are
   * signed in, so a session left open or taken cannot be used for it. The password is counted and locked like a sign-in guess. Someone with
   * no password of their own (a single user before one is set) has nothing to prove with, and the rule that adds users needs a password first.
   */
  function confirmSelf(password: string | null | undefined, action: string) {
    const me = userById(actor());
    if (!me || !me.password_hash) return;
    if (me.locked_until && me.locked_until > now()) throw lockedError((new Date(me.locked_until as string).getTime() - new Date(now()).getTime()) / 1000);
    if (!password) throw new ApiError(401, 'step_up_required', 'Enter your own password to confirm this.');
    if (!verifyPassword(password, me.password_hash as string)) {
      const failed = Number(me.failed_logins) + 1;
      if (failed >= MAX_FAILED_LOGINS) {
        const secs = lockLength(me.id as string);
        lockRounds.set(me.id as string, (lockRounds.get(me.id as string) ?? 0) + 1);
        db.prepare('UPDATE users SET failed_logins = 0, locked_until = ? WHERE id = ?').run(addSeconds(secs), me.id);
        log('users', me.id as string, 'login_locked', { afterFailures: failed, seconds: secs, at: 'confirmation' }, me.id as string);
      } else {
        db.prepare('UPDATE users SET failed_logins = ? WHERE id = ?').run(failed, me.id);
        log('users', me.id as string, 'step_up_failed', { action, failures: failed }, me.id as string);
      }
      throw new ApiError(401, 'step_up_failed', 'That is not your password.');
    }
    db.prepare('UPDATE users SET failed_logins = 0 WHERE id = ?').run(me.id);
    log('users', me.id as string, 'step_up', { action }, me.id as string);
  }

  function createUser(input: unknown, confirm?: string | null) {
    requirePerm('users.manage');
    const u = validate(createUserInput, input);
    if (u.role === 'owner') confirmSelf(confirm, 'create_owner');
    if (u.role === 'viewer' && u.connector) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'connector', message: 'A viewer sees screens only and cannot connect a mailbox' }]);
    refuseUsernameInPassword(u.username, u.password);
    const people = db.prepare('SELECT COUNT(*) AS n, SUM(password_hash IS NULL) AS bare FROM users').get() as Row;
    if (Number(people.n) === 1 && Number(people.bare) === 1)
      throw new ApiError(409, 'first_user_needs_password', 'The first user must set their own password before anyone else can be added.');
    if (autoId())
      throw new ApiError(409, 'auto_sign_in_on', 'Turn off automatic sign-in before adding users, so everyone signs in as themselves.');
    if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(u.username))
      throw new ApiError(409, 'duplicate_username', `The username ${u.username} is already taken`);
    return tx(() => {
      const id = randomUUID();
      const shown = shownName(u.firstName, u.lastName, u.username);
      db.prepare('INSERT INTO users(id, name, first_name, last_name, username, role, active, password_hash, created_at, connector) VALUES (?,?,?,?,?,?,1,?,?,?)')
        .run(id, shown, u.firstName, u.lastName, u.username, u.role, u.password ? hashPassword(u.password) : null, now(), u.connector ? 1 : 0);
      log('users', id, 'create', { username: u.username, name: shown, firstName: u.firstName, lastName: u.lastName, role: u.role, passwordSet: !!u.password, connector: !!u.connector });
      return publicUser(userById(id)!);
    });
  }

  function updateUser(id: string, input: unknown, confirm?: string | null) {
    requirePerm('users.manage');
    const before = userById(id);
    if (!before) throw new ApiError(404, 'not_found', 'User not found');
    const patch = validate(updateUserInput, input);
    if (patch.role === 'owner' && before.role !== 'owner') confirmSelf(confirm, 'promote_to_owner');
    const role = patch.role ?? before.role;
    const active = patch.active ?? before.active === 1;
    if (patch.connector === true && role === 'viewer') throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'connector', message: 'A viewer sees screens only and cannot connect a mailbox' }]);
    const connector = role === 'viewer' ? false : (patch.connector ?? before.connector === 1);
    if (before.role === 'owner' && before.active === 1 && (role !== 'owner' || !active)) {
      const others = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'owner' AND active = 1 AND id <> ?").get(id) as Row;
      if (Number(others.n) === 0) throw new ApiError(409, 'last_owner', 'There must always be at least one active owner.');
    }
    if (!active && id === autoId())
      throw new ApiError(409, 'auto_sign_in_user', 'This user is signed in automatically. Choose another automatic user or turn automatic sign-in off first.');
    return tx(() => {
      // Someone who stops being able to connect a mailbox hands what they connected to the owner first, and capture goes on (MI-50).
      const mayStillConnect = active && (role === 'owner' || connector);
      const handed = mayStillConnect ? 0 : mail.handOverMailboxes(id);
      db.prepare('UPDATE users SET role = ?, active = ?, connector = ? WHERE id = ?').run(role, active ? 1 : 0, connector ? 1 : 0, id);
      if (!active) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      if (role !== before.role) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      log('users', id, 'update', { before: { name: before.name, role: before.role, active: before.active === 1, connector: before.connector === 1 }, after: { name: before.name, role, active, connector }, mailboxesHandedOver: handed });
      return publicUser(userById(id)!);
    });
  }

  /** Owners can set anyone's password. Everyone else can change only their own, with the current password. */
  function setPassword(id: string, input: unknown, confirm?: string | null) {
    // Who may do this is settled first, so someone who may not learns nothing about which users exist or what rules a password must meet.
    const self = id === actor();
    const isOwner = (ROLE_PERMS[(userById(actor())?.role as string) ?? ''] ?? []).includes('users.manage');
    if (!isOwner && !self) throw new ApiError(403, 'forbidden', 'You can only change your own password.');
    const target = userById(id);
    if (!target) throw new ApiError(404, 'not_found', 'User not found');
    const { newPassword, currentPassword } = validate(setPasswordInput, input);
    refuseUsernameInPassword(String(target.username), newPassword);
    if (!self) confirmSelf(confirm, 'reset_password'); // an owner setting someone else's password
    if (self && target.password_hash) {
      if (!currentPassword || !verifyPassword(currentPassword, target.password_hash))
        throw new ApiError(401, 'bad_credentials', 'The current password is not right.');
    }
    tx(() => {
      db.prepare('UPDATE users SET password_hash = ?, failed_logins = 0, locked_until = NULL WHERE id = ?').run(hashPassword(newPassword), id);
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      log('users', id, 'password_changed', { by: actor() });
    });
    return publicUser(userById(id)!);
  }

  /** Automatic sign-in for the desktop app. Turn it off to require a login. */
  function setAutoSignIn(userId: string | null) {
    requirePerm('users.manage');
    if (userId !== null && opts.hubMode?.()) throw new ApiError(409, 'hub_mode', 'Automatic sign-in cannot be turned on while this computer serves other computers.');
    if (userId !== null) {
      const u = userById(userId);
      if (!u || u.active !== 1) throw new ApiError(422, 'validation_failed', 'Choose an active user', [{ path: 'userId', message: 'Choose an active user' }]);
      if (Number((db.prepare('SELECT COUNT(*) AS n FROM users').get() as Row).n) > 1)
        throw new ApiError(409, 'several_users', 'Automatic sign-in is available only while the company has one user.');
    } else {
      const me = userById(actor());
      if (!me?.password_hash)
        throw new ApiError(409, 'no_password', 'Set a password for your own account before turning off automatic sign-in, or you would be locked out.');
    }
    tx(() => {
      db.prepare('UPDATE company_settings SET auto_sign_in_user_id = ?, updated_at = ? WHERE id = 1').run(userId, now());
      log('company_settings', '1', 'auto_sign_in', { userId });
    });
    return sessionFor(userId ? autoSignInUser() : null);
  }

  // ---------- journal entries made on behalf of sales documents ----------
  type SysLine = { accountId: string; debit: bigint; credit: bigint; memo?: string };
  /** KP-1b: the database refuses more document entries, and closing a period, while an entry made for a document has no document (migration 53). This says it first, in plain words. */
  function unfinishedDocumentEntry(): ApiError | null {
    const r = db.prepare(
      `SELECT e.number FROM document_entry_tickets t JOIN journal_entries e ON e.id = t.entry_id
       WHERE t.rowid = (SELECT MAX(rowid) FROM document_entry_tickets) AND t.rowid > (SELECT last_old FROM document_ticket_floor)
         AND NOT EXISTS (SELECT 1 FROM document_links WHERE entry_id = t.entry_id)`).get() as Row | undefined;
    return r ? new ApiError(409, 'document_entry_incomplete', `A journal entry${r.number ? ` (number ${r.number})` : ''} made for a document has no document. Nothing more can be made for a document until Check my books has been looked at.`) : null;
  }
  function closeProblem(key: string): ApiError | null {
    const r = db.prepare(
      `SELECT e.number FROM document_entry_tickets t JOIN journal_entries e ON e.id = t.entry_id
       WHERE substr(e.date, 1, 7) = ? AND t.rowid > (SELECT last_old FROM document_ticket_floor)
         AND NOT EXISTS (SELECT 1 FROM document_links WHERE entry_id = t.entry_id) LIMIT 1`).get(key) as Row | undefined;
    return r ? new ApiError(409, 'document_entry_incomplete', `Period ${key} has a journal entry${r.number ? ` (number ${r.number})` : ''} made for a document that has no document, so it cannot be closed. Run Check my books.`) : null;
  }
  /** Creates and posts the journal entry behind a document. Only the sales code calls this. */
  function createSystemEntry(p: { date: string; memo: string; source: string; lines: SysLine[]; reversalOf?: string }): string {
    if (p.reversalOf) { const cleared = reconcile.reversalProblem(p.reversalOf); if (cleared) throw cleared; } // a line of it was cleared against a bank statement
    const unfinished = unfinishedDocumentEntry(); if (unfinished) throw unfinished;
    const id = randomUUID();
    db.prepare(
      `INSERT INTO journal_entries(id, date, memo, status, reversal_of, source, created_by, device_id, created_at)
       VALUES (?,?,?, 'draft', ?, ?, ?, ?, ?)`,
    ).run(id, p.date, p.memo.slice(0, 500), p.reversalOf ?? null, p.source, actor(), deviceId, now());
    db.prepare('INSERT INTO document_entry_tickets(entry_id, created_at) VALUES (?, ?)').run(id, now());
    const ins = db.prepare('INSERT INTO journal_lines(id, entry_id, line_no, account_id, debit, credit, memo) VALUES (?,?,?,?,?,?,?)');
    p.lines.filter((l) => l.debit > 0n || l.credit > 0n).forEach((l, i) => ins.run(randomUUID(), id, i + 1, l.accountId, l.debit, l.credit, (l.memo ?? '').slice(0, 200)));
    postCore(id);
    return id;
  }
  /** A void is the exact mirror of a document's entry, marked as a void so it is never confused with a manual reversal. */
  function createVoidEntry(origEntryId: string, date: string, memo: string): string {
    const rows = db.prepare('SELECT account_id, CAST(debit AS TEXT) AS debit, CAST(credit AS TEXT) AS credit, memo FROM journal_lines WHERE entry_id = ? ORDER BY line_no').all(origEntryId) as Row[];
    return createSystemEntry({
      date, memo, source: 'void', reversalOf: origEntryId,
      lines: rows.map((r) => ({ accountId: r.account_id, debit: BigInt(r.credit), credit: BigInt(r.debit), memo: r.memo })),
    });
  }

  /** The accounts the sales features depend on. Found by name in older files, created if missing. */
  function ensureSalesAccounts() {
    const cur = db.prepare('SELECT receivables_account_id AS ar, deposits_account_id AS dep, bad_debt_account_id AS bad FROM company_settings WHERE id = 1').get() as Row | undefined;
    if (!cur || (cur.ar && cur.dep && cur.bad)) return;
    const find = (name: string, type: string) =>
      (db.prepare('SELECT id FROM accounts WHERE type = ? AND archived = 0 AND lower(name) = ?').get(type, name.toLowerCase()) as Row | undefined)?.id as string | undefined;
    const make = (name: string, type: 'asset' | 'liability' | 'expense', startCode: number) => {
      let code = Number(codeAt(startCode, chartWidth(db)));
      while (db.prepare('SELECT 1 FROM accounts WHERE code = ?').get(String(code))) code++;
      const id = insertAccount({ code: String(code), name, type });
      log('accounts', id, 'create', { code: String(code), name, reason: 'needed by the sales features' });
      return id;
    };
    tx(() => {
      const ar = cur.ar ?? find('Accounts Receivable', 'asset') ?? make('Accounts Receivable', 'asset', 1100);
      const dep = cur.dep ?? find('Customer Deposits', 'liability') ?? make('Customer Deposits', 'liability', 2400);
      const bad = cur.bad ?? find('Bad Debt Expense', 'expense') ?? make('Bad Debt Expense', 'expense', 6910);
      db.prepare('UPDATE company_settings SET receivables_account_id = ?, deposits_account_id = ?, bad_debt_account_id = ?, updated_at = ? WHERE id = 1').run(ar, dep, bad, now());
      log('company_settings', '1', 'set_sales_accounts', { receivables: ar, deposits: dep, badDebt: bad });
    });
  }

  /** The accounts payables depend on: found by name in older files, created if missing. */
  function ensurePayablesAccounts() {
    const cur = db.prepare('SELECT payables_account_id AS ap, prepayments_account_id AS pre FROM company_settings WHERE id = 1').get() as Row | undefined;
    if (!cur || (cur.ap && cur.pre)) return;
    const find = (name: string, type: string) =>
      (db.prepare('SELECT id FROM accounts WHERE type = ? AND archived = 0 AND lower(name) = ?').get(type, name.toLowerCase()) as Row | undefined)?.id as string | undefined;
    const make = (name: string, type: 'asset' | 'liability', startCode: number) => {
      let code = Number(codeAt(startCode, chartWidth(db)));
      while (db.prepare('SELECT 1 FROM accounts WHERE code = ?').get(String(code))) code++;
      const id = insertAccount({ code: String(code), name, type });
      log('accounts', id, 'create', { code: String(code), name, reason: 'needed by the payables features' });
      return id;
    };
    tx(() => {
      const ap = cur.ap ?? find('Accounts Payable', 'liability') ?? make('Accounts Payable', 'liability', 2000);
      const pre = cur.pre ?? find('Vendor Prepayments', 'asset') ?? make('Vendor Prepayments', 'asset', 1350);
      db.prepare('UPDATE company_settings SET payables_account_id = ?, prepayments_account_id = ?, updated_at = ? WHERE id = 1').run(ap, pre, now());
      log('company_settings', '1', 'set_payables_accounts', { payables: ap, prepayments: pre });
    });
  }

  const sales = createSales({
    db, tx, validate, log, actor, requirePerm, now, today, getSettings, createSystemEntry, createVoidEntry, requireOpenPeriod, isPeriodClosed,
  });

  const reports = createReports({ db, today, balances, period: reportPeriod, accrualIncome: (i) => incomeStatementAccrual(i) });

  const taxReturn = createTaxReturn({ db, tx, log, requirePerm, now, actor, validate });
  const tax = createTax({ db, requirePerm, getSettings, fyRange });

  const productivity = createProductivity({
    db, tx, validate, log, actor, requirePerm, now, today,
    ops: () => ({
      previewEntry, createDraft, postEntry: (id: string) => postEntry(id),
      previewInvoice: sales.api.previewInvoice, createInvoiceDraft: sales.api.createInvoiceDraft, postInvoice: sales.api.postInvoice,
      previewBill: payables.api.previewBill, createBillDraft: payables.api.createBillDraft, postBill: payables.api.postBill,
    }) as any,
  });

  const recurringTimer = createRecurringTimer({
    db, tx, validate, log, actor, requirePerm: (p) => requirePerm(p), now,
    runAsSystem: asSystem, runDue: () => productivity.api.runRecurring() as any,
  });

  const dataio = createDataIo({
    db, tx, requirePerm, today, now, log, getSettings: () => getSettings() as any, logoForPdf: () => logo.forPdf(),
    ops: () => ({
      createAccount, setArchived, createCustomer: sales.api.createCustomer, createVendor: payables.api.createVendor,
      createInvoiceDraft: sales.api.createInvoiceDraft, postInvoice: sales.api.postInvoice, createBillDraft: payables.api.createBillDraft, postBill: payables.api.postBill, createDraft, postEntry, previewEntry,
      createTaxRate: sales.api.createTaxRate, recordPayment: sales.api.recordPayment, recordBillPayment: payables.api.recordBillPayment,
      createCreditMemoDraft: sales.api.createCreditMemoDraft, postCreditMemo: sales.api.postCreditMemo, createVendorCreditDraft: payables.api.createVendorCreditDraft, postVendorCredit: payables.api.postVendorCredit,
      trialBalance, incomeStatement, balanceSheet, cashFlow: reports.api.cashFlow, equityStatement: reports.api.equityStatement, salesTaxSummary: reports.api.salesTaxSummary,
      arAging: sales.api.arAging, apAging: payables.api.apAging,
    }) as any,
  });

  const dashboard = createDashboard({
    db, requirePerm: () => requirePerm('read'), today, balances: (f) => balances(f),
    incomeStatement: (q) => incomeStatementAccrual(q) as any,
    arAging: (asOf) => sales.api.arAging(asOf), apAging: (asOf) => payables.api.apAging(asOf),
    period: (key) => dashboardPeriod(key),
    bankUndecided: () => bank.undecidedCount(),
    bankReversed: () => bank.reversedCount(),
    recurringDue: () => (productivity.api.listRecurring() as { due: number }[]).reduce((a, t) => a + t.due, 0),
  });

  const profile = createProfile({
    db, tx, validate, log, actor, requirePerm: () => requirePerm('read'),
    canManageUsers: () => (ROLE_PERMS[(userById(actor())?.role as string) ?? ''] ?? []).includes('users.manage'),
    userDto: (id) => publicUser(userById(id)!),
  });

  const allowance = createAllowance({
    db, tx, validate, log, actor, now, today, requirePerm: (p) => requirePerm(p), amountDecimals: () => getSettings().amountDecimals,
    arAging: (asOf) => sales.api.arAging(asOf) as any,
    accountBalance: (id, asOf) => balances({ to: asOf }).find((b) => b.id === id)?.balance ?? 0n,
    createAccount: (i) => createAccount(i) as { id: string }, createDraft, postEntry: (id) => postEntry(id), requireOpenPeriod,
  });
  const logo = createLogo({ db, tx, validate, log, actor, now, requirePerm: (p) => requirePerm(p) });
  const loginItem = createLoginItemSetting({ validate, log, tx, requirePerm: (p) => requirePerm(p) });

  const ai = createAi({ db, tx, requirePerm: () => requirePerm('settings.manage'), log, actor, as, now, secrets: opts.secrets ?? null });

  const mail = createMail({ db, tx, validate, log, actor, as, now, secrets: opts.secrets ?? null, microsoft: opts.microsoft ?? createMicrosoftClient(), graph: opts.graph ?? createGraphClient(), isEncrypted: opts.isEncrypted ?? (() => false), defer: opts.defer ?? ((work) => { setImmediate(() => { work().catch(() => { /* a failed move is kept on the move itself */ }); }); }), readBill: (i) => billScan.startBytes(i), outsideAi: { route: () => ai.documentRoute(), ask: askCloudDocument }, cleanup: { route: () => ai.cleanupRoute(), ask: askCloudCleanup }, appleAllowed: () => ai.appleAllowed(), createEntryDraft: (i) => createDraft(i) as { id: string }, addEntryAttachment: (i) => productivity.api.addAttachment({ parentKind: 'journal_entry', parentId: i.entryId, filename: i.filename, contentBase64: i.contentBase64 }), today, fiscalYearStartMonth: () => Number(getSettings().fiscalYearStartMonth), invoices: () => sales.api.listInvoices() as any });

  const bank = createBank({
    db, tx, validate, log, actor, requirePerm, now, getSettings: () => getSettings() as any, aiRoute: ai.route, appleAllowed: ai.appleAllowed,
    ops: () => ({ createDraft, deleteDraft, createAccount, reverseEntry }),
  });

  const reconcile = createReconcile({ db, tx, validate, log, actor, requirePerm, now, today, getSettings });

  const payables = createPayables({
    db, tx, validate, log, actor, requirePerm, now, today, getSettings, createSystemEntry, createVoidEntry, requireOpenPeriod, isPeriodClosed,
    createAccount: (i) => createAccount(i) as { id: string },
  });

  const controlClearing = createControlClearing({
    db, tx, validate, log, actor, requirePerm: (p) => requirePerm(p), now, today, getSettings: () => getSettings() as any, createSystemEntry, createVoidEntry, isPeriodClosed,
    createAccount: (i) => createAccount(i) as { id: string },
    ops: () => ({
      createInvoiceDraft: sales.api.createInvoiceDraft as any, postInvoice: sales.api.postInvoice as any, voidInvoice: (id, i) => sales.api.voidDocument('invoice', id, i),
      createBillDraft: payables.api.createBillDraft as any, postBill: payables.api.postBill as any, voidBill: (id, i) => payables.api.voidPurchase('bill', id, i),
    }),
  });

  const checkPrinting = createChecks({ db, tx, validate, log, actor, requirePerm, now, getSettings, getBillPayment: payables.api.getBillPayment });

  // Dropping a vendor's bill: read it, find or make the vendor, make a draft bill, attach the file. It uses the same functions a person's click does.
  const billScan = createBillScan({
    db, tx, requirePerm: () => requirePerm('sales.write'), getSettings: () => getSettings() as any, appleAllowed: ai.appleAllowed, today, actor, as,
    ops: () => ({
      createVendor: (i) => payables.api.createVendor(i) as { id: string; name: string },
      createBillDraft: (i) => payables.api.createBillDraft(i) as unknown as { id: string; label: string },
      addAttachment: (i) => productivity.api.addAttachment(i),
      createAccount: (i) => createAccount(i) as { id: string },
      listAccounts: () => listAccounts() as any,
    }),
  });

  // ---------- reports ----------
  type Bal = { id: string; code: string; name: string; type: string; normal: string; archived: boolean; debit: bigint; credit: bigint; balance: bigint };

  /** Posted activity per account, optionally limited by dates. The base of every report. */
  function balances(f: { from?: string; to?: string; excludeClosing?: boolean; before?: string }): Bal[] {
    const conds = ["e.status = 'posted'"];
    const params: string[] = [];
    if (f.from) { conds.push('e.date >= ?'); params.push(f.from); }
    if (f.to) { conds.push('e.date <= ?'); params.push(f.to); }
    if (f.before) { conds.push('e.date < ?'); params.push(f.before); }
    if (f.excludeClosing) conds.push("e.source <> 'year_end_close'");
    const rows = db
      .prepare(
        `SELECT a.id, a.code, a.name, a.type, a.normal_balance, a.archived,
                CAST(COALESCE(SUM(l.debit), 0) AS TEXT) AS debit, CAST(COALESCE(SUM(l.credit), 0) AS TEXT) AS credit
         FROM accounts a
         LEFT JOIN (SELECT l.* FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE ${conds.join(' AND ')}) l
           ON l.account_id = a.id
         GROUP BY a.id ORDER BY a.code`,
      )
      .all(...params) as Row[];
    return rows.map((r) => {
      const debit = BigInt(r.debit);
      const credit = BigInt(r.credit);
      return {
        id: r.id, code: r.code, name: r.name, type: r.type, normal: r.normal_balance, archived: r.archived === 1,
        debit, credit, balance: r.normal_balance === 'debit' ? debit - credit : credit - debit,
      };
    });
  }

  const pad2 = (n: number) => String(n).padStart(2, '0');
  const fiscalYearOf = (date: string) => {
    const s = getSettings().fiscalYearStartMonth;
    const y = Number(date.slice(0, 4));
    return Number(date.slice(5, 7)) >= s ? y : y - 1;
  };
  function fyRange(startYear: number) {
    const s = getSettings().fiscalYearStartMonth;
    const keys: string[] = [];
    for (let i = 0; i < 12; i++) {
      const m0 = s - 1 + i;
      keys.push(`${startYear + Math.floor(m0 / 12)}-${pad2((m0 % 12) + 1)}`);
    }
    return { start: `${keys[0]}-01`, end: lastDay(keys[11]), keys, label: s === 1 ? String(startYear) : `${startYear}-${startYear + 1}` };
  }
  function parseQuery(input: unknown) {
    return validate(reportQuery, input ?? {});
  }

  function trialBalance(input: unknown = {}) {
    const q = parseQuery(input);
    accrualOnly(q.basis, 'trial balance');
    const rows = balances({ to: q.asOf, excludeClosing: q.preClosing });
    let td = 0n;
    let tc = 0n;
    const accounts = rows.map((r) => {
      td += r.debit;
      tc += r.credit;
      return {
        accountId: r.id, code: r.code, name: r.name, type: r.type,
        debit: toCanonical(r.debit), credit: toCanonical(r.credit), balance: toCanonical(r.balance),
      };
    });
    return { asOf: q.asOf ?? null, preClosing: !!q.preClosing, accounts, totalDebit: toCanonical(td), totalCredit: toCanonical(tc), balanced: td === tc };
  }

  /** Revenue and expenses over a date range. Year-end closing entries are never included. */
  /** The dates a period report covers: the query's, or this fiscal year up to today. */
  function reportPeriod(input: unknown) {
    const q = parseQuery(input);
    const t = today();
    const from = q.from ?? fyRange(fiscalYearOf(t)).start;
    const to = q.to ?? t;
    if (from > to) throw new ApiError(422, 'validation_failed', 'The start date is after the end date', [{ path: 'from', message: 'Must not be after the end date' }]);
    return { from, to };
  }

  /** The dates behind the dashboard's period choices, by the fiscal year in the settings. */
  function dashboardPeriod(key: PeriodKey) {
    const t = today();
    const cur = fiscalYearOf(t);
    const monthEnd = (ym: string) => `${ym}-${String(new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).getUTCDate()).padStart(2, '0')}`;
    // The twelve months of last year then this one, so "the month before" and "the quarter before" cross a year end without special cases.
    const months = [...fyRange(cur - 1).keys, ...fyRange(cur).keys];
    const now = months.indexOf(t.slice(0, 7));
    const quarterStart = now - (now % 3);
    if (key === 'last_year') { const r = fyRange(cur - 1); return { from: r.start, to: r.end }; }
    if (key === 'this_month') return { from: `${months[now]}-01`, to: t };
    if (key === 'last_month') return { from: `${months[now - 1]}-01`, to: monthEnd(months[now - 1]) };
    if (key === 'this_quarter') return { from: `${months[quarterStart]}-01`, to: t };
    if (key === 'last_quarter') return { from: `${months[quarterStart - 3]}-01`, to: monthEnd(months[quarterStart - 1]) };
    return { from: fyRange(cur).keys[0] + '-01', to: t };
  }

  function incomeStatement(input: unknown = {}) {
    if (parseQuery(input).basis === 'cash') return reports.api.cashIncome(input);
    return { basis: 'accrual' as const, ...incomeStatementAccrual(input) };
  }

  function incomeStatementAccrual(input: unknown = {}) {
    const { from, to } = reportPeriod(input);
    const rows = balances({ from, to, excludeClosing: true });
    const pick = (type: string) => rows.filter((r) => r.type === type && r.balance !== 0n);
    const rev = pick('revenue');
    const exp = pick('expense');
    const sum = (xs: Bal[]) => xs.reduce((a, r) => a + r.balance, 0n);
    const line = (r: Bal) => ({ accountId: r.id, code: r.code, name: r.name, amount: toCanonical(r.balance) });
    return {
      from, to, revenue: rev.map(line), expenses: exp.map(line),
      totalRevenue: toCanonical(sum(rev)), totalExpenses: toCanonical(sum(exp)), netIncome: toCanonical(sum(rev) - sum(exp)),
    };
  }

  /** Assets, liabilities and equity as of a date. Earnings not yet closed to equity appear on their own line. */
  function balanceSheet(input: unknown = {}) {
    const q = parseQuery(input);
    const asOf = q.asOf ?? today();
    const rows = balances({ to: asOf });
    const pick = (type: string) => rows.filter((r) => r.type === type && r.balance !== 0n);
    const sum = (xs: Bal[]) => xs.reduce((a, r) => a + r.balance, 0n);
    const line = (r: Bal) => ({ accountId: r.id, code: r.code, name: r.name, amount: toCanonical(r.balance) });
    let assets = pick('asset');
    let liabilities = pick('liability');
    const equity = pick('equity');
    // cash basis: leave out what is not yet paid; the equity line below takes the difference (reports.ts cashAdjustment)
    const adj = q.basis === 'cash' ? reports.api.cashAdjustment(asOf) : null;
    if (adj) {
      assets = assets.filter((r) => r.id !== adj.receivablesId && r.id !== adj.allowanceId);
      liabilities = liabilities.filter((r) => r.id !== adj.payablesId).map((r) => (adj.unpaidTax.has(r.id) ? { ...r, balance: r.balance - adj.unpaidTax.get(r.id)! } : r)).filter((r) => r.balance !== 0n);
    }
    const unclosed = rows.filter((r) => r.type === 'revenue').reduce((a, r) => a + r.balance, 0n)
      - rows.filter((r) => r.type === 'expense').reduce((a, r) => a + r.balance, 0n);
    const totalEquity = sum(equity) + unclosed + (adj?.timing ?? 0n);
    const diff = sum(assets) - (sum(liabilities) + totalEquity);
    return {
      basis: adj ? ('cash' as const) : ('accrual' as const),
      asOf, assets: assets.map(line), liabilities: liabilities.map(line), equity: equity.map(line),
      unclosedEarnings: toCanonical(unclosed), timingDifference: toCanonical(adj?.timing ?? 0n),
      totalAssets: toCanonical(sum(assets)), totalLiabilities: toCanonical(sum(liabilities)),
      totalEquity: toCanonical(totalEquity), totalLiabilitiesAndEquity: toCanonical(sum(liabilities) + totalEquity),
      balanced: diff === 0n, difference: toCanonical(diff),
    };
  }

  /**
   * The entries behind one account's cash-basis figure (MI-100). Revenue and expense: the entries and payment shares that make up the
   * cash income statement's figure for the account. Balance sheet accounts: the ledger plus, on a sales tax account, the one line that
   * takes out the tax on invoices not yet paid. Receivables, the allowance and payables are not on the cash balance sheet, so they have no
   * cash-basis ledger. Always one account, since a whole cash-basis ledger would not be one the books keep.
   */
  type LedgerOut = { basis: 'accrual' | 'cash'; from: string; to: string; accounts: LedgerAccount[] };
  function cashGeneralLedger(accountId: string | undefined, from: string, to: string): LedgerOut {
    if (!accountId) throw new ApiError(422, 'validation_failed', 'Choose one account. The cash basis is shown for the entries behind a single figure, not as a whole ledger.', [{ path: 'accountId', message: 'Required with the cash basis' }]);
    const acc = db.prepare('SELECT type, normal_balance AS normal FROM accounts WHERE id = ?').get(accountId) as Row;
    if (acc.type === 'revenue' || acc.type === 'expense') return { basis: 'cash', from, to, accounts: [reports.api.cashLedger(accountId, { from, to })] };
    const dayBefore = (d: string) => new Date(Date.parse(d + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
    const end = reports.api.cashAdjustment(to);
    if ([end.receivablesId, end.allowanceId, end.payablesId].includes(accountId))
      throw new ApiError(422, 'validation_failed', 'This account is not on the cash-basis balance sheet: unpaid receivables and unpaid payables are left out until money moves. Choose the accrual basis to see its entries.', [{ path: 'accountId', message: 'Not on the cash basis' }]);
    const base = generalLedger({ accountId, from, to, preClosing: false }) as LedgerOut;
    const a = base.accounts[0];
    // the tax on unpaid invoices the cash basis leaves out of a sales tax (liability) account, as the cash balance sheet does
    const unpaidAt = (d: string) => (acc.type === 'liability' ? reports.api.cashAdjustment(d).unpaidTax.get(accountId) ?? 0n : 0n);
    const uTo = unpaidAt(to);
    const uFrom = unpaidAt(dayBefore(from));
    const move = uTo - uFrom;
    const credit = acc.normal === 'credit';
    // every running balance moves with the opening balance, which the unpaid tax of the day before the start takes down
    const lines = a.lines.map((l) => ({ ...l, balance: toCanonical(parseAmount(l.balance) - uFrom) }));
    const open = parseAmount(a.openingBalance) - uFrom;
    const running = parseAmount(a.closingBalance) - uTo;
    let td = parseAmount(a.totalDebit);
    let tc = parseAmount(a.totalCredit);
    if (move !== 0n) {
      const fall = move > 0n; // the normal balance goes down by what is still unpaid, up by what has since been paid
      const amt = fall ? move : -move;
      const debit = (credit ? fall : !fall) ? amt : 0n;
      const cr = debit === 0n ? amt : 0n;
      td += debit; tc += cr;
      lines.push({ date: to, entryNumber: 0, entryId: null, memo: 'Sales tax on invoices not yet paid, which the cash basis counts only when it is collected', lineMemo: '', source: 'cash_basis_adjustment', debit: toCanonical(debit), credit: toCanonical(cr), balance: toCanonical(running) });
    }
    return { basis: 'cash', from, to, accounts: [{ ...a, lines, openingBalance: toCanonical(open), closingBalance: toCanonical(running), activity: toCanonical(running - open), totalDebit: toCanonical(td), totalCredit: toCanonical(tc) }] };
  }

  /** Every posted line of an account in a date range, with opening, running and closing balances. */
  function generalLedger(input: unknown = {}): LedgerOut {
    const q = parseQuery(input);
    const t = today();
    const to = q.to ?? t;
    const from = q.from ?? fyRange(fiscalYearOf(to)).start; // the fiscal year the end date falls in, so a report drilled into as of last year opens on last year
    const noClosing = !!q.preClosing; // drilling into a figure that leaves the year-end closing entries out must leave them out here too
    if (from > to) throw new ApiError(422, 'validation_failed', 'The start date is after the end date', [{ path: 'from', message: 'Must not be after the end date' }]);
    if (q.accountId && !db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(q.accountId))
      throw new ApiError(404, 'not_found', 'Account not found');
    if (q.basis === 'cash') return cashGeneralLedger(q.accountId, from, to);
    const opening = new Map(balances({ before: from, excludeClosing: noClosing }).map((r) => [r.id, r.balance]));
    const accounts = [];
    for (const a of balances({}).filter((r) => !q.accountId || r.id === q.accountId)) {
      const lines = db
        .prepare(
          `SELECT e.date, e.number, e.id AS entry_id, e.memo, e.source, l.memo AS line_memo,
                  CAST(l.debit AS TEXT) AS debit, CAST(l.credit AS TEXT) AS credit
           FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id AND e.status = 'posted'
           WHERE l.account_id = ? AND e.date >= ? AND e.date <= ?${noClosing ? " AND e.source <> 'year_end_close'" : ''} ORDER BY e.date, e.number, l.line_no`,
        )
        .all(a.id, from, to) as Row[];
      const open = opening.get(a.id) ?? 0n;
      if (!q.accountId && lines.length === 0 && open === 0n) continue;
      let running = open;
      let td = 0n;
      let tc = 0n;
      const out = lines.map((l) => {
        const d = BigInt(l.debit);
        const c = BigInt(l.credit);
        td += d; tc += c;
        running += a.normal === 'debit' ? d - c : c - d;
        return {
          date: l.date, entryNumber: Number(l.number), entryId: l.entry_id, memo: l.memo, lineMemo: l.line_memo,
          source: l.source, debit: toCanonical(d), credit: toCanonical(c), balance: toCanonical(running),
        };
      });
      accounts.push({
        accountId: a.id, code: a.code, name: a.name, type: a.type, normalBalance: a.normal,
        openingBalance: toCanonical(open), lines: out, activity: toCanonical(running - open),
        totalDebit: toCanonical(td), totalCredit: toCanonical(tc), closingBalance: toCanonical(running),
      });
    }
    return { basis: 'accrual', from, to, accounts };
  }

  // ---------- fiscal years ----------
  function ensureRetainedEarnings() {
    const cur = db.prepare('SELECT retained_earnings_account_id AS id FROM company_settings WHERE id = 1').get() as Row | undefined;
    if (!cur || cur.id) return;
    tx(() => {
      let acc = db.prepare("SELECT id FROM accounts WHERE type = 'equity' AND archived = 0 AND lower(name) = 'retained earnings'").get() as Row | undefined;
      if (!acc) {
        let code = Number(codeAt(3100, chartWidth(db)));
        while (db.prepare('SELECT 1 FROM accounts WHERE code = ?').get(String(code))) code++;
        const id = insertAccount({ code: String(code), name: 'Retained Earnings', type: 'equity' });
        log('accounts', id, 'create', { code: String(code), name: 'Retained Earnings', reason: 'default retained earnings account' });
        acc = { id };
      }
      db.prepare('UPDATE company_settings SET retained_earnings_account_id = ?, updated_at = ? WHERE id = 1').run(acc.id, now());
      log('company_settings', '1', 'set_retained_earnings_account', { accountId: acc.id });
    });
  }

  /** Works out what closing a fiscal year would do, and what stands in the way. Changes nothing. */
  function planYearClose(rawYear: number) {
    const y = validate(fiscalYearInput, rawYear);
    const r = fyRange(y);
    const blockers: { code: string; message: string }[] = [];
    const fy = db.prepare('SELECT *, CAST(net_income AS TEXT) AS net_income_text FROM fiscal_years WHERE start_year = ?').get(y) as Row | undefined;
    if (fy) {
      const ce = fy.closing_entry_id ? (db.prepare('SELECT number FROM journal_entries WHERE id = ?').get(fy.closing_entry_id) as Row) : null;
      return { startYear: y, label: r.label, start: r.start, end: r.end, closed: true, closedAt: fy.closed_at as string,
        closingEntryNumber: ce ? Number(ce.number) : null, blockers, lines: [], totalRevenue: '0', totalExpenses: '0', netIncome: toCanonical(BigInt(fy.net_income_text)) };
    }
    if (today() <= r.end) blockers.push({ code: 'not_ended', message: `The fiscal year ${r.label} has not ended yet (it ends ${r.end}).` });
    const first = db.prepare("SELECT MIN(date) AS d FROM journal_entries WHERE status = 'posted'").get() as Row;
    if (first.d) {
      for (let k = fiscalYearOf(first.d); k < y; k++) {
        if (!db.prepare('SELECT 1 FROM fiscal_years WHERE start_year = ?').get(k)) {
          blockers.push({ code: 'previous_year_open', message: `Close the earlier fiscal year ${fyRange(k).label} first.` });
          break;
        }
      }
    }
    const drafts = db.prepare("SELECT COUNT(*) AS n FROM journal_entries WHERE status = 'draft' AND date >= ? AND date <= ?").get(r.start, r.end) as Row;
    if (Number(drafts.n) > 0) blockers.push({ code: 'has_drafts', message: `${drafts.n} draft entr${Number(drafts.n) === 1 ? 'y is' : 'ies are'} dated in this fiscal year. Post or delete them first.` });
    const openMonths = r.keys.slice(0, 11).filter((k) => !isPeriodClosed(`${k}-01`));
    if (openMonths.length) blockers.push({ code: 'months_open', message: `Close these months first: ${openMonths.join(', ')}. The last month is closed automatically with the year.` });
    const re = db.prepare('SELECT a.id, a.type, a.archived FROM company_settings s JOIN accounts a ON a.id = s.retained_earnings_account_id').get() as Row | undefined;
    if (!re || re.type !== 'equity' || re.archived === 1) blockers.push({ code: 'no_retained_earnings', message: 'Choose a retained earnings account in Settings.' });

    const rows = balances({ from: r.start, to: r.end, excludeClosing: true });
    const lines: { accountId: string; code: string; name: string; debit: bigint; credit: bigint }[] = [];
    let rev = 0n;
    let exp = 0n;
    for (const a of rows) {
      if (a.balance === 0n || (a.type !== 'revenue' && a.type !== 'expense')) continue;
      if (a.type === 'revenue') rev += a.balance; else exp += a.balance;
      // Revenue has a credit balance, so it is debited to zero. Expenses are credited to zero.
      const closeWithDebit = (a.type === 'revenue') === (a.balance > 0n);
      const amt = a.balance < 0n ? -a.balance : a.balance;
      lines.push({ accountId: a.id, code: a.code, name: a.name, debit: closeWithDebit ? amt : 0n, credit: closeWithDebit ? 0n : amt });
    }
    const net = rev - exp;
    if (net !== 0n && re) {
      const reAcc = rows.find((a) => a.id === re.id) ?? balances({}).find((a) => a.id === re.id)!;
      lines.push({ accountId: reAcc.id, code: reAcc.code, name: reAcc.name, debit: net < 0n ? -net : 0n, credit: net > 0n ? net : 0n });
    }
    const out = lines.map((l) => ({ accountId: l.accountId, code: l.code, name: l.name, debit: toCanonical(l.debit), credit: toCanonical(l.credit) }));
    return {
      startYear: y, label: r.label, start: r.start, end: r.end, closed: false, closedAt: null as string | null, closingEntryNumber: null as number | null,
      blockers, lines: out, totalRevenue: toCanonical(rev), totalExpenses: toCanonical(exp), netIncome: toCanonical(net),
      raw: lines, netRaw: net, lastKey: r.keys[11],
    };
  }

  function listFiscalYears() {
    const t = today();
    const first = db.prepare("SELECT MIN(date) AS d FROM journal_entries WHERE status = 'posted'").get() as Row;
    const closed = (db.prepare('SELECT start_year FROM fiscal_years').all() as Row[]).map((x) => Number(x.start_year));
    const cur = fiscalYearOf(t);
    const lo = Math.min(cur, first.d ? fiscalYearOf(first.d) : cur, ...closed);
    const out: YearClosePreview[] = [];
    for (let y = cur; y >= lo; y--) out.push(previewYearClose(y));
    return out;
  }

  function previewYearClose(year: number): YearClosePreview {
    const { raw, netRaw, lastKey, ...p } = planYearClose(year) as any;
    return p as YearClosePreview;
  }

  /** Posts the closing entry (revenue and expenses to retained earnings), closes the last month, and locks the year. */
  function closeFiscalYear(year: number) {
    requirePerm('periods.manage');
    const plan = planYearClose(year) as any;
    if (plan.closed) throw new ApiError(409, 'already_closed', `Fiscal year ${plan.label} is already closed`);
    if (plan.blockers.length)
      throw new ApiError(422, 'cannot_close_year', plan.blockers[0].message, plan.blockers.map((b: any) => ({ path: b.code, message: b.message })));
    const unfinished = closeProblem(plan.lastKey); if (unfinished) throw unfinished;
    tx(() => {
      const lastKey: string = plan.lastKey;
      if (isPeriodClosed(`${lastKey}-01`)) {
        db.prepare("UPDATE periods SET status = 'open', reopened_at = ?, reopened_by = ?, reopen_reason = ? WHERE key = ?").run(now(), actor(), 'Year-end close', lastKey);
        log('periods', lastKey, 'reopen', { reason: 'Year-end close' });
        unsealPeriod(lastKey);
      }
      let closingId: string | null = null;
      if (plan.raw.length > 0) {
        closingId = randomUUID();
        db.prepare(
          `INSERT INTO journal_entries(id, date, memo, status, source, created_by, device_id, created_at)
           VALUES (?,?,?, 'draft', 'year_end_close', ?, ?, ?)`,
        ).run(closingId, plan.end, `Year-end close ${plan.label}`, actor(), deviceId, now());
        const ins = db.prepare('INSERT INTO journal_lines(id, entry_id, line_no, account_id, debit, credit, memo) VALUES (?,?,?,?,?,?,?)');
        plan.raw.forEach((l: any, i: number) => ins.run(randomUUID(), closingId, i + 1, l.accountId, l.debit, l.credit, ''));
        postCore(closingId);
      }
      db.prepare(
        `INSERT INTO periods(key, status, closed_at, closed_by) VALUES (?, 'closed', ?, ?)
         ON CONFLICT(key) DO UPDATE SET status = 'closed', closed_at = excluded.closed_at, closed_by = excluded.closed_by`,
      ).run(lastKey, now(), actor());
      log('periods', lastKey, 'close', { reason: 'Year-end close' });
      sealPeriod(lastKey);
      db.prepare('INSERT INTO fiscal_years(start_year, start_date, end_date, closed_at, closed_by, closing_entry_id, net_income) VALUES (?,?,?,?,?,?,?)')
        .run(plan.startYear, plan.start, plan.end, now(), actor(), closingId, plan.netRaw);
      log('fiscal_years', String(plan.startYear), 'close', { netIncome: toCanonical(plan.netRaw), closingEntry: closingId });
    });
    return previewYearClose(year);
  }

  /** Undoes a year-end close: reverses the closing entry and reopens the last month. Months 1 to 11 stay closed. */
  function reopenFiscalYear(year: number, input: unknown) {
    requirePerm('periods.manage');
    const y = validate(fiscalYearInput, year);
    const { reason } = validate(reopenInput, input);
    const fy = db.prepare('SELECT * FROM fiscal_years WHERE start_year = ?').get(y) as Row | undefined;
    if (!fy) throw new ApiError(409, 'not_closed', 'That fiscal year is not closed');
    const later = db.prepare('SELECT start_year FROM fiscal_years WHERE start_year > ? ORDER BY start_year LIMIT 1').get(y) as Row | undefined;
    if (later) throw new ApiError(409, 'later_year_closed', `A later fiscal year (${fyRange(Number(later.start_year)).label}) is closed. Reopen that one first.`);
    tx(() => {
      const lastKey = fyRange(y).keys[11];
      // The database only lets a closed-year record go while this deliberate unlock row exists, and it is gone again before we finish.
      db.prepare('INSERT INTO fiscal_year_unlocks(start_year) VALUES (?)').run(y);
      db.prepare('DELETE FROM fiscal_years WHERE start_year = ?').run(y);
      db.prepare("UPDATE periods SET status = 'open', reopened_at = ?, reopened_by = ?, reopen_reason = ? WHERE key = ?").run(now(), actor(), reason, lastKey);
      log('periods', lastKey, 'reopen', { reason });
      unsealPeriod(lastKey);
      if (fy.closing_entry_id) reverseCore(fy.closing_entry_id as string, fy.end_date as string, { allowClosing: true });
      db.prepare('DELETE FROM fiscal_year_unlocks WHERE start_year = ?').run(y);
      log('fiscal_years', String(y), 'reopen', { reason });
    });
    return previewYearClose(y);
  }

  /** The "check my books" health check. Also run after every automated test. */
  function checkBooks() {
    const checks: { id: string; name: string; ok: boolean; detail: string }[] = [];
    const add = (id: string, name: string, ok: boolean, detail: string) => checks.push({ id, name, ok, detail });

    const unbalanced = db
      .prepare(
        `SELECT e.number FROM journal_entries e WHERE e.status = 'posted' AND
           (SELECT COALESCE(SUM(debit),0) FROM journal_lines WHERE entry_id = e.id)
        <> (SELECT COALESCE(SUM(credit),0) FROM journal_lines WHERE entry_id = e.id)`,
      )
      .all() as Row[];
    add('entries_balanced', 'Every posted entry has debits equal to credits', unbalanced.length === 0,
      unbalanced.length ? `Unbalanced entries: ${unbalanced.map((r) => r.number).join(', ')}` : 'All posted entries balance');

    const twice = db.prepare('SELECT reversal_of AS id FROM journal_entries WHERE reversal_of IS NOT NULL GROUP BY reversal_of HAVING COUNT(*) > 1').all() as Row[];
    const chained = db.prepare('SELECT e.number FROM journal_entries e JOIN journal_entries o ON o.id = e.reversal_of WHERE o.reversal_of IS NOT NULL').all() as Row[];
    add('reversals_once', 'Every entry is reversed at most once, and no reversing entry is reversed', twice.length === 0 && chained.length === 0,
      twice.length || chained.length ? `${twice.length} entries reversed more than once, ${chained.length} reversals of a reversal` : 'No entry is reversed twice');

    const tb = trialBalance();
    add('trial_balance', 'Trial balance debits equal credits', tb.balanced, `Debits ${tb.totalDebit}, credits ${tb.totalCredit}`);

    const sums: Record<string, bigint> = {};
    for (const a of tb.accounts) sums[a.type] = (sums[a.type] ?? 0n) + parseAmount(a.balance);
    const assets = sums.asset ?? 0n;
    const right = (sums.liability ?? 0n) + (sums.equity ?? 0n) + (sums.revenue ?? 0n) - (sums.expense ?? 0n);
    add('accounting_equation', 'Assets = liabilities + equity + (revenue - expenses)', assets === right,
      `Assets ${toCanonical(assets)}, other side ${toCanonical(right)}`);

    const nums = db.prepare("SELECT COUNT(*) AS n, MIN(number) AS lo, MAX(number) AS hi FROM journal_entries WHERE status = 'posted'").get() as Row;
    const n = Number(nums.n);
    const contiguous = n === 0 || (Number(nums.lo) === 1 && Number(nums.hi) === n);
    add('numbering', 'Entry numbers are sequential with no gaps', contiguous, n === 0 ? 'No posted entries yet' : `${n} posted, numbered ${nums.lo} to ${nums.hi}`);

    const badRev = db
      .prepare(
        `SELECT e.number FROM journal_entries e LEFT JOIN journal_entries o ON o.id = e.reversal_of
         WHERE e.reversal_of IS NOT NULL AND (o.status IS NULL OR o.status <> 'posted')`,
      )
      .all() as Row[];
    add('reversals', 'Every reversing entry points to a posted entry', badRev.length === 0, badRev.length ? `Problem entries: ${badRev.map((r) => r.number).join(', ')}` : 'OK');

    const lateInClosed = db
      .prepare(
        `SELECT e.number FROM journal_entries e JOIN periods p ON p.key = substr(e.date, 1, 7)
         WHERE e.status = 'posted' AND p.status = 'closed' AND e.posted_at > p.closed_at`,
      )
      .all() as Row[];
    add('closed_periods', 'Nothing was posted into a period after it was closed', lateInClosed.length === 0,
      lateInClosed.length ? `Entries posted after close: ${lateInClosed.map((r) => r.number).join(', ')}` : 'Closed periods are intact');

    const unlogged = db
      .prepare(
        `SELECT e.number FROM journal_entries e WHERE e.status = 'posted' AND NOT EXISTS (
           SELECT 1 FROM change_log c WHERE c.table_name = 'journal_entries' AND c.record_id = e.id AND c.action IN ('post', 'reverse'))`,
      )
      .all() as Row[];
    add('audit_trail', 'Every posted entry has an audit trail record', unlogged.length === 0,
      unlogged.length ? `Entries without a record: ${unlogged.map((r) => r.number).join(', ')}` : 'Audit trail is complete');

    const chain = auditChain();
    add('audit_chain', 'The audit trail is unbroken: no record was removed, changed or slipped in', chain.problem === null,
      chain.problem ?? `${chain.rows} chained record${chain.rows === 1 ? '' : 's'}${chain.rows ? `, ending ${chain.head.slice(0, 12)}` : ''}`);

    const seals = checkSeals();
    add('period_seals', 'Every closed month still holds exactly what it held when it was closed', seals.problem === null,
      seals.problem ?? (seals.count ? `${seals.count} closed month${seals.count === 1 ? '' : 's'} sealed and unchanged` : 'No months are sealed here'));

    const anchors = checkAnchors();
    add('audit_anchor', 'The audit trail still matches the checkpoints kept outside the company file', anchors.problem === null,
      anchors.problem ?? (anchors.count ? `${anchors.count} checkpoint${anchors.count === 1 ? '' : 's'} agree` : 'No outside checkpoints are kept here'));

    const bankProblems = bank.healthProblems();
    add('bank_totals', 'Every imported bank statement adds up: opening balance plus its lines equals the closing balance', bankProblems.totals.length === 0,
      bankProblems.totals.length ? bankProblems.totals.slice(0, 3).join('; ') : 'Statements add up');
    add('bank_links', 'Every bank line that was matched or turned into an entry still agrees with it', bankProblems.links.length === 0,
      bankProblems.links.length ? bankProblems.links.slice(0, 3).join('; ') : 'Bank lines agree with the books');
    add('bank_twice', 'No transfer between your accounts was entered once from each statement', bankProblems.twice.length === 0,
      bankProblems.twice.length ? `${bankProblems.twice.length} look entered twice; open Bank, then Entered twice: ${bankProblems.twice.slice(0, 3).join('; ')}` : 'None found');

    const mailProblems = mail.healthProblems();
    add('mail_mailboxes', 'Every connected mailbox was approved by an owner, at the access it uses, and has someone who may look after it', mailProblems.mailboxes.length === 0,
      mailProblems.mailboxes.length ? mailProblems.mailboxes.slice(0, 3).join('; ') : 'Mailboxes are in order');
    add('mail_documents', 'Every file captured from mail is still exactly what was captured', mailProblems.documents.length === 0,
      mailProblems.documents.length ? mailProblems.documents.slice(0, 3).join('; ') : 'Captured files are intact');
    add('mail_captures', 'Every capture is held, released or rejected the way the rules say', mailProblems.captures.length === 0,
      mailProblems.captures.length ? mailProblems.captures.slice(0, 3).join('; ') : 'Captures are in order');
    add('mail_hold', 'Nothing has been held for more than a day past its 7 days', mailProblems.overdue === 0,
      mailProblems.overdue ? `${mailProblems.overdue} held item(s) are overdue for release: the program that releases them is not running` : 'Nothing is overdue');
    add('mail_filings', 'Mail is moved only in a mailbox approved with full access', mailProblems.filings.length === 0,
      mailProblems.filings.length ? mailProblems.filings.join('; ') : 'No mail was moved where it should not be');
    add('mail_invoice_links', 'Every mail linked to an invoice is a released document, linked to a posted invoice by an owner or bookkeeper', mailProblems.links.length === 0,
      mailProblems.links.length ? mailProblems.links.join('; ') : 'Mail-to-invoice links are in order');

    const badYears: number[] = [];
    for (const fy of db.prepare('SELECT * FROM fiscal_years').all() as Row[]) {
      const nonZero = balances({ to: fy.end_date as string }).some((r) => (r.type === 'revenue' || r.type === 'expense') && r.balance !== 0n);
      if (nonZero) badYears.push(Number(fy.start_year));
    }
    add('year_end', 'Closed fiscal years have no revenue or expense left open', badYears.length === 0,
      badYears.length ? `Fiscal years with leftover balances: ${badYears.join(', ')}` : 'Closing entries leave revenue and expenses at zero');

    sales.addChecks(add);
    payables.addChecks(add);
    controlClearing.addChecks(add);
    checkPrinting.addChecks(add);
    reconcile.addChecks(add);
    reports.addChecks(add);
    productivity.addChecks(add);
    profile.addChecks(add);
    logo.addChecks(add);
    allowance.addChecks(add);

    const present = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Row[]).map((r) => r.name as string));
    const missing = EXPECTED_TRIGGERS.filter((t) => !present.has(t));
    const recursive = Number((db.prepare('PRAGMA recursive_triggers').get() as Row).recursive_triggers) === 1;
    const fkeys = Number((db.prepare('PRAGMA foreign_keys').get() as Row).foreign_keys) === 1;
    const altered = schemaProblems(db, (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    add('safeguards', 'All database safeguards are installed and switched on', missing.length === 0 && altered.length === 0 && recursive && fkeys,
      altered.length ? `The file's rules differ from this program's: ${altered.slice(0, 3).join('; ')}` : missing.length ? `Missing safeguards: ${missing.join(', ')}`
        : !recursive ? 'The setting that makes delete safeguards fire for replace statements is off'
        : !fkeys ? 'Foreign key checking is off' : `${EXPECTED_TRIGGERS.length} safeguards present`);

    const owners = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'owner' AND active = 1").get() as Row;
    const auto = autoId();
    const autoOk = !auto || !!db.prepare('SELECT 1 FROM users WHERE id = ? AND active = 1').get(auto);
    const reRow = db.prepare('SELECT a.type, a.archived FROM company_settings s JOIN accounts a ON a.id = s.retained_earnings_account_id').get() as Row | undefined;
    const reOk = taxReturn.isReturn() || (!!reRow && reRow.type === 'equity' && reRow.archived === 0); // a tax return file has no books, so no retained earnings
    add('access', 'There is an active owner, and sign-in and retained earnings settings are valid', Number(owners.n) > 0 && autoOk && reOk,
      Number(owners.n) === 0 ? 'No active owner' : !autoOk ? 'The automatic sign-in user is inactive' : !reOk ? 'The retained earnings account is missing, archived or not equity' : `${owners.n} active owner(s)`);

    if (taxReturn.isReturn()) {
      const has = db.prepare("SELECT (SELECT COUNT(*) FROM tax_returns) AS r, (SELECT COUNT(*) FROM tax_filers WHERE role = 'taxpayer') AS t").get() as Row;
      add('tax_return', 'The file holds one return with its taxpayer', Number(has.r) === 1 && Number(has.t) === 1, Number(has.r) === 1 && Number(has.t) === 1 ? 'One return, one taxpayer' : 'The return or its taxpayer is missing');
    }
    const sound: string[] = [];
    for (const fy of db.prepare('SELECT * FROM fiscal_years').all() as Row[]) {
      const closed = db.prepare("SELECT COUNT(*) AS n FROM periods WHERE status = 'closed' AND key >= substr(?, 1, 7) AND key <= substr(?, 1, 7)").get(fy.start_date, fy.end_date) as Row;
      if (Number(closed.n) !== 12) sound.push(`${fy.start_year} has ${closed.n} closed months instead of 12`);
    }
    const orphans = db.prepare(
      `SELECT e.number FROM journal_entries e WHERE e.status = 'posted' AND e.source = 'year_end_close' AND e.reversal_of IS NULL
         AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reversal_of = e.id)
         AND NOT EXISTS (SELECT 1 FROM fiscal_years f WHERE f.closing_entry_id = e.id)`).all() as Row[];
    if (orphans.length) sound.push(`closing entries without a fiscal year: ${orphans.map((r) => r.number).join(', ')}`);
    add('fiscal_years', 'Closed fiscal years are complete and each closing entry belongs to one', sound.length === 0, sound.length ? sound.join('; ') : 'Fiscal years are consistent');

    const drafts = db.prepare("SELECT COUNT(*) AS n FROM journal_entries WHERE status = 'draft'").get() as Row;
    add('drafts', 'Draft entries (not yet in the books)', true, `${drafts.n} draft(s). Drafts are not included in any report`);

    return { ok: checks.every((c) => c.ok), checks };
  }

  // Setting a file up (a new file's first owner and starter accounts, and the special accounts every file needs) is the engine's own work, recorded under the seeded owner.
  as(SEED_OWNER_ID, () => { seedIfEmpty(); if (!taxReturn.isReturn()) { ensureRetainedEarnings(); ensureSalesAccounts(); ensurePayablesAccounts(); } });

  return {
    getSettings, updateSettings, listAccounts, createAccount, updateAccount, renumberAccounts, setTaxCategory,
    taxReturn: taxReturn.read, setFilingStatus: taxReturn.setFilingStatus, setFiler: taxReturn.setFiler, removeSpouse: taxReturn.removeSpouse, linkCompany: taxReturn.linkCompany, unlinkCompany: taxReturn.unlinkCompany,
    listTaxFacts: taxReturn.listFacts, recordTaxDocument: taxReturn.recordDocument, listTaxBlockers: taxReturn.listBlockers, setAsideTaxBlocker: taxReturn.setAsideBlocker, requireTaxDocumentAccess: taxReturn.requireDocumentAccess, confirmTaxFacts: taxReturn.confirmFacts, listTaxDocuments: taxReturn.listDocuments, setTaxFact: taxReturn.setFact, removeTaxFact: taxReturn.removeFact, taxYearReport: tax.taxYearReport, taxEntries: tax.taxEntries, taxDocument: tax.taxDocument,
    requireTaxExport: () => { requirePerm('data.export'); },
    taxReportExport: (input: unknown) => { requirePerm('data.export'); const r = tax.taxYearReport(input); return { filename: `profit-and-loss-${r.company.name.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'company'}-${r.year}.csv`, contentType: 'text/csv; charset=utf-8', bytes: Buffer.from(taxReportCsv(r, today()), 'utf8') }; },
    setArchived, deleteAccount,
    listEntries, loadEntry, previewEntry, createDraft, updateDraft, deleteDraft, postEntry, postableDrafts, postAllDrafts, postChosenDrafts, reverseEntry, reverseAndReenter, checkReversal,
    listPeriods, closePeriod, reopenPeriod, listAudit,
    trialBalance, incomeStatement, balanceSheet, generalLedger,
    as, requirePerm, logFileEvent, autoSignInUser, userForToken, login, logout, listSessions, signOutOthers, endSessionsOf, endAllSessions, endDeviceSessions, recordRevision, revisionsOf, changeVersion, logDenied, prepareForHub, logSecurityEvent, auditChain, anchorAudit, sessionFor, confirmSelf, listUsers, createUser, updateUser, setPassword, setAutoSignIn,
    listFiscalYears, previewYearClose, closeFiscalYear, reopenFiscalYear,
    checkBooks, acceptOutsideCheckpoints,
    ...sales.api,
    ...payables.api,
    ...controlClearing.api,
    ...checkPrinting.api,
    /** Takes (or finds) the check number of a posted bill payment, records the print in the change log, and returns what the check PDF is made from. */
    printBillPaymentCheck: (id: string, input: unknown) => checkPrinting.print(id, input),
    ...productivity.api,
    ...recurringTimer.api,
    /** One look at this company file by the engine host's timer (never reachable from a request). Does nothing while the timer is off. */
    recurringTimerTick: () => recurringTimer.tick(),
    ...profile.api,
    ...logo.api,
    launchAtLogin: loginItem.launchAtLogin,
    ...allowance.api,
    invoicePdfData: (id: string) => ({ ...sales.api.invoicePdfData(id), logo: logo.forPdf() }),
    customerStatementPdfData: (id: string, asOf?: string) => ({ ...sales.api.customerStatementPdfData(id, asOf), logo: logo.forPdf() }),
    /**
     * What the "Email" dialog starts from (MI-97): the customer's address on file, a subject and a message to edit, and the mailboxes Books may save a draft in
     * (approved with full access, looked after by this person or, for an owner, any). Books never sends: it saves a draft for a person to send.
     */
    emailDraftOptions: (kind: 'invoice' | 'statement', id: string, asOf?: string) => {
      requirePerm('sales.write');
      const company = String(getSettings().name);
      let customerId: string; let subject: string; let body: string;
      if (kind === 'invoice') {
        const i = sales.api.getInvoice(id);
        if (i.status !== 'posted') throw new ApiError(409, 'not_posted', 'Only a posted invoice can be emailed.');
        customerId = i.customerId;
        subject = `Invoice ${i.label} from ${company}`;
        body = `Hello,\n\nPlease find invoice ${i.label} attached. The amount due is ${i.balance} and it is due on ${i.dueDate}.\n\nThank you,\n${company}`;
      } else {
        const s = sales.api.customerStatement(id, asOf);
        customerId = id;
        subject = `Statement from ${company} as of ${s.asOf}`;
        body = `Hello,\n\nPlease find your statement as of ${s.asOf} attached. The amount due is ${s.amountDue}.\n\nThank you,\n${company}`;
      }
      const c = sales.api.getCustomer(customerId);
      let mailboxes: { id: string; address: string; displayName: string }[] = [];
      try { mailboxes = (mail.api.listMailboxes() as any[]).filter((m) => m.status === 'approved' && m.access === 'full' && !m.needsSignIn).map((m) => ({ id: m.id, address: m.address, displayName: m.displayName })); } catch { /* this person may not look after a mailbox */ }
      return { to: String(c.email ?? ''), subject, body, mailboxes };
    },
    emailInvoiceDraft: async (id: string, input: any) => {
      requirePerm('sales.write');
      const i = sales.api.getInvoice(id);
      if (i.status !== 'posted') throw new ApiError(409, 'not_posted', 'Only a posted invoice can be emailed.');
      const who = actor(); // the rendering waits, and the request's user is only set while the call is running
      const bytes = await renderInvoicePdf({ ...sales.api.invoicePdfData(id), logo: logo.forPdf() } as any);
      return as(who, () => mail.saveDocumentDraft(String(input?.mailboxId ?? ''), { to: input?.to, subject: input?.subject, body: input?.body, fileName: `${i.label}.pdf`.replace(/[^A-Za-z0-9._-]/g, '_'), bytes, link: { kind: 'invoice', invoiceId: id, customerId: i.customerId } }));
    },
    emailStatementDraft: async (customerId: string, input: any) => {
      requirePerm('sales.write');
      const data = { ...sales.api.customerStatementPdfData(customerId, input?.asOf || undefined), logo: logo.forPdf() };
      const who = actor();
      const bytes = await renderStatementPdf(data as any);
      return as(who, () => mail.saveDocumentDraft(String(input?.mailboxId ?? ''), { to: input?.to, subject: input?.subject, body: input?.body, fileName: `Statement-${data.statement.customer.name}-${data.statement.asOf}.pdf`.replace(/[^A-Za-z0-9._-]/g, '_'), bytes, link: { kind: 'statement', customerId, asOf: data.statement.asOf } }));
    },
    ...dashboard.api,
    ...dataio.api,
    ...bank.api,
    ...reconcile.api,
    ...mail.api,
    /** Posting a bill read from mail: say plainly why it waits for its sender to be confirmed (the database refuses the same thing on its own, for every way of posting). */
    postBill: (id: string) => { requirePerm('sales.write'); mail.refuseUnconfirmedBill(id); return payables.api.postBill(id); },
    /** A working access token for a mailbox, for the monitor only: never reachable from a route (the token never leaves the hub). */
    mailAccessToken: mail.accessToken,
    /** What the 15-minute timer runs (MI-13): release what has waited, then check every approved mailbox. Called by the server's timer and by tests, never a route. */
    mailTick: mail.tick,
    /** Carries out the moves waiting in one mailbox (filing). Called by the timer, a check and tests, never a route. */
    mailFile: mail.fileMail,
    startBillDrop: billScan.start, billDropProgress: billScan.progress,
    /** What this computer can do that depends on the system: reading scans and the on-device model. For the screens to say so plainly, instead of failing later. */
    capabilities: () => ({ platform: process.platform, ocr: ocrStatus(), localModel: { name: 'Apple Intelligence', ...appleReady() } }),
    aiStatus: ai.status, aiVerify: ai.verify, aiConnect: ai.connect, aiAgree: ai.agree, aiModels: ai.models, aiDisconnect: ai.disconnect, aiSetAllowed: ai.setAllowed,
    cashFlow: reports.api.cashFlow, equityStatement: reports.api.equityStatement, salesTaxSummary: reports.api.salesTaxSummary, setCashFlow,
  };
}

export type Service = ReturnType<typeof createService>;
