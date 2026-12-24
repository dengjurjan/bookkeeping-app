// Validation rules shared by UI and engine. The UI uses them for friendly feedback;
// the engine ALWAYS runs them again on every request and never trusts the UI.
import { z } from 'zod';
import { MoneyError, decimalsUsed, parseAmount, parsePercentToPpm } from './money.ts';

/** Strip control characters and trim. HTML escaping is the job of whoever renders text. */
export function cleanText(s: string): string {
  return s.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();
}

const text = (max: number) =>
  z
    .string()
    .transform(cleanText)
    .pipe(z.string().max(max, `At most ${max} characters`));
const requiredText = (max: number) => text(max).pipe(z.string().min(1, 'Required'));

export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine((s) => {
    const d = new Date(s + 'T00:00:00Z');
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }, 'Not a real date');

export const companySettingsInput = z.object({
  name: requiredText(120),
  currency: z.string().regex(/^[A-Z]{3}$/, 'Three capital letters, e.g. USD'),
  fiscalYearStartMonth: z.number().int().min(1).max(12),
  amountDecimals: z.number().int().min(0).max(6),
  unitDecimals: z.number().int().min(0).max(6),
  taxRounding: z.enum(['line', 'document']),
  dateFormat: z.enum(['YYYY-MM-DD', 'MM/DD/YYYY', 'DD/MM/YYYY']),
  numberFormat: z.enum(['us', 'eu', 'plain']),
  productName: requiredText(60),
  accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Use a color like #2563eb'),
  appleIntelligence: z.boolean(),
  aiRemote: z.enum(['none', 'anthropic', 'openai']),
  aiMaxLines: z.number().int('Use a whole number').min(10, 'At least 10 lines').max(500, 'At most 500 lines'),
  aiModel: z.string().regex(/^[A-Za-z0-9._:-]{0,100}$/, 'Choose a model from the list'),
  retainedEarningsAccountId: z.string().min(1, 'Choose the retained earnings account').max(64),
  receivablesAccountId: z.string().min(1, 'Choose the accounts receivable account').max(64),
  depositsAccountId: z.string().min(1, 'Choose the customer deposits account').max(64),
  badDebtAccountId: z.string().min(1, 'Choose the bad debt expense account').max(64),
  invoicePrefix: z.string().regex(/^[A-Za-z0-9._-]{0,10}$/, 'Up to 10 letters, digits, dots or dashes'),
  paymentPrefix: z.string().regex(/^[A-Za-z0-9._-]{0,10}$/, 'Up to 10 letters, digits, dots or dashes'),
  creditMemoPrefix: z.string().regex(/^[A-Za-z0-9._-]{0,10}$/, 'Up to 10 letters, digits, dots or dashes'),
  refundPrefix: z.string().regex(/^[A-Za-z0-9._-]{0,10}$/, 'Up to 10 letters, digits, dots or dashes'),
  writeoffPrefix: z.string().regex(/^[A-Za-z0-9._-]{0,10}$/, 'Up to 10 letters, digits, dots or dashes'),
  defaultTermsDays: z.number().int().min(0).max(365),
  payablesAccountId: z.string().min(1, 'Choose the accounts payable account').max(64),
  prepaymentsAccountId: z.string().min(1, 'Choose the vendor prepayments account').max(64),
  billPrefix: z.string().regex(/^[A-Za-z0-9._-]{0,10}$/, 'Up to 10 letters, digits, dots or dashes'),
  billPaymentPrefix: z.string().regex(/^[A-Za-z0-9._-]{0,10}$/, 'Up to 10 letters, digits, dots or dashes'),
  vendorCreditPrefix: z.string().regex(/^[A-Za-z0-9._-]{0,10}$/, 'Up to 10 letters, digits, dots or dashes'),
  vendorRefundPrefix: z.string().regex(/^[A-Za-z0-9._-]{0,10}$/, 'Up to 10 letters, digits, dots or dashes'),
});
export type CompanySettingsInput = z.infer<typeof companySettingsInput>;

export const accountInput = z.object({
  code: z.string().regex(/^[0-9A-Za-z.-]{1,12}$/, 'Letters, digits, dot or dash (max 12)'),
  name: requiredText(120),
  type: z.enum(['asset', 'liability', 'equity', 'revenue', 'expense']),
  /** Where its movements appear on the cash flow statement. Left out, it is worked out from the type and name; 'cash' makes an asset a bank or cash account. */
  cashFlow: z.enum(['cash', 'operating', 'investing', 'financing']).optional(),
  /** Where it belongs on a tax return (see tax.ts). Left out, a plain name gets the usual one and anything else stays unset. */
  taxCategory: z.string().max(24).optional(),
});
export type AccountInput = z.infer<typeof accountInput>;

/** Editing an account: code and name only. The type is fixed once there is history. */
export const accountUpdateInput = accountInput.pick({ code: true, name: true });

export const reopenInput = z.object({ reason: requiredText(200).pipe(z.string().min(3, 'Give a short reason (at least 3 characters)')) });

export const periodKey = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM');

const amountString = z.string().default('0');

/** Entry schema depends on the company's decimal-places setting, so it is built per request. */
export function journalEntryInput(amountDecimals: number) {
  const line = z
    .object({
      accountId: z.string().min(1, 'Choose an account').max(64),
      debit: amountString,
      credit: amountString,
      memo: text(200).default(''),
    })
    .superRefine((l, ctx) => {
      let d = 0n;
      let c = 0n;
      let unparsable = false;
      for (const [key, val] of [['debit', l.debit], ['credit', l.credit]] as const) {
        try {
          const v = parseAmount(val);
          if (v < 0n) ctx.addIssue({ code: 'custom', path: [key], message: 'Cannot be negative' });
          if (decimalsUsed(val) > amountDecimals)
            ctx.addIssue({ code: 'custom', path: [key], message: `At most ${amountDecimals} decimal places (company setting)` });
          if (key === 'debit') d = v;
          else c = v;
        } catch (e) {
          unparsable = true;
          ctx.addIssue({ code: 'custom', path: [key], message: e instanceof MoneyError ? e.message : 'Invalid amount' });
        }
      }
      if (d > 0n && c > 0n) ctx.addIssue({ code: 'custom', path: ['debit'], message: 'A line is either a debit or a credit, not both' });
      if (d === 0n && c === 0n && !unparsable) ctx.addIssue({ code: 'custom', path: ['debit'], message: 'Enter a debit or a credit amount' });
    });
  return z.object({
    date: isoDate,
    memo: text(500).default(''),
    lines: z.array(line).min(2, 'At least two lines').max(200, 'At most 200 lines'),
  });
}
export type JournalEntryInput = z.infer<ReturnType<typeof journalEntryInput>>;

/** Query options for reports. Dates are optional and default in the engine. */
export const reportQuery = z.object({
  asOf: isoDate.optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  accountId: z.string().min(1).max(64).optional(),
  preClosing: z.boolean().optional(),
  basis: z.enum(['accrual', 'cash']).optional(),
});
export type ReportQuery = z.infer<typeof reportQuery>;

export const fiscalYearInput = z.number().int().min(1900).max(2200);

// ---- users and sign-in ----
export const roleEnum = z.enum(['owner', 'bookkeeper', 'viewer']);
export type Role = z.infer<typeof roleEnum>;

const usernameField = z
  .string()
  .transform((v) => v.trim().toLowerCase())
  .pipe(z.string().regex(/^[a-z0-9._-]{3,32}$/, '3 to 32 characters: letters, digits, dot, dash or underscore'));
// No control characters: a hidden NUL would silently cut a file password short when it is handed to the encryption library.
const COMMON_PASSWORDS = ['password', 'passw0rd', 'letmein', 'welcome', 'qwerty', 'qwertyuiop', 'admin', 'administrator', 'iloveyou', 'monkey', 'dragon', 'football', 'baseball', 'master',
  'login', 'princess', 'trustno', 'sunshine', 'shadow', 'changeme', 'secret', 'whatever', 'bookkeeping', 'accounting', 'company', 'owner', 'testing', 'default', 'abcdefgh', 'zaq', 'qazwsx'];
/** Why a password is too easy to guess, or null. Length is checked separately; this catches long but trivial ones (aaaaaaaaaaaa, 123456789012, password2026). */
export function passwordProblem(pw: string): string | null {
  const lower = pw.toLowerCase();
  if (new Set(lower).size < 5) return 'Too repetitive. Use a phrase of several unrelated words.';
  if (/^(.{1,8})\1+$/.test(lower.replace(/[^a-z0-9]/g, ''))) return 'Too repetitive. Use a phrase of several unrelated words.';
  if (/^\d+$/.test(lower)) return 'Digits alone are too easy to guess. Use a phrase of several unrelated words.';
  const steps = [...lower].every((c, i) => i === 0 || Math.abs(c.charCodeAt(0) - lower.charCodeAt(i - 1)) === 1) && [...lower].every((c, i) => i < 2 || c.charCodeAt(0) - lower.charCodeAt(i - 1) === lower.charCodeAt(1) - lower.charCodeAt(0));
  if (steps) return 'A run of neighbouring letters or digits is too easy to guess.';
  const letters = lower.replace(/[^a-z]/g, '');
  if (COMMON_PASSWORDS.some((w) => letters === w || (letters.startsWith(w) && letters.length - w.length <= 2 && letters.length === lower.replace(/[^a-z0-9]/g, '').replace(/\d/g, '').length))) return 'That is one of the most common passwords. Use a phrase of several unrelated words.';
  return null;
}
export const passwordField = z.string().min(12, 'At least 12 characters. A phrase of several unrelated words is easiest to remember and hardest to guess').max(200, 'At most 200 characters').regex(/^[^\u0000-\u001F\u007F]*$/, 'Passwords cannot contain control characters')
  .superRefine((v, ctx) => { const p = passwordProblem(v); if (p) ctx.addIssue({ code: 'custom', message: p }); });

/** The first thing wrong with a new password, or null when it is acceptable. Screens use it to keep their button off until the engine would accept the password. */
export function passwordIssue(pw: string): string | null {
  const r = passwordField.safeParse(pw);
  return r.success ? null : r.error.issues[0]!.message;
}

// A person's name is two parts, shown as "First Last" when both are filled in and by username otherwise (migration 11).
const namePart = z
  .union([z.string(), z.null()])
  .transform((v) => (v === null ? null : cleanText(v) || null))
  .pipe(z.string().max(39, 'At most 39 characters').nullable());
const bothNames = (v: { firstName: string | null; lastName: string | null }, ctx: z.RefinementCtx) => {
  if ((v.firstName === null) !== (v.lastName === null))
    ctx.addIssue({ code: 'custom', path: [v.firstName === null ? 'firstName' : 'lastName'], message: 'Fill in both the first and the last name, or leave both empty' });
};
export const profileInput = z.object({ firstName: namePart, lastName: namePart }).superRefine(bothNames);
export const avatarInput = z.object({
  contentType: z.enum(['image/png', 'image/jpeg', 'image/webp'], { message: 'Use a PNG, JPEG or WebP picture' }),
  contentBase64: z.string().min(1, 'Choose a picture').max(200_000, 'The picture is too large'),
});

/** Launch at login (MI-109): a plain yes or no, nothing else. */
export const launchAtLoginInput = z.object({ enabled: z.boolean() }).strict();

export const logoInput = z.object({
  contentType: z.enum(['image/png', 'image/jpeg'], { message: 'Use a PNG or JPEG picture' }),
  contentBase64: z.string().min(1, 'Choose a picture').max(1_450_000, 'The picture is too large'),
});

export const createUserInput = z.object({
  username: usernameField,
  firstName: namePart.optional().transform((v) => v ?? null),
  lastName: namePart.optional().transform((v) => v ?? null),
  role: roleEnum,
  password: passwordField.optional(),
  /** The connector right: may connect a mailbox (an owner always may, with or without it). */
  connector: z.boolean().optional().transform((v) => v ?? false),
}).superRefine(bothNames);
export const updateUserInput = z.object({
  role: roleEnum.optional(),
  active: z.boolean().optional(),
  connector: z.boolean().optional(),
});
export const loginInput = z.object({ username: usernameField, password: z.string().min(1, 'Enter your password').max(200) });
export const setPasswordInput = z.object({ newPassword: passwordField, currentPassword: z.string().max(200).optional() });

// ---- company files ----
export const companyFileName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.books$/, 'Not a valid company file name');
/** Forgot-password recovery: the seed the Administrator saved, and the new password. */
export const recoverInput = z.object({ seed: z.string().min(1).max(100), newPassword: passwordField });
/** A new recovery seed for an Administrator who already exists (LP-3): the old seed if the person still has it, and a dry run that only reports what would not be covered. */
export const newSeedInput = z.object({ oldSeed: z.string().max(100).optional(), dryRun: z.boolean().optional() });
/** The seed is only made real once two of its groups are typed back from the copy the person kept. */
export const confirmSeedInput = z.object({ group3: z.string().max(10), group6: z.string().max(10) });
/** The Administrator (owner) a new company file starts with: set when the file is made, so the file never exists with an owner who has no password. */
export const newOwnerInput = z.object({
  username: usernameField,
  firstName: namePart.optional().transform((v) => v ?? null),
  lastName: namePart.optional().transform((v) => v ?? null),
  password: passwordField,
}).superRefine(bothNames).superRefine((o, ctx) => {
  if (o.username.length >= 3 && o.password.toLowerCase().includes(o.username.toLowerCase())) ctx.addIssue({ code: 'custom', path: ['password'], message: 'The password must not contain the username.' });
});
export const newCompanyInput = z.object({
  name: requiredText(120),
  currency: z.string().regex(/^[A-Z]{3}$/, 'Three capital letters, e.g. USD').default('USD'),
  fiscalYearStartMonth: z.number().int().min(1).max(12).default(1),
  template: z.enum(['standard', 'personal', 'empty']).default('standard'),
  password: passwordField.optional(),
  /** The file's Administrator, with their own password. */
  owner: newOwnerInput.optional(),
  /** Where to save the new company file; left out means the program's main folder. */
  folder: z.string().max(1000).optional(),
  /** 'return' makes a tax return file (one return for one tax year) instead of books. */
  kind: z.enum(['books', 'return']).default('books'),
  taxYear: z.number().int().min(1990).max(2200).optional(),
  /** The taxpayer named on a new return. */
  filerName: text(120).optional(),
}).superRefine((c, ctx) => {
  if (c.kind === 'return') {
    if (c.taxYear === undefined) ctx.addIssue({ code: 'custom', path: ['taxYear'], message: 'Give the tax year, for example 2025' });
    if (!c.filerName) ctx.addIssue({ code: 'custom', path: ['filerName'], message: 'Name the taxpayer' });
  }
});
export const openCompanyInput = z.object({ file: companyFileName, password: z.string().max(200).optional(), /** The Administrator password from the start-up login: tried quietly on an encrypted file (a miss asks for the file's own password and is not counted against it). */ adminPassword: z.string().max(200).optional() });
/** The start-up login: the application's Administrator, checked before any company file is open. */
export const appLoginInput = z.object({ username: z.string().min(1).max(100), password: z.string().min(1).max(200) });
export const restoreInput = z.object({ backup: companyFileName, name: requiredText(120), password: z.string().max(200).optional() });
/** `confirm` is the company's name as typed by the person (its file name when the name cannot be read because the file is encrypted). */
export const deleteCompanyInput = z.object({ file: companyFileName, confirm: z.string().max(200), keepBackup: z.boolean().default(true) });
/** Keep the open company's password in the operating system's keychain so the file opens by itself when the app starts (the Administrator's opt-in). Turning it on proves the password; turning it off needs nothing. */
export const autoUnlockInput = z.object({ enabled: z.boolean(), password: z.string().max(200).optional() });
export const filePasswordInput = z.object({ currentPassword: z.string().max(200).optional(), newPassword: passwordField.optional() });

// ---------------------------------------------------------------- sales: customers, tax, documents

/** Like cleanText but keeps line breaks (addresses, notes). */
export function cleanMultiline(s: string): string {
  return s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, ' ').split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).join('\n').trim();
}
const multiline = (max: number) => z.string().transform(cleanMultiline).pipe(z.string().max(max, `At most ${max} characters`));

export const customerInput = z.object({
  name: requiredText(120),
  email: text(200).default(''),
  phone: text(40).default(''),
  address: multiline(400).default(''),
  taxId: text(40).default(''),
  termsDays: z.number().int().min(0, 'Between 0 and 365 days').max(365, 'Between 0 and 365 days').default(30),
  notes: multiline(2000).default(''),
});
export type CustomerInput = z.infer<typeof customerInput>;

export const taxRateInput = z.object({
  name: requiredText(60),
  ratePercent: z.string().refine((v) => { try { parsePercent(v); return true; } catch { return false; } }, 'A percentage from 0 to 100 with up to 4 decimals, like 8.25'),
  accountId: z.string().min(1, 'Choose the account that holds the tax you owe').max(64),
});
export type TaxRateInput = z.infer<typeof taxRateInput>;
function parsePercent(v: string) { return parsePercentToPpm(v); }

/** A money amount that must be above zero and respect the company's decimal places. */
function positiveAmount(places: number, label = 'Amount') {
  return z.string().superRefine((v, ctx) => {
    try {
      const n = parseAmount(v);
      if (n <= 0n) ctx.addIssue({ code: 'custom', message: `${label} must be more than zero` });
      else if (decimalsUsed(v) > places) ctx.addIssue({ code: 'custom', message: `At most ${places} decimal places (company setting)` });
    } catch (e) { ctx.addIssue({ code: 'custom', message: e instanceof MoneyError ? e.message : 'Invalid amount' }); }
  });
}

/** Quantity and unit price follow the unit-price decimal places, which may be longer than the amount decimals. */
function unitField(places: number, opts: { allowZero: boolean; label: string }) {
  return z.string().superRefine((v, ctx) => {
    try {
      const n = parseAmount(v);
      if (n < 0n || (n === 0n && !opts.allowZero)) ctx.addIssue({ code: 'custom', message: `${opts.label} must be ${opts.allowZero ? 'zero or more' : 'more than zero'}` });
      else if (decimalsUsed(v) > places) ctx.addIssue({ code: 'custom', message: `At most ${places} decimal places (company setting)` });
    } catch (e) { ctx.addIssue({ code: 'custom', message: e instanceof MoneyError ? e.message : 'Invalid number' }); }
  });
}

export function docLineInput(unitDecimals: number) {
  return z.object({
    description: requiredText(200),
    quantity: unitField(unitDecimals, { allowZero: false, label: 'Quantity' }),
    unitPrice: unitField(unitDecimals, { allowZero: true, label: 'Unit price' }),
    revenueAccountId: z.string().min(1, 'Choose a revenue account').max(64),
    taxRateId: z.string().min(1).max(64).nullable().optional(),
    /** a percentage taken off the line, 0 to 100 with up to 4 decimals; none means no discount */
    discountPercent: z.string().trim().regex(/^\d{1,3}(\.\d{1,4})?$/, 'A percentage from 0 to 100, up to 4 decimals').refine((v) => Number(v) <= 100, 'A percentage from 0 to 100').optional(),
  });
}

export function invoiceInput(unitDecimals: number) {
  return z.object({
    customerId: z.string().min(1, 'Choose a customer').max(64),
    issueDate: isoDate,
    dueDate: isoDate.optional(),
    reference: text(60).default(''),
    memo: multiline(500).default(''),
    /** true: each price already holds its tax, and the tax is carved out of it; false (the usual): tax is added on top */
    pricesIncludeTax: z.boolean().default(false),
    lines: z.array(docLineInput(unitDecimals)).min(1, 'Add at least one line').max(200, 'At most 200 lines'),
  });
}
export type InvoiceInput = z.infer<ReturnType<typeof invoiceInput>>;

export function creditMemoInput(unitDecimals: number) {
  return z.object({
    customerId: z.string().min(1, 'Choose a customer').max(64),
    date: isoDate,
    relatedInvoiceId: z.string().min(1).max(64).nullable().optional(),
    memo: multiline(500).default(''),
    pricesIncludeTax: z.boolean().default(false),
    lines: z.array(docLineInput(unitDecimals)).min(1, 'Add at least one line').max(200, 'At most 200 lines'),
  });
}
export type CreditMemoInput = z.infer<ReturnType<typeof creditMemoInput>>;

export const paymentMethod = z.enum(['cash', 'check', 'card', 'transfer', 'other']);
export function paymentInput(places: number) {
  return z.object({
    customerId: z.string().min(1, 'Choose a customer').max(64),
    date: isoDate,
    method: paymentMethod,
    reference: text(60).default(''),
    memo: multiline(500).default(''),
    accountId: z.string().min(1, 'Choose the account the money went into').max(64),
    amount: positiveAmount(places, 'The payment'),
    allocations: z.array(z.object({ invoiceId: z.string().min(1).max(64), amount: positiveAmount(places) })).max(200).default([]),
  });
}
export type PaymentInput = z.infer<ReturnType<typeof paymentInput>>;

export function applyInput(places: number) {
  return z.object({ invoiceId: z.string().min(1, 'Choose an invoice').max(64), amount: positiveAmount(places), date: isoDate });
}
export function refundInput(places: number) {
  return z.object({
    customerId: z.string().min(1).max(64),
    date: isoDate,
    sourceKind: z.enum(['payment', 'credit_memo']),
    sourceId: z.string().min(1).max(64),
    amount: positiveAmount(places, 'The refund'),
    accountId: z.string().min(1, 'Choose the account the money is paid from').max(64),
    method: paymentMethod,
    reference: text(60).default(''),
    memo: multiline(500).default(''),
  });
}
export function writeOffInput(places: number) {
  return z.object({ amount: positiveAmount(places, 'The write-off'), date: isoDate, reason: requiredText(200) });
}
export const voidDocInput = z.object({
  date: isoDate.optional(),
  reason: requiredText(200).pipe(z.string().min(3, 'Give a short reason (at least 3 characters)')),
});

/** KP-2: clearing a hand-posted receivable or payable balance onto customers or vendors. One action; the engine works out the amount and proves it ties. */
export function controlClearingInput(places: number) {
  return z.object({
    side: z.enum(['receivable', 'payable']),
    date: isoDate,
    mode: z.enum(['lines', 'residual']),
    /** mode "lines": the hand-posted lines of the control account to clear (each at most once) */
    lineIds: z.array(z.string().min(1).max(64)).max(500).refine((a) => new Set(a).size === a.length, 'A line is listed twice').optional(),
    /** mode "residual": the unowned balance the person saw; refused if it is not the figure the books hold now */
    expectedAmount: z.string().max(40).optional(),
    reason: requiredText(200),
    documents: z.array(z.object({
      partyId: z.string().min(1, 'Choose a customer or vendor').max(64),
      reference: text(60).default(''),
      description: text(200).default(''),
      dueDate: isoDate.optional(),
      amount: positiveAmount(places, 'The amount'),
    })).min(1, 'Add at least one customer or vendor').max(200, 'At most 200 documents'),
  }).superRefine((v, ctx) => {
    if (v.mode === 'lines' && (!v.lineIds || v.lineIds.length === 0)) ctx.addIssue({ code: 'custom', path: ['lineIds'], message: 'Choose at least one line to clear' });
    if (v.mode === 'residual' && v.lineIds && v.lineIds.length > 0) ctx.addIssue({ code: 'custom', path: ['lineIds'], message: 'Clearing the whole unowned balance takes no chosen lines' });
  });
}
export type ControlClearingInput = z.infer<ReturnType<typeof controlClearingInput>>;

// ---------------------------------------------------------------- purchases: vendors, bills, vendor credits, bill payments
/** A vendor has the same details as a customer. */
export const vendorInput = customerInput;

export function purchaseLineInput(unitDecimals: number) {
  return z.object({
    description: requiredText(200),
    quantity: unitField(unitDecimals, { allowZero: false, label: 'Quantity' }),
    unitPrice: unitField(unitDecimals, { allowZero: true, label: 'Unit price' }),
    accountId: z.string().min(1, 'Choose an expense or asset account').max(64),
  });
}
export function billInput(unitDecimals: number) {
  return z.object({
    vendorId: z.string().min(1, 'Choose a vendor').max(64),
    billDate: isoDate,
    dueDate: isoDate.optional(),
    vendorRef: text(60).default(''),
    memo: multiline(500).default(''),
    lines: z.array(purchaseLineInput(unitDecimals)).min(1, 'Add at least one line').max(200, 'At most 200 lines'),
  });
}
export function vendorCreditInput(unitDecimals: number) {
  return z.object({
    vendorId: z.string().min(1, 'Choose a vendor').max(64),
    date: isoDate,
    vendorRef: text(60).default(''),
    relatedBillId: z.string().min(1).max(64).nullable().optional(),
    memo: multiline(500).default(''),
    lines: z.array(purchaseLineInput(unitDecimals)).min(1, 'Add at least one line').max(200, 'At most 200 lines'),
  });
}
export function billPaymentInput(places: number) {
  return z.object({
    vendorId: z.string().min(1, 'Choose a vendor').max(64),
    date: isoDate,
    method: paymentMethod,
    reference: text(60).default(''),
    memo: multiline(500).default(''),
    accountId: z.string().min(1, 'Choose the account the money was paid from').max(64),
    amount: positiveAmount(places, 'The payment'),
    allocations: z.array(z.object({ billId: z.string().min(1).max(64), amount: positiveAmount(places) })).max(200).default([]),
  });
}
export function applyBillInput(places: number) {
  return z.object({ billId: z.string().min(1, 'Choose a bill').max(64), amount: positiveAmount(places), date: isoDate });
}
export function vendorRefundInput(places: number) {
  return z.object({
    vendorId: z.string().min(1).max(64),
    date: isoDate,
    sourceKind: z.enum(['prepayment', 'vendor_credit']),
    sourceId: z.string().min(1).max(64),
    amount: positiveAmount(places, 'The refund'),
    accountId: z.string().min(1, 'Choose the account the money went into').max(64),
    method: paymentMethod,
    reference: text(60).default(''),
    memo: multiline(500).default(''),
  });
}

// ---- M7: attachments and recurring templates ----
export const attachmentParentKind = z.enum(['journal_entry', 'invoice', 'credit_memo', 'payment', 'bill', 'vendor_credit', 'bill_payment', 'customer', 'vendor']);
export const attachmentInput = z.object({
  parentKind: attachmentParentKind,
  parentId: z.string().min(1).max(64),
  filename: z.string().min(1, 'Choose a file').max(400),
  contentBase64: z.string().min(1, 'The file is empty').max(14_500_000, 'The file is larger than 10 MB'),
});
export const recurringInput = z.object({
  kind: z.enum(['journal_entry', 'invoice', 'bill']),
  name: requiredText(80),
  frequency: z.enum(['weekly', 'monthly', 'quarterly', 'yearly']),
  startDate: isoDate,
  endDate: isoDate.nullable().optional(),
  mode: z.enum(['draft', 'post']),
  payload: z.record(z.string(), z.unknown()),
});
export type RecurringInput = z.infer<typeof recurringInput>;
/** Switching the recurring timer of a company file on or off (KP-9). It is off until an owner switches it on. */
export const recurringTimerInput = z.object({ enabled: z.boolean() }).strict();

// ---- M10a: bank and card statements ----
const column = z.number().int().min(0).max(60);
/** Which column of the file holds what. Counting starts at 0. A person confirms this on screen; the statement's totals then prove it. */
export const bankMapping = z.object({
  /** How many rows to skip before the first transaction row (title lines and the header). */
  skipRows: z.number().int().min(0).max(200),
  dateColumn: column,
  dateFormat: z.enum(['ymd', 'dmy', 'mdy']),
  descriptionColumns: z.array(column).min(1, 'Choose at least one description column').max(6),
  amount: z.discriminatedUnion('kind', [
    /** One column with a sign. positiveIs says what a plus means in this file (card files often show charges as plus). */
    z.object({ kind: z.literal('signed'), column, positiveIs: z.enum(['in', 'out']) }),
    /** Two columns: money out and money in, both written as positive numbers. */
    z.object({ kind: z.literal('split'), outColumn: column, inColumn: column }),
  ]),
  balanceColumn: column.nullable().optional(),
  numberStyle: z.enum(['us', 'eu', 'plain']),
});
export type BankMapping = z.infer<typeof bankMapping>;

const looseAmount = z.string().trim().max(40);
export const bankStatementInput = z.object({
  accountId: z.string().min(1, 'Choose the account').max(64),
  filename: z.string().trim().min(1, 'Choose a file').max(400),
  csv: z.string().min(1, 'The file is empty').max(5_000_000, 'The file is larger than 5 MB').optional(),
  /** A PDF statement instead of a CSV: the file as base64. The engine reads its text itself; nothing the browser extracted is trusted. */
  pdfBase64: z.string().min(1).max(14_000_000, 'The file is larger than 10 MB').optional(),
  /** An OFX or QFX bank file as text. Nothing to map: the file says what each part is. */
  ofx: z.string().min(1, 'The file is empty').max(5_000_000, 'The file is larger than 5 MB').optional(),
  mapping: bankMapping.optional(),
  /** Left out, it is worked out from the file (comma, semicolon or tab). */
  delimiter: z.enum([',', ';', '\t']).nullable().optional(),
  /** The balances as printed on the statement (what you hold, or for a card what you owe). Optional when the file has a running balance. */
  openingBalance: looseAmount.nullable().optional(),
  closingBalance: looseAmount.nullable().optional(),
  periodFrom: isoDate.nullable().optional(),
  periodTo: isoDate.nullable().optional(),
  /** Lines the books already have from an earlier, overlapping statement are skipped only when this is set. */
  skipDuplicates: z.boolean().optional(),
  /** Needed when the opening balance is not the previous statement's closing balance. */
  gapReason: z.string().trim().max(300).nullable().optional(),
}).refine((v) => (v.csv !== undefined ? 1 : 0) + (v.pdfBase64 !== undefined ? 1 : 0) + (v.ofx !== undefined ? 1 : 0) === 1, { message: 'Send one file: CSV, PDF or OFX', path: ['csv'] })
  .refine((v) => v.ofx !== undefined || v.mapping !== undefined, { message: 'Say which column holds what', path: ['mapping'] });
export type BankStatementInput = z.infer<typeof bankStatementInput>;

export const bankPdfInput = z.object({ pdfBase64: z.string().min(1, 'The file is empty').max(14_000_000, 'The file is larger than 10 MB') });

export const bankMatchInput = z.object({
  paymentId: z.string().min(1).max(64).optional(),
  billPaymentId: z.string().min(1).max(64).optional(),
  entryId: z.string().min(1).max(64).optional(), // an entry already made for this money: a receipt's, or a transfer seen on the other account's statement
}).refine((v) => (v.paymentId ? 1 : 0) + (v.billPaymentId ? 1 : 0) + (v.entryId ? 1 : 0) === 1, 'Choose one payment or receipt');
export const bankCodeInput = z.object({
  accountId: z.string().min(1, 'Choose the account').max(64),
  memo: z.string().trim().max(200).optional(),
});
export const bankProposeInput = z.object({ statementId: z.string().min(1).max(64).optional() });
export const bankTwiceFixInput = z.object({ pairs: z.array(z.object({ keepEntryId: z.string().min(1).max(64), dropEntryId: z.string().min(1).max(64) })).min(1).max(1000) });
export const bankApplyInput = z.object({
  newAccounts: z.array(z.object({
    key: z.string().min(1).max(120),
    code: z.string().trim().min(1, 'Give the new account a code').max(20),
    name: z.string().trim().min(1, 'Give the new account a name').max(120),
    type: z.enum(['asset', 'liability', 'revenue', 'expense']),
  })).max(200).default([]),
  items: z.array(z.object({
    lineId: z.string().min(1).max(64),
    paymentId: z.string().min(1).max(64).optional(),
    billPaymentId: z.string().min(1).max(64).optional(),
    accountId: z.string().min(1).max(64).optional(),
    newAccountKey: z.string().min(1).max(120).optional(),
    entryId: z.string().min(1).max(64).optional(), // link to the entry already in the books
    linkLineId: z.string().min(1).max(64).optional(), // link to the entry being made, in this same request, from that line
  })).min(1, 'Choose at least one line').max(5000),
});
// ---- matching rules for bank lines (KP-12): plain text comparisons that only suggest an account; there is no pattern kind on purpose
export const bankRuleInput = z.object({
  name: z.string().trim().min(1, 'Give the rule a name').max(80),
  matchKind: z.enum(['contains', 'starts_with', 'equals']),
  text: z.string().trim().min(2, 'Type at least two characters to look for').max(100, 'Use at most 100 characters'),
  direction: z.enum(['any', 'in', 'out']).default('any'),
  /** The size of the line (never negative; the direction says in or out). Left empty for no limit. */
  minAmount: looseAmount.nullable().optional(),
  maxAmount: looseAmount.nullable().optional(),
  bankAccountId: z.string().min(1).max(64).nullable().optional(),
  accountId: z.string().min(1, 'Choose the account to suggest').max(64),
  active: z.boolean().default(true),
});
export type BankRuleInput = z.input<typeof bankRuleInput>;
export const bankRuleOrderInput = z.object({ ids: z.array(z.string().min(1).max(64)).max(200) });
export const bankIgnoreInput = z.object({ reason: z.string().trim().min(1, 'Say why this line is being ignored').max(200) });

// ---- mail intake (PLAN.md section 15) ----
export const mailAccess = z.enum(['read_only', 'full']);
export type MailAccess = z.infer<typeof mailAccess>;
const recordId = z.string().regex(/^[\w-]{1,64}$/, 'Not a valid id');
/** An email address as it is stored: lower case, one @, only the characters real addresses use. */
export const mailAddress = z.string().transform((v) => v.trim().toLowerCase())
  .pipe(z.string().min(3).max(254).regex(/^[a-z0-9._+-]+@[a-z0-9.-]+$/, 'Not an email address'));
export const requestMailboxInput = z.object({
  address: mailAddress,
  displayName: text(120).optional().transform((v) => v ?? ''),
  access: mailAccess,
});
/** Starts a Microsoft sign-in: a new mailbox at the level of access asked for, or signing in again to one that exists (which keeps its level). */
export const startSignInInput = z.object({ access: mailAccess, mailboxId: recordId.optional() });
export const changeMailAccessInput = z.object({ access: mailAccess });
/** Items acted on by id: only the ones named, never "everything from this sender from now on" (MI-36). */
export const mailCaptureIdsInput = z.object({ ids: z.array(recordId).min(1, 'Choose at least one').max(500, 'At most 500 at a time') });
/** The type a person gives what they confirm (decided 2026-12-13: always pick a type). Books never guesses one. */
export const mailKind = z.enum(['invoice', 'receipt', 'statement']);
export const mailConfirmInput = z.object({ ids: z.array(recordId).min(1, 'Choose at least one').max(500, 'At most 500 at a time'), kind: mailKind });
export const mailSetTypeInput = z.object({ kind: mailKind });
export const mailLinkInvoiceInput = z.object({ invoiceId: recordId });
export const mailResolveInput = z.object({ kind: mailKind.optional() });
export const rejectCapturesInput = z.object({
  ids: z.array(recordId).min(1, 'Choose at least one').max(500, 'At most 500 at a time'),
  /** Also stop capturing this sender (the "never capture" decision, in one action). */
  neverSender: mailAddress.optional(),
});
export const mailSenderRuleInput = z.object({ address: mailAddress, rule: z.enum(['trusted', 'never']).nullable() });
export const mailHeldQuery = z.object({ mailboxId: recordId });

/** Printing the check of a bill payment: the number the account's next check should have (first use, or a new box of checks that starts higher), and a confirmed second print of a check already printed. */
export const printCheckInput = z.object({
  nextNumber: z.number().int('A check number is a whole number').min(1, 'A check number starts at 1').max(99_999_999, 'A check number has at most 8 digits').optional(),
  reprint: z.boolean().optional(),
});

/** Bank reconciliation (KP-12 part B). Amounts are plain text read by the engine; the date is the statement's ending date. */
export const reconcileStartInput = z.object({
  accountId: z.string().min(1, 'Choose the bank or cash account').max(64),
  /** Left out when a statement is named: its last date. */
  statementDate: isoDate.optional(),
  /** What the statement says the balance was on that date. Left out when a statement is named: its closing balance. */
  endingBalance: looseAmount.optional(),
  /** Only for the first reconciliation of an account: the balance already agreed with the bank before this one (zero when left out). Later ones start from the last. */
  openingBalance: looseAmount.optional(),
  statementId: z.string().min(1).max(64).optional(),
});
export const reconcileUpdateInput = z.object({ statementDate: isoDate.optional(), endingBalance: looseAmount.optional() });
export const reconcileClearInput = z.object({
  lineIds: z.array(z.string().min(1).max(64)).min(1, 'Choose at least one line').max(5000, 'At most 5000 lines at a time'),
  cleared: z.boolean(),
});
export const reconcileUndoInput = z.object({ reason: z.string().trim().min(1, 'Say why this reconciliation is being undone').max(300, 'Use at most 300 characters') });

/** The allowance for doubtful accounts: which account holds it (or none) and a percentage for each aging bucket. */
export const billWriteOffSettingsInput = z.object({
  accountId: z.string().max(64).nullable(),
  /** Make the account (Debt Forgiveness Income, a revenue account) and use it; accountId must then be empty. */
  createAccount: z.boolean().optional(),
  prefix: z.string().regex(/^[A-Za-z0-9._-]{0,10}$/, 'Up to 10 letters, digits, dots or dashes'),
});
export const allowanceSettingsInput = z.object({
  accountId: z.string().max(64).nullable(),
  /** Make the account (Allowance for Doubtful Accounts, an asset account) and use it; accountId must then be empty. */
  createAccount: z.boolean().optional(),
  ratesPercent: z.object({
    current: z.string().trim().regex(/^\d{1,3}(\.\d{1,4})?$/, 'A percentage from 0 to 100, up to 4 decimals'),
    days1to30: z.string().trim().regex(/^\d{1,3}(\.\d{1,4})?$/, 'A percentage from 0 to 100, up to 4 decimals'),
    days31to60: z.string().trim().regex(/^\d{1,3}(\.\d{1,4})?$/, 'A percentage from 0 to 100, up to 4 decimals'),
    days61to90: z.string().trim().regex(/^\d{1,3}(\.\d{1,4})?$/, 'A percentage from 0 to 100, up to 4 decimals'),
    over90: z.string().trim().regex(/^\d{1,3}(\.\d{1,4})?$/, 'A percentage from 0 to 100, up to 4 decimals'),
  }),
});

/** Posting the period-end adjustment: the figures the person saw, so a changed ledger is never posted unseen. */
export const allowanceAdjustInput = z.object({
  asOf: isoDate,
  expectedAmount: z.string().trim().min(1).max(40),
});
