// The UI only talks to the engine through this file. It never touches the database
// and never does accounting math: totals, balances and checks all come from the engine.
import { appAdmin } from './appAdmin';
export type Issue = { path: string; message: string };

/** Present only inside the desktop app. The screens use it for things a web page cannot do, like choosing a file on the computer. */
declare global {
  interface Window { booksDesktop?: { isDesktop: true; pickBackupFile: () => Promise<string | null>; pickBackupFolder: () => Promise<string | null>; pickFolder: () => Promise<string | null>; showCompanyFolder: () => Promise<void>; info: () => Promise<{ product: string; version: string; folder: string; platform: string } | null> } }
}
/** The developer panel is for building the program, not for using it. */
export const SHOW_DEV_PANEL = !(import.meta as unknown as { env?: { PROD?: boolean } }).env?.PROD;
export class ApiFailure extends Error {
  code: string;
  issues: Issue[];
  constructor(code: string, message: string, issues: Issue[] = []) {
    super(message);
    this.code = code;
    this.issues = issues;
  }
}

const TOKEN_KEY = 'books.session';
export const getToken = (): string | null => { try { return sessionStorage.getItem(TOKEN_KEY); } catch { return null; } };
export const setToken = (t: string | null) => { try { if (t) sessionStorage.setItem(TOKEN_KEY, t); else sessionStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ } };

// Several companies stay open at once, and each keeps its own sign-in. So that switching to one that is already open does not ask
// for the password again, the sign-in of the company you are leaving is remembered (for this browser tab only, like the sign-in itself).
// The engine still decides: an idle or ended sign-in is refused and the sign-in screen comes up as usual.
const SAVED_KEY = 'books.company-sign-ins';
const readSaved = (): Record<string, string> => { try { const v = JSON.parse(sessionStorage.getItem(SAVED_KEY) ?? '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; } };
const writeSaved = (m: Record<string, string>) => { try { sessionStorage.setItem(SAVED_KEY, JSON.stringify(m)); } catch { /* ignore */ } };
/** Remembers the current sign-in as belonging to the company `file` that is active right now. */
export const rememberSignIn = (file: string) => { const t = getToken(); if (!t) return; writeSaved({ ...readSaved(), [file]: t }); };
export const forgetSignIn = (file: string) => { const m = readSaved(); delete m[file]; writeSaved(m); };
let pendingSignIn: string | null = null;
/** Called once switching to `file` has worked: the next restart of the app uses that company's remembered sign-in, if there is one. */
export const prepareSwitchTo = (file: string) => { pendingSignIn = readSaved()[file] ?? null; };
/** The remembered sign-ins of the other open companies, sent with the tax-year report so each company is read as someone allowed in it. */
export const savedSignIns = (): Record<string, string> => readSaved();
export const takePendingSignIn = (): string | null => { const t = pendingSignIn; pendingSignIn = null; return t; };

/** Tells the app that sign-in or the open company changed under it, so it can show the right screen. */
const notify = (kind: 'auth' | 'company') => window.dispatchEvent(new Event(`books:${kind}`));

/** File actions (list, open, new, backups, restore, delete) need the Administrator's proof, which the engine hands out at the start-up login. */
const FILE_ACTION = /^\/api\/company\/(files$|new$|open$|backups|restore$|delete$|recovery-seed\/(new|confirm)$)/;
/** The proof for file actions: the one held, or a fresh one asked for with the Administrator's name and password kept in this window's memory. */
export async function adminProof(fresh = false): Promise<string | null> {
  if (!fresh && appAdmin.proof()) return appAdmin.proof();
  if (!appAdmin.has()) return null;
  try {
    const r = await fetch('/api/company/app-login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: appAdmin.username(), password: appAdmin.password() }) });
    const j = await r.json().catch(() => null) as { proof?: string } | null;
    if (r.ok && j?.proof) { appAdmin.setProof(j.proof); return j.proof; }
  } catch { /* the call below reports it */ }
  appAdmin.setProof(null);
  return null;
}

let stepUpAsk: ((wrong: boolean) => Promise<string | null>) | null = null;
/** The dialog that asks for the person's own password registers itself here (see StepUp.tsx). */
export const setStepUpAsk = (f: typeof stepUpAsk) => { stepUpAsk = f; };
type Retry = { proof?: boolean; confirm?: string; again?: boolean };

export async function api<T>(method: string, path: string, body?: unknown, retry: Retry = {}): Promise<T> {
  const token = getToken();
  const proof = FILE_ACTION.test(path) ? await adminProof(!!retry.proof) : null;
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(proof ? { 'x-books-admin': proof } : {}), ...(retry.confirm ? { 'x-books-confirm': retry.confirm } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    // LP-2: a reading (GET) changes nothing, so when the connection was dropped once (an idle connection closed by the engine just as it was reused)
    // it is asked again once, quietly. Anything that writes is never repeated: the person is told, and nothing is done twice.
    if (method === 'GET' && !retry.again) { await new Promise((r) => setTimeout(r, 300)); return api<T>(method, path, body, { ...retry, again: true }); }
    throw new ApiFailure('offline', 'Cannot reach the engine. Is it running?');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const e = data?.error;
    const code = e?.code ?? 'error';
    if (res.status === 403 && code === 'admin_required' && !retry.proof && appAdmin.has()) return api<T>(method, path, body, { ...retry, proof: true });
    if (res.status === 401 && (code === 'step_up_required' || code === 'step_up_failed') && stepUpAsk) {
      const pw = await stepUpAsk(code === 'step_up_failed');
      if (pw) return api<T>(method, path, body, { ...retry, confirm: pw });
      throw new ApiFailure('step_up_cancelled', 'Cancelled. Nothing was changed.');
    } // the proof ended (idle, restart): ask for a new one once
    // Only when the sign-in this request used is still the current one: a slow answer to a request made before a new sign-in must not end the new one.
    if (res.status === 401 && (code === 'login_required' || code === 'session_expired') && getToken() === token) { setToken(null); notify('auth'); }
    if (res.status === 423) notify('company');
    if (code === 'device_removed') window.dispatchEvent(new Event('books:link')); // spoke mode: the server no longer knows this computer
    throw new ApiFailure(code, e?.message ?? `Request failed (${res.status})`, e?.issues ?? []);
  }
  return data as T;
}

/** Downloads a file the engine serves (a backup). A plain link cannot carry the sign-in token. */
export async function downloadFile(path: string, filename: string, confirm?: string): Promise<void> {
  const token = getToken();
  const proof = FILE_ACTION.test(path) ? await adminProof() : null;
  const res = await fetch(path, { headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(proof ? { 'x-books-admin': proof } : {}), ...(confirm ? { 'x-books-confirm': confirm } : {}) } });
  if (!res.ok) {
    const j = await res.json().catch(() => null) as { error?: { code?: string } } | null;
    const c = j?.error?.code;
    if (res.status === 401 && (c === 'step_up_required' || c === 'step_up_failed') && stepUpAsk) { const pw = await stepUpAsk(c === 'step_up_failed'); if (pw) return downloadFile(path, filename, pw);  throw new ApiFailure('step_up_cancelled', 'Cancelled. Nothing was done.'); }
    throw new ApiFailure('download_failed', 'The download failed');
  }
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/** Like downloadFile, but sends a body, so a password never travels in the address. The file name comes from the engine. */
export async function downloadFilePost(path: string, body: unknown, fallbackName: string, confirm?: string): Promise<void> {
  const token = getToken();
  const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(confirm ? { 'x-books-confirm': confirm } : {}) }, body: JSON.stringify(body) });
  if (!res.ok) {
    const j = await res.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
    const c = j?.error?.code;
    if (res.status === 401 && (c === 'step_up_required' || c === 'step_up_failed') && stepUpAsk) { const pw = await stepUpAsk(c === 'step_up_failed'); if (pw) return downloadFilePost(path, body, fallbackName, pw);  throw new ApiFailure('step_up_cancelled', 'Cancelled. Nothing was done.'); }
    throw new ApiFailure('download_failed', j?.error?.message ?? 'The download failed');
  }
  const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? fallbackName;
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export type PublicUser = { id: string; username: string; name: string; firstName: string | null; lastName: string | null; initials: string; avatarVersion: string | null; role: 'owner' | 'bookkeeper' | 'viewer'; active: boolean; hasPassword: boolean; createdAt: string | null; autoSignIn: boolean; /** may connect a mailbox (an owner always may) */ connector: boolean };
export type SessionInfo = { user: PublicUser | null; loginRequired: boolean; autoSignInEnabled: boolean; permissions: string[]; companyName: string; noCompany?: boolean };
export type CompanyInfo = { open: false; folder: string } | { open: true; file: string; name: string; kind?: 'books' | 'return'; encrypted: boolean; sizeBytes: number; folder: string; /** the password is kept in the keychain and the file opens at start */ autoUnlock?: boolean; /** this computer has an operating-system keychain */ keychain?: boolean; /** the folder is inside a syncing service's folder (iCloud Drive, Dropbox, OneDrive, Google Drive, Box) */ syncedFolder?: string | null };
export type CompanyFile = { file: string; sizeBytes: number; modified: string; encrypted: boolean; current: boolean; /** open in the background, watching */ open: boolean; name: string | null; /** books or a tax return; null while an encrypted file is closed */ kind: 'books' | 'return' | null; folder: string; missing: boolean; syncedFolder?: string | null };
export type BackupKind = 'automatic' | 'safety' | 'manual' | 'imported' | 'company_deleted';
export type BackupFile = { file: string; sizeBytes: number; modified: string; encrypted: boolean; kind: BackupKind; reason?: 'period_close' | 'year_close' | 'restore'; healthOk?: boolean | null };
export type Tiers = { daily: number; weekly: number; quarterly: number; annual: number };
export type AutoBackupStatus = {
  tiers: Tiers; limits: Record<keyof Tiers, [number, number]>; defaults: Tiers;
  last: { file: string; at: string } | null; today: boolean; problem: { at: string; message: string } | null; clockBlocked: boolean;
  second: { path: string; reachable: boolean; problem: string | null } | null;
  safety: { file: string; reason: string; madeBefore: string; at: string; healthOk: boolean | null; failedChecks: string[] }[];
  disk: { fileBytes: number; usedBytes: number; mostBytes: number; freeBytes: number | null };
};

export type Settings = {
  /** The revision this record had when it was read; sent back with an edit so the engine can tell the screen is out of date (see Live.tsx). */
  rev?: number;
  name: string; currency: string; fiscalYearStartMonth: number; amountDecimals: number; unitDecimals: number;
  taxRounding: 'line' | 'document'; dateFormat: string; numberFormat: 'us' | 'eu' | 'plain';
  /** books, or a tax return file (one return for one tax year) */ kind: 'books' | 'return';
  productName: string; accentColor: string; /** fingerprint of the company logo, or null when there is none */ logoVersion?: string | null; appleIntelligence: boolean; aiRemote: 'none' | 'anthropic' | 'openai'; aiModel: string; aiMaxLines: number; retainedEarningsAccountId: string;
  receivablesAccountId: string; depositsAccountId: string; badDebtAccountId: string; allowanceAccountId?: string;
  invoicePrefix: string; paymentPrefix: string; creditMemoPrefix: string; refundPrefix: string; writeoffPrefix: string; defaultTermsDays: number;
  salesAccountsLocked?: boolean;
  payablesAccountId: string; prepaymentsAccountId: string;
  billPrefix: string; billPaymentPrefix: string; vendorCreditPrefix: string; vendorRefundPrefix: string; billWriteoffPrefix?: string; billWriteoffAccountId?: string;
  payablesAccountsLocked?: boolean;
};
export type Account = { id: string; code: string; name: string; type: string; normalBalance: string; archived: boolean; hasHistory: boolean; hasBalance: boolean; isRetainedEarnings: boolean; cashFlow: 'cash' | 'operating' | 'investing' | 'financing' | null; taxCategory: string | null; isControl: boolean };
/** The accounts money can move through: active asset accounts marked as bank or cash (cash flow class "cash"), apart from the ones the documents control. The engine and the database refuse any other. */
export const bankAccounts = (accounts: Account[], ...apart: (string | null | undefined)[]) => accounts.filter((a) => a.type === 'asset' && a.cashFlow === 'cash' && !a.archived && !apart.includes(a.id));
export const NO_BANK_HINT = 'There is no bank or cash account yet. In Accounts, add one (tick “This is a bank or cash account”) or set an asset account’s cash flow to cash.';
export type Line = { id: string; lineNo: number; accountId: string; accountCode: string; accountName: string; debit: string; credit: string; memo: string };
export type Entry = {
  /** The revision this record had when it was read; sent back with an edit so the engine can tell the screen is out of date (see Live.tsx). */
  rev?: number;
  id: string; number: number | null; date: string; memo: string; status: 'draft' | 'posted'; reversalOf: string | null; reversedBy: number | null;
  source: string; totalDebit: string; totalCredit: string; lines: Line[]; postedAt: string | null;
  onStatements?: { lineId: string; date: string; description: string; amount: string; account: string; filename: string }[];
};
export type Preview = { valid: boolean; issues: Issue[]; totalDebit: string | null; totalCredit: string | null; difference: string | null; balanced: boolean; periodClosed: boolean };
export type StatementLine = { accountId: string; code: string; name: string; amount: string };
export type IncomeStatement = { basis?: 'accrual' | 'cash'; accrualNetIncome?: string; timingDifference?: string; bridge?: { accountId: string; code: string; name: string; type: string; accrual: string; cash: string; difference: string }[]; from: string; to: string; revenue: StatementLine[]; expenses: StatementLine[]; totalRevenue: string; totalExpenses: string; netIncome: string };
export type BalanceSheet = {
  basis?: 'accrual' | 'cash'; timingDifference?: string; asOf: string; assets: StatementLine[]; liabilities: StatementLine[]; equity: StatementLine[]; unclosedEarnings: string;
  totalAssets: string; totalLiabilities: string; totalEquity: string; totalLiabilitiesAndEquity: string; balanced: boolean; difference: string;
};
export type LedgerAccount = {
  accountId: string; code: string; name: string; type: string; normalBalance: string; openingBalance: string; closingBalance: string; activity: string;
  totalDebit: string; totalCredit: string;
  lines: { date: string; entryNumber: number; entryId: string | null; memo: string; lineMemo: string; source: string; debit: string; credit: string; balance: string }[];
};
export type GeneralLedger = { basis?: 'accrual' | 'cash'; from: string; to: string; accounts: LedgerAccount[] };
export type YearClose = {
  startYear: number; label: string; start: string; end: string; closed: boolean; closedAt: string | null; closingEntryNumber: number | null;
  blockers: { code: string; message: string }[]; lines: { accountId: string; code: string; name: string; debit: string; credit: string }[];
  totalRevenue: string; totalExpenses: string; netIncome: string;
};
export type TrialBalance = {
  asOf: string | null; preClosing: boolean;
  accounts: { accountId: string; code: string; name: string; type: string; debit: string; credit: string; balance: string }[];
  totalDebit: string; totalCredit: string; balanced: boolean;
};
export type BookCheck = { ok: boolean; checks: { id: string; name: string; ok: boolean; detail: string }[] };
export type DevLog = { id: number; at: string; method: string; path: string; status: number; ms: number; request: unknown; response: unknown };
export type Period = {
  key: string; start: string; end: string; status: 'open' | 'closed'; closedAt: string | null; reopenedAt: string | null;
  reopenReason: string | null; posted: number; drafts: number; ended: boolean; inClosedYear: boolean;
};
export type PeriodsResult = { fiscalYearStart: number; startMonth: number; label: string; periods: Period[] };
export type AuditRow = { id: number; at: string; user: string; deviceId: string; table: string; recordId: string; action: string; detail: any };

export type ReversalCheck = { ok: true } | { ok: false; code: string; message: string };

// ---------------------------------------------------------------- sales
export type Customer = {
  /** The revision this record had when it was read; sent back with an edit so the engine can tell the screen is out of date (see Live.tsx). */
  rev?: number;
  id: string; name: string; email: string; phone: string; address: string; taxId: string; termsDays: number; notes: string; archived: boolean; createdAt: string;
  owes: string; creditMemoCredit: string; unappliedPayments: string; hasDocuments: boolean;
};
export type TaxRate = { id: string; name: string; ratePercent: string; accountId: string; accountCode: string; accountName: string; archived: boolean; used: boolean };
export type DocLine = {
  lineNo: number; description: string; quantity: string; unitPrice: string; revenueAccountId: string; accountCode: string; accountName: string;
  taxRateId: string | null; taxName: string | null; taxPercent: string | null; discountPercent: string; net: string; tax: string; amount: string;
};
export type Application = {
  id: string; kind: string; sourceId: string; amount: string; date: string; counted: boolean; status: string; sourceLabel: string;
  invoiceId: string | null; invoiceLabel: string | null; canUnapply: boolean;
};
export type WriteOff = { id: string; number: number; label: string; date: string; amount: string; reason: string; status: string };
export type RefundRow = { id: string; number: number; label: string; date: string; amount: string; method: string; reference: string; status: string };
export type Invoice = {
  /** The revision this record had when it was read; sent back with an edit so the engine can tell the screen is out of date (see Live.tsx). */
  rev?: number;
  id: string; kind: 'invoice'; number: number | null; label: string; customerId: string; customerName: string; date: string; issueDate: string; dueDate: string;
  reference: string; memo: string; /** each price holds its tax (the tax is carved out of it) */ pricesIncludeTax?: boolean; status: string; displayStatus: string; subtotal: string; taxTotal: string; total: string; applied: string; writtenOff: string;
  balance: string; daysOverdue: number; entryId: string | null; voidEntryId: string | null; voidReason: string | null;
  lines?: DocLine[]; applications?: Application[]; writeOffs?: WriteOff[];
};
export type CreditMemo = {
  /** The revision this record had when it was read; sent back with an edit so the engine can tell the screen is out of date (see Live.tsx). */
  rev?: number;
  id: string; kind: 'credit_memo'; number: number | null; label: string; customerId: string; customerName: string; date: string; reference: string; memo: string; pricesIncludeTax?: boolean;
  status: string; displayStatus: string; subtotal: string; taxTotal: string; total: string; applied: string; refunded: string; remainder: string;
  relatedInvoiceId: string | null; entryId: string | null; voidReason: string | null;
  lines?: DocLine[]; applications?: Application[]; refunds?: RefundRow[];
};
export type Payment = {
  id: string; number: number | null; label: string; customerId: string; customerName: string; date: string; method: string; reference: string; memo: string;
  accountId: string; accountName: string; amount: string; status: string; applied: string; refunded: string; remainder: string; voidReason: string | null;
  applications?: { id: string; kind: string; amount: string; date: string; invoiceId: string; invoiceLabel: string; counted: boolean; canUnapply: boolean }[]; refunds?: RefundRow[];
};
export type DocPreview = { valid: boolean; issues: Issue[]; lines: { net: string; tax: string; amount: string }[]; subtotal: string | null; taxTotal: string | null; total: string | null; dueDate: string | null };
export type PaymentPreview = { valid: boolean; issues: Issue[]; allocated: string | null; unapplied: string | null };
export type CheckResult = { ok: true } | { ok: false; code: string; message: string };
export type ApplyOptions = { remainder: string; invoices: { invoiceId: string; label: string; dueDate: string; balance: string; suggested: string }[] };
export type CustomerDetail = Customer & { openInvoices: Invoice[]; credits: { payments: { id: string; label: string; date: string; remainder: string }[]; creditMemos: { id: string; label: string; date: string; remainder: string }[] } };
export type Aging = {
  asOf: string;
  customers: { customerId: string; customerName: string; current: string; days1to30: string; days31to60: string; days61to90: string; over90: string; owed: string; creditMemoCredit: string; unappliedPayments: string }[];
  totals: { current: string; days1to30: string; days31to60: string; days61to90: string; over90: string; owed: string; creditMemoCredit: string; unappliedPayments: string };
  reconciliation: { invoicesTotal: string; creditMemoCredit: string; receivablesLedger: string; receivablesAgrees: boolean; unappliedPayments: string; depositsLedger: string; depositsAgree: boolean };
};

// KP-2: hand-posted receivable and payable balances moved onto customers or vendors (control clearings)
export type ClearingSide = 'receivable' | 'payable';
export type HandLine = { lineId: string; entryId: string; entryNumber: number | null; date: string; memo: string; otherAccounts: string; amount: string; clearedBy: string | null };
export type ClearingOptions = {
  side: ClearingSide; controlAccount: { id: string; code: string; name: string }; ledger: string; subledger: string; unassigned: string;
  handLines: HandLine[]; lastHandDate: string | null; clearingAccount: { code: string; name: string; exists: boolean; problem: string | null }; today: string;
};
export type ClearingProblem = { code: string; path: string; message: string };
export type ClearingProof = { rows: { key: string; label: string; before: string; after: string; same: boolean }[]; ties: boolean };
export type ClearingPreview = { valid: boolean; ties: boolean; amount: string | null; problems: ClearingProblem[]; proof: ClearingProof | null };
export type ClearingListItem = {
  id: string; number: number; label: string; side: ClearingSide; mode: 'lines' | 'residual'; date: string; amount: string; reason: string; status: 'posted' | 'voided';
  voidedAt: string | null; voidReason: string | null; documentCount: number;
};

/** Fetches a file the engine serves, with the sign-in token, as a blob the page can show. */
export async function fetchFile(path: string): Promise<Blob> {
  const token = getToken();
  const res = await fetch(path, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  if (!res.ok) { const d = await res.json().catch(() => null); throw new ApiFailure(d?.error?.code ?? 'failed', d?.error?.message ?? 'Could not open the file'); }
  return res.blob();
}

/** Like openFile, for a file asked for with a body (a document of another open company, which needs that company's sign-in in the body). */
export async function openFilePost(path: string, body: unknown) {
  const token = getToken();
  const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  if (!res.ok) { const d = await res.json().catch(() => null); throw new ApiFailure(d?.error?.code ?? 'failed', d?.error?.message ?? 'Could not open the file'); }
  const url = URL.createObjectURL(await res.blob());
  window.open(url, '_blank');
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Opens a file the engine serves (an invoice PDF) in a new tab. A plain link cannot carry the sign-in token. */
export async function openFile(path: string) {
  const token = getToken();
  const res = await fetch(path, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  if (!res.ok) { const d = await res.json().catch(() => null); throw new ApiFailure(d?.error?.code ?? 'failed', d?.error?.message ?? 'Could not open the file'); }
  const url = URL.createObjectURL(await res.blob());
  window.open(url, '_blank');
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// ---------------------------------------------------------------- purchases
export type Vendor = {
  /** The revision this record had when it was read; sent back with an edit so the engine can tell the screen is out of date (see Live.tsx). */
  rev?: number;
  id: string; name: string; email: string; phone: string; address: string; taxId: string; termsDays: number; notes: string; archived: boolean; createdAt: string;
  owed: string; vendorCreditCredit: string; prepayments: string; hasDocuments: boolean;
};
export type PurchaseLine = { lineNo: number; description: string; quantity: string; unitPrice: string; accountId: string; accountCode: string; accountName: string; net: string; amount: string };
export type PurchaseApplication = {
  id: string; kind: string; sourceId: string; amount: string; date: string; counted: boolean; status: string; sourceLabel: string; billId: string | null; billLabel: string | null; canUnapply: boolean;
};
export type VendorRefundRow = RefundRow;
export type Bill = {
  /** The revision this record had when it was read; sent back with an edit so the engine can tell the screen is out of date (see Live.tsx). */
  rev?: number;
  id: string; kind: 'bill'; number: number | null; label: string; vendorId: string; vendorName: string; date: string; billDate: string; dueDate: string; vendorRef: string; memo: string;
  status: string; displayStatus: string; total: string; applied: string; writtenOff?: string; balance: string; daysOverdue: number; amountDecimals: number; voidReason: string | null;
  lines?: PurchaseLine[]; applications?: PurchaseApplication[]; writeOffs?: WriteOff[];
};
export type VendorCredit = {
  /** The revision this record had when it was read; sent back with an edit so the engine can tell the screen is out of date (see Live.tsx). */
  rev?: number;
  id: string; kind: 'vendor_credit'; number: number | null; label: string; vendorId: string; vendorName: string; date: string; vendorRef: string; memo: string;
  status: string; displayStatus: string; total: string; applied: string; refunded: string; remainder: string; relatedBillId: string | null; amountDecimals: number; voidReason: string | null;
  lines?: PurchaseLine[]; applications?: PurchaseApplication[]; refunds?: VendorRefundRow[];
};
export type BillPayment = {
  id: string; number: number | null; label: string; vendorId: string; vendorName: string; date: string; method: string; reference: string; memo: string;
  accountId: string; accountName: string; amount: string; status: string; applied: string; refunded: string; remainder: string; voidReason: string | null;
  applications?: { id: string; kind: string; amount: string; date: string; billId: string; billLabel: string; counted: boolean; canUnapply: boolean }[]; refunds?: VendorRefundRow[];
};
/** What the Print check dialog shows (all from the engine). */
export type BillPaymentCheck = {
  paymentId: string; label: string; payee: string; date: string; amount: string; amountInWords: string | null; accountId: string; accountName: string;
  check: { number: number; status: 'issued' | 'voided'; issuedAt: string; timesPrinted: number } | null;
  nextNumber: number | null; canPrint: boolean; problem: string | null;
};
export type VendorDetail = Vendor & {
  openBills: Bill[]; credits: { prepayments: { id: string; label: string; date: string; remainder: string }[]; vendorCredits: { id: string; label: string; date: string; remainder: string }[] };
};
export type PurchasePreview = { valid: boolean; issues: Issue[]; lines: { net: string; amount: string }[]; subtotal: string | null; total: string | null; dueDate: string | null };
export type BillPaymentPreview = { valid: boolean; issues: Issue[]; allocated: string | null; unapplied: string | null };
export type PurchaseApplyOptions = { remainder: string; bills: { billId: string; label: string; dueDate: string; balance: string; suggested: string }[] };
export type ApAging = {
  asOf: string;
  vendors: { vendorId: string; vendorName: string; current: string; days1to30: string; days31to60: string; days61to90: string; over90: string; owed: string; vendorCreditCredit: string; prepayments: string }[];
  totals: { current: string; days1to30: string; days31to60: string; days61to90: string; over90: string; owed: string; vendorCreditCredit: string; prepayments: string };
  reconciliation: { billsTotal: string; vendorCreditCredit: string; payablesLedger: string; payablesAgrees: boolean; prepayments: string; prepaymentsLedger: string; prepaymentsAgree: boolean };
};

// ---------------------------------------------------------------- M6 reports
export type CashFlowLine = { accountId: string | null; code: string; name: string; amount: string; kind: 'net_income' | 'change' };
export type CashFlow = {
  from: string; to: string; operating: { lines: CashFlowLine[]; total: string }; investing: { lines: CashFlowLine[]; total: string }; financing: { lines: CashFlowLine[]; total: string };
  netChange: string; openingCash: string; closingCash: string; ledgerClosingCash: string; agrees: boolean; cashAccounts: { id: string; code: string; name: string }[];
};
export type EquityStatement = {
  basis?: 'accrual' | 'cash';
  from: string; to: string; openingEquity: string; unclosedOpening: string; netIncome: string; otherChanges: string; closingEquity: string; ledgerClosingEquity: string; agrees: boolean;
  accounts: { accountId: string; code: string; name: string; opening: string; increase: string; decrease: string; change: string }[];
};
export type SalesTaxSummary = {
  from: string; to: string; agrees: boolean;
  rates: { rateId: string; name: string; ratePercent: string; accountCode: string; accountName: string; taxableSales: string; taxCharged: string; creditNet: string; creditTax: string; netTaxable: string; netTax: string }[];
  notTaxed: { sales: string; creditNet: string; net: string };
  totals: { taxableSales: string; taxCharged: string; creditNet: string; creditTax: string; netTaxable: string; netTax: string };
  reconciliation: { accountId: string; code: string; name: string; reported: string; ledger: string; agrees: boolean; otherEntries: string }[];
};

// ---------------------------------------------------------------- M7
export type AttachmentInfo = { id: string; parentKind: string; parentId: string; filename: string; contentType: string; size: number; sha256: string; createdAt: string; createdBy: string; canDelete: boolean };
export type RecurringTemplate = {
  id: string; kind: 'journal_entry' | 'invoice' | 'bill'; name: string; frequency: 'weekly' | 'monthly' | 'quarterly' | 'yearly'; startDate: string; nextDate: string; endDate: string | null;
  mode: 'draft' | 'post'; active: boolean; status: 'active' | 'paused' | 'finished'; payload: Record<string, any>; occurrences: number; lastError: string | null; due: number; hasRuns: boolean;
};
export type RecurringRun = { id: string; date: string; docKind: string; docId: string; status: string; note: string; docExists: boolean };
export type RecurringTimerRun = { id: string; at: string; status: 'ok' | 'problems' | 'stopped'; created: number; posted: number; drafted: number; failed: number; message: string; items: RunResult['created']; errors: RunResult['errors']; more: number };
export type RecurringTimer = { enabled: boolean; enabledBy: { id: string; name: string } | null; enabledAt: string | null; lastCheckedAt: string | null; stopped: string | null; lastRun: RecurringTimerRun | null; recent: RecurringTimerRun[] };
export type RunResult = { created: { templateId: string; name: string; date: string; docKind: string; docId: string; status: string; note: string }[]; errors: { templateId: string; name: string; date: string; message: string }[] };
export type ImportInfo = Record<string, { columns: { name: string; required: boolean }[]; example: string; help: string }>;
export type ImportResult = { kind: string; rows: number; created: number; committed: boolean; errors: { row: number; message: string }[]; preview: string[] };

// ---- bank and card statements (M10a)
export type BankMappingInput = {
  skipRows: number; dateColumn: number; dateFormat: 'ymd' | 'dmy' | 'mdy'; descriptionColumns: number[];
  amount: { kind: 'signed'; column: number; positiveIs: 'in' | 'out' } | { kind: 'split'; outColumn: number; inColumn: number };
  balanceColumn: number | null; numberStyle: 'us' | 'eu' | 'plain';
};
export type BankStatementRequest = {
  accountId: string; filename: string; csv: string; mapping: BankMappingInput;
  openingBalance?: string | null; closingBalance?: string | null; skipDuplicates?: boolean; gapReason?: string | null;
};
export type BankPreview = {
  ok: boolean; issues: Issue[]; notes: string[]; account: { id: string; code: string; name: string; type: string }; delimiter: string;
  ignoredRows: number; lineCount: number; duplicateCount: number; opening: string | null; closing: string | null; periodFrom: string | null; periodTo: string | null;
  previousClosing: string | null; lines: { seq: number; date: string; description: string; amount: string; balance: string | null; duplicate: boolean; raw: string }[]; linesShown: number;
};
export type BankStatement = {
  id: string; accountId: string; account: string; accountType: string; source: string; filename: string; periodFrom: string; periodTo: string; opening: string; closing: string;
  lineCount: number; skippedCount: number; gapReason: string | null; importedAt: string; importedBy: string | null;
  counts: { new: number; matched: number; drafted: number; ignored: number; reversed: number }; removable: boolean;
};
export type BankLine = {
  id: string; statementId: string; statement: string; accountId: string; seq: number; date: string; description: string; amount: string; balance: string | null;
  state: 'new' | 'matched' | 'drafted' | 'ignored'; note: string | null; decidedAt: string | null; decidedBy: string | null;
  match: { kind: 'payment' | 'bill_payment'; id: string; number: number | null; party: string | null } | null;
  entry: { id: string; number: number | null; status: string; fromReceipt: boolean; reversed: boolean } | null;
  /** needs a person: the entry made from this line was posted and then reversed */
  attention: 'entry_reversed' | null;
};
export type BankRule = {
  id: string; position: number; name: string; matchKind: 'contains' | 'starts_with' | 'equals'; text: string; direction: 'any' | 'in' | 'out'; minAmount: string | null; maxAmount: string | null;
  bankAccountId: string | null; bankAccount: string | null; accountId: string; account: string; active: boolean; problem: string | null;
};
export type Reconciliation = {
  id: string; accountId: string; account: string; statementDate: string; status: 'in_progress' | 'finished' | 'undone'; openingBalance: string; endingBalance: string; statementId: string | null;
  clearedCount: number | null; cleared: string | null; difference: string | null; startedBy: string; startedAt: string; finishedBy: string | null; finishedAt: string | null;
  undoneBy: string | null; undoneAt: string | null; undoReason: string | null;
};
export type ReconciliationLine = {
  lineId: string; entryId: string; entryNumber: number; date: string; source: string; memo: string; amount: string; cleared: boolean; clearedLater: boolean;
  suggestion: { bankLineId: string; date: string; description: string; linked: boolean } | null;
};
export type ReconciliationDetail = Reconciliation & {
  openingEntered: boolean; canFinish: boolean; canUndo: boolean; undoProblem: string | null; lines: ReconciliationLine[];
  totals: { cleared: string | null; clearedCount: number | null; unclearedCount: number; uncleared: string; ledgerBalance: string | null; difference: string | null };
};
export type ReconciliationDefaults = {
  accountId: string; account: string; canReconcile: boolean; previous: { id: string; statementDate: string; endingBalance: string } | null; openingBalance: string | null; openingIsEntered: boolean;
  inProgressId: string | null; statements: { id: string; filename: string; periodFrom: string; periodTo: string; opening: string; closing: string }[];
  suggested: { statementId: string; statementDate: string; endingBalance: string } | null;
};
export type BankSuggestion = { kind: 'payment' | 'bill_payment' | 'receipt' | 'bill' | 'transfer'; id: string; number: number | null; date: string; party: string; reference: string; method: string; daysApart: number };

// ---------------------------------------------------------------- tax year (across the open companies)
export type TaxAccountLine = { accountId: string; code: string; name: string; amount: string };
export type TaxYearReport = {
  company: { name: string; currency: string }; year: number; from: string; to: string; label: string; fiscalYearStartMonth: number;
  groups: { group: string; label: string; total: string; categories: { key: string; label: string; total: string; accounts: TaxAccountLine[] }[] }[];
  uncategorised: { accountId: string; code: string; name: string; type: string; amount: string }[];
  totals: { businessIncome: string; cogs: string; businessExpenses: string; businessNet: string; personalIncome: string; personalDeductions: string };
  warnings: string[];
};
export type TaxCompany = { file: string; name: string; status: 'ok' | 'sign_in_needed' | 'not_allowed'; report?: TaxYearReport };
export type TaxDocument = { kind: 'attachment' | 'mail'; id: string; filename: string; contentType: string; size: number; from: string };
export type TaxEntries = { account: { id: string; code: string; name: string; type: string }; entries: { entryId: string; number: number; date: string; memo: string; source: string; amount: string; documents: TaxDocument[] }[] };
