// Sales: customers, tax rates, invoices, credit memos, payments, applications, refunds and write-offs.
//
// Principles (see PLAN.md section 12):
//  - The engine computes every amount. The screen only shows what is returned here.
//  - Every action pre-checks, in plain language, what the database would otherwise refuse. The database enforces the same rules.
//  - A posted document never changes. It can only be voided, and a void is a mirror journal entry.
import { accrualOnly } from './basis.ts';
import { randomUUID } from 'node:crypto';
import type { ZodType } from 'zod';
import type { Db } from './db.ts';
import { ApiError } from './errors.ts';
import {
  addDays, applyInput, computeDocument, creditMemoInput, customerInput, daysBetween, formatDocNumber, formatPpmAsPercent, invoiceInput,
  isoDate, parseAmount, parsePercentToPpm, paymentInput, refundInput, taxRateInput, toCanonical, voidDocInput, writeOffInput,
} from '../../shared/src/index.ts';

type Row = Record<string, any>;
type Issue = { path: string; message: string };
type SysLine = { accountId: string; debit: bigint; credit: bigint; memo?: string };

export type SalesSettings = {
  amountDecimals: number; unitDecimals: number; taxRounding: 'line' | 'document';
  receivablesAccountId: string; depositsAccountId: string; badDebtAccountId: string; allowanceAccountId: string;
  invoicePrefix: string; paymentPrefix: string; creditMemoPrefix: string; refundPrefix: string; writeoffPrefix: string; defaultTermsDays: number;
};
export type SalesCtx = {
  db: Db;
  tx: <T>(fn: () => T) => T;
  validate: <T>(schema: ZodType<T>, input: unknown) => T;
  log: (table: string, recordId: string, action: string, detail: unknown, asUser?: string) => void;
  actor: () => string;
  requirePerm: (p: 'sales.write') => void;
  now: () => string;
  today: () => string;
  getSettings: () => SalesSettings;
  createSystemEntry: (p: { date: string; memo: string; source: string; lines: SysLine[]; reversalOf?: string }) => string;
  createVoidEntry: (origEntryId: string, date: string, memo: string) => string;
  requireOpenPeriod: (date: string) => void;
  isPeriodClosed: (date: string) => boolean;
};

const big = (v: unknown) => BigInt(String(v ?? 0));
const cn = (v: unknown) => toCanonical(big(v));
const refuse = (status: number, code: string, message: string, issues?: Issue[]) => new ApiError(status, code, message, issues);

const DOC = {
  invoice: { table: 'invoices', lines: 'invoice_lines', fk: 'invoice_id', source: 'invoice', dateCol: 'issue_date', label: 'invoice', arSide: 'debit' },
  credit_memo: { table: 'credit_memos', lines: 'credit_memo_lines', fk: 'credit_memo_id', source: 'credit_memo', dateCol: 'date', label: 'credit memo', arSide: 'credit' },
} as const;
type DocKind = keyof typeof DOC;

const VOIDABLE = {
  invoice: { table: 'invoices', dateCol: 'issue_date', label: 'invoice' },
  credit_memo: { table: 'credit_memos', dateCol: 'date', label: 'credit memo' },
  payment: { table: 'payments', dateCol: 'date', label: 'payment' },
  refund: { table: 'refunds', dateCol: 'date', label: 'refund' },
  write_off: { table: 'write_offs', dateCol: 'date', label: 'write-off' },
} as const;

/** A document kind is looked up in fixed tables whose values become table names in SQL, so only the tables' own keys are accepted (not "constructor" or "__proto__"). */
const docOf = (kind: string) => { if (!Object.hasOwn(DOC, kind)) throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'kind', message: 'That is not a kind of document' }]); return DOC[kind as DocKind]; };
const voidableOf = (kind: string) => { if (!Object.hasOwn(VOIDABLE, kind)) throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'kind', message: 'That cannot be voided' }]); return VOIDABLE[kind as keyof typeof VOIDABLE]; };

export type VoidKind = keyof typeof VOIDABLE;

const MONEY = (c: string) => `CAST(${c} AS TEXT) AS ${c}`;
const DOC_COLS: Record<DocKind, string> = {
  invoice: `id, number, customer_id, issue_date, due_date, reference, memo, status, amount_decimals, tax_rounding, prices_include_tax, ${MONEY('subtotal')}, ${MONEY('tax_total')}, ${MONEY('total')}, entry_id, void_entry_id, created_at, posted_at, voided_at, void_reason`,
  credit_memo: `id, number, customer_id, date, related_invoice_id, reference, memo, status, amount_decimals, tax_rounding, prices_include_tax, ${MONEY('subtotal')}, ${MONEY('tax_total')}, ${MONEY('total')}, entry_id, void_entry_id, created_at, posted_at, voided_at, void_reason`,
};

export function createSales(ctx: SalesCtx) {
  const { db, tx, validate, log, actor, requirePerm, now, today, getSettings, createSystemEntry, createVoidEntry, requireOpenPeriod } = ctx;
  const prefixOf = (st: SalesSettings, what: 'invoice' | 'credit_memo' | 'payment' | 'refund' | 'write_off') =>
    ({ invoice: st.invoicePrefix, credit_memo: st.creditMemoPrefix, payment: st.paymentPrefix, refund: st.refundPrefix, write_off: st.writeoffPrefix })[what];
  const label = (what: Parameters<typeof prefixOf>[1], n: number | null) => formatDocNumber(prefixOf(getSettings(), what), n);
  const nextNumber = (table: string) => Number((db.prepare(`SELECT COALESCE(MAX(number), 0) + 1 AS n FROM ${table}`).get() as Row).n);
  const stamp = () => ({ at: now(), by: actor() });

  // ================================================================= customers
  const customerDto = (r: Row) => ({
    id: r.id as string, name: r.name as string, email: r.email as string, phone: r.phone as string, address: r.address as string,
    taxId: r.tax_id as string, termsDays: Number(r.terms_days), notes: r.notes as string, archived: r.archived === 1, createdAt: r.created_at as string,
  });
  const CUSTOMER_SQL = `SELECT c.*,
    CAST(COALESCE((SELECT SUM(balance) FROM invoice_balances WHERE customer_id = c.id), 0) AS TEXT) AS owes,
    CAST(COALESCE((SELECT SUM(remainder) FROM credit_remainders WHERE customer_id = c.id), 0) AS TEXT) AS credit_memo_credit,
    CAST(COALESCE((SELECT SUM(remainder) FROM payment_remainders WHERE customer_id = c.id), 0) AS TEXT) AS unapplied_payments,
    EXISTS (SELECT 1 FROM invoices WHERE customer_id = c.id) OR EXISTS (SELECT 1 FROM credit_memos WHERE customer_id = c.id)
      OR EXISTS (SELECT 1 FROM payments WHERE customer_id = c.id) AS has_documents FROM customers c`;
  const customerWithBalances = (r: Row) => ({
    ...customerDto(r), owes: cn(r.owes), creditMemoCredit: cn(r.credit_memo_credit), unappliedPayments: cn(r.unapplied_payments), hasDocuments: Number(r.has_documents) === 1,
  });
  function requireCustomer(id: string): Row {
    const r = db.prepare('SELECT * FROM customers WHERE id = ?').get(id) as Row | undefined;
    if (!r) throw refuse(404, 'not_found', 'Customer not found');
    return r;
  }
  function activeCustomer(id: string, path = 'customerId'): Row {
    const r = db.prepare('SELECT * FROM customers WHERE id = ?').get(id) as Row | undefined;
    if (!r) throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path, message: 'Choose a customer' }]);
    if (r.archived === 1) throw refuse(422, 'customer_archived', `${r.name} is archived. Restore the customer first.`, [{ path, message: 'This customer is archived' }]);
    return r;
  }

  function listCustomers() {
    return (db.prepare(`${CUSTOMER_SQL} ORDER BY lower(c.name)`).all() as Row[]).map(customerWithBalances);
  }
  function getCustomer(id: string) {
    requireCustomer(id);
    const r = db.prepare(`${CUSTOMER_SQL} WHERE c.id = ?`).get(id) as Row;
    return { ...customerWithBalances(r), openInvoices: openInvoices(id), credits: customerCredits(id) };
  }
  function createCustomer(input: unknown) {
    requirePerm('sales.write');
    const c = validate(customerInput, input);
    if (db.prepare('SELECT 1 FROM customers WHERE lower(name) = lower(?)').get(c.name)) throw refuse(409, 'duplicate_name', `A customer named ${c.name} already exists`);
    return tx(() => {
      const id = randomUUID();
      db.prepare('INSERT INTO customers(id, name, email, phone, address, tax_id, terms_days, notes, created_at, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(id, c.name, c.email, c.phone, c.address, c.taxId, c.termsDays, c.notes, now(), actor());
      log('customers', id, 'create', { name: c.name });
      return getCustomer(id);
    });
  }
  function updateCustomer(id: string, input: unknown) {
    requirePerm('sales.write');
    const before = requireCustomer(id);
    const c = validate(customerInput, input);
    if (db.prepare('SELECT 1 FROM customers WHERE lower(name) = lower(?) AND id <> ?').get(c.name, id)) throw refuse(409, 'duplicate_name', `A customer named ${c.name} already exists`);
    return tx(() => {
      db.prepare('UPDATE customers SET name=?, email=?, phone=?, address=?, tax_id=?, terms_days=?, notes=? WHERE id=?').run(c.name, c.email, c.phone, c.address, c.taxId, c.termsDays, c.notes, id);
      log('customers', id, 'update', { before: customerDto(before), after: c });
      return getCustomer(id);
    });
  }
  /** What stops a customer from being archived. Used by the archive action and by the screen. */
  function customerArchiveProblem(id: string): string | null {
    const c = requireCustomer(id);
    const owes = big((db.prepare('SELECT COALESCE(SUM(balance),0) AS v FROM invoice_balances WHERE customer_id = ?').get(id) as Row).v);
    const credit = big((db.prepare('SELECT COALESCE(SUM(remainder),0) AS v FROM credit_remainders WHERE customer_id = ?').get(id) as Row).v)
      + big((db.prepare('SELECT COALESCE(SUM(remainder),0) AS v FROM payment_remainders WHERE customer_id = ?').get(id) as Row).v);
    const drafts = Number((db.prepare("SELECT (SELECT COUNT(*) FROM invoices WHERE customer_id = ? AND status = 'draft') + (SELECT COUNT(*) FROM credit_memos WHERE customer_id = ? AND status = 'draft') AS n").get(id, id) as Row).n);
    if (owes > 0n) return `${c.name} still owes ${toCanonical(owes)}. Collect or write it off first.`;
    if (credit > 0n) return `${c.name} has ${toCanonical(credit)} in unapplied credit. Apply or refund it first.`;
    if (drafts > 0) return `${c.name} has ${drafts} draft document(s). Post or delete them first.`;
    return null;
  }
  function setCustomerArchived(id: string, archived: boolean) {
    requirePerm('sales.write');
    const c = requireCustomer(id);
    if ((c.archived === 1) === archived) return getCustomer(id);
    if (archived) { const p = customerArchiveProblem(id); if (p) throw refuse(409, 'customer_not_clear', p); }
    return tx(() => {
      db.prepare('UPDATE customers SET archived = ? WHERE id = ?').run(archived ? 1 : 0, id);
      log('customers', id, archived ? 'archive' : 'unarchive', {});
      return getCustomer(id);
    });
  }
  function deleteCustomer(id: string) {
    requirePerm('sales.write');
    const c = requireCustomer(id);
    const used = db.prepare('SELECT (SELECT COUNT(*) FROM invoices WHERE customer_id = @i) + (SELECT COUNT(*) FROM credit_memos WHERE customer_id = @i) + (SELECT COUNT(*) FROM payments WHERE customer_id = @i) + (SELECT COUNT(*) FROM refunds WHERE customer_id = @i) + (SELECT COUNT(*) FROM document_emails WHERE customer_id = @i) AS n').get({ i: id } as any) as Row;
    if (Number(used.n) > 0) throw refuse(409, 'has_history', `${c.name} has documents. Archive the customer instead of deleting.`);
    tx(() => { db.prepare('DELETE FROM customers WHERE id = ?').run(id); log('customers', id, 'delete', { name: c.name }); });
    return { deleted: true };
  }

  // ================================================================= tax rates
  const taxDto = (r: Row) => ({
    id: r.id as string, name: r.name as string, ratePercent: formatPpmAsPercent(BigInt(r.rate_ppm)), accountId: r.account_id as string,
    accountCode: r.account_code as string, accountName: r.account_name as string, archived: r.archived === 1, used: Number(r.used) === 1,
  });
  const TAX_SQL = `SELECT t.*, a.code AS account_code, a.name AS account_name,
    EXISTS (SELECT 1 FROM invoice_lines WHERE tax_rate_id = t.id) OR EXISTS (SELECT 1 FROM credit_memo_lines WHERE tax_rate_id = t.id) AS used
    FROM tax_rates t JOIN accounts a ON a.id = t.account_id`;
  const requireTax = (id: string) => {
    const r = db.prepare(`${TAX_SQL} WHERE t.id = ?`).get(id) as Row | undefined;
    if (!r) throw refuse(404, 'not_found', 'Tax rate not found');
    return r;
  };
  function checkTaxAccount(accountId: string) {
    const a = db.prepare('SELECT type, archived FROM accounts WHERE id = ?').get(accountId) as Row | undefined;
    if (!a || a.type !== 'liability' || a.archived === 1 || accountId === getSettings().depositsAccountId)
      throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'accountId', message: 'Choose an active liability account, such as Sales Tax Payable' }]);
  }
  function listTaxRates() { return (db.prepare(`${TAX_SQL} ORDER BY lower(t.name)`).all() as Row[]).map(taxDto); }
  function createTaxRate(input: unknown) {
    requirePerm('sales.write');
    const t = validate(taxRateInput, input);
    checkTaxAccount(t.accountId);
    if (db.prepare('SELECT 1 FROM tax_rates WHERE lower(name) = lower(?)').get(t.name)) throw refuse(409, 'duplicate_name', `A tax rate named ${t.name} already exists`);
    return tx(() => {
      const id = randomUUID();
      db.prepare('INSERT INTO tax_rates(id, name, rate_ppm, account_id, created_at, created_by) VALUES (?,?,?,?,?,?)').run(id, t.name, parsePercentToPpm(t.ratePercent), t.accountId, now(), actor());
      log('tax_rates', id, 'create', t);
      return taxDto(requireTax(id));
    });
  }
  function updateTaxRate(id: string, input: unknown) {
    requirePerm('sales.write');
    const before = requireTax(id);
    const t = validate(taxRateInput, input);
    const ppm = parsePercentToPpm(t.ratePercent);
    if (Number(before.used) === 1 && (BigInt(before.rate_ppm) !== ppm || before.account_id !== t.accountId))
      throw refuse(409, 'tax_rate_used', 'This tax rate has been used on documents, so its rate and account cannot change. Archive it and add a new one.');
    checkTaxAccount(t.accountId);
    if (db.prepare('SELECT 1 FROM tax_rates WHERE lower(name) = lower(?) AND id <> ?').get(t.name, id)) throw refuse(409, 'duplicate_name', `A tax rate named ${t.name} already exists`);
    return tx(() => {
      db.prepare('UPDATE tax_rates SET name = ?, rate_ppm = ?, account_id = ? WHERE id = ?').run(t.name, ppm, t.accountId, id);
      log('tax_rates', id, 'update', { before: taxDto(before), after: t });
      return taxDto(requireTax(id));
    });
  }
  function setTaxRateArchived(id: string, archived: boolean) {
    requirePerm('sales.write');
    requireTax(id);
    return tx(() => {
      db.prepare('UPDATE tax_rates SET archived = ? WHERE id = ?').run(archived ? 1 : 0, id);
      log('tax_rates', id, archived ? 'archive' : 'unarchive', {});
      return taxDto(requireTax(id));
    });
  }
  function deleteTaxRate(id: string) {
    requirePerm('sales.write');
    const t = requireTax(id);
    if (Number(t.used) === 1) throw refuse(409, 'tax_rate_used', 'This tax rate has been used on documents. Archive it instead of deleting.');
    tx(() => { db.prepare('DELETE FROM tax_rates WHERE id = ?').run(id); log('tax_rates', id, 'delete', { name: t.name }); });
    return { deleted: true };
  }

  // ================================================================= invoice and credit memo drafts
  type LineIn = { description: string; quantity: string; unitPrice: string; revenueAccountId: string; taxRateId?: string | null; discountPercent?: string };
  type Header = { customerId: string; date: string; dueDate?: string; relatedInvoiceId?: string | null; reference: string; memo: string; pricesIncludeTax: boolean };

  /** Turns typed lines into exact amounts. All the arithmetic lives in the shared document math. */
  function buildLines(inputs: LineIn[], st: SalesSettings, inclusive: boolean) {
    const issues: Issue[] = [];
    const prepared = inputs.map((l, i) => {
      const acc = db.prepare('SELECT type, archived FROM accounts WHERE id = ?').get(l.revenueAccountId) as Row | undefined;
      if (!acc || acc.type !== 'revenue' || acc.archived === 1) issues.push({ path: `lines.${i}.revenueAccountId`, message: 'Choose an active revenue account' });
      let ratePpm = 0n;
      const taxRateId = l.taxRateId ?? null;
      if (taxRateId) {
        const r = db.prepare('SELECT rate_ppm, archived FROM tax_rates WHERE id = ?').get(taxRateId) as Row | undefined;
        if (!r || r.archived === 1) issues.push({ path: `lines.${i}.taxRateId`, message: 'Choose an active tax rate' }); else ratePpm = BigInt(r.rate_ppm);
      }
      return { ...l, taxRateId, ratePpm, discountPpm: parsePercentToPpm(l.discountPercent || '0'), qty: parseAmount(l.quantity), price: parseAmount(l.unitPrice) };
    });
    if (issues.length) throw refuse(422, 'validation_failed', 'Some fields are not valid', issues);
    const calc = computeDocument(prepared.map((p) => ({ quantity: p.qty, unitPrice: p.price, taxRateId: p.taxRateId, ratePpm: p.ratePpm, discountPpm: p.discountPpm })), st.amountDecimals, st.taxRounding, inclusive);
    return { prepared, calc };
  }

  function parseDoc(kind: DocKind, input: unknown) {
    const st = getSettings();
    if (kind === 'invoice') {
      const d = validate(invoiceInput(st.unitDecimals), input);
      return { st, header: { customerId: d.customerId, date: d.issueDate, dueDate: d.dueDate, reference: d.reference, memo: d.memo, pricesIncludeTax: d.pricesIncludeTax } as Header, lines: d.lines as LineIn[] };
    }
    const d = validate(creditMemoInput(st.unitDecimals), input);
    return { st, header: { customerId: d.customerId, date: d.date, relatedInvoiceId: d.relatedInvoiceId ?? null, reference: '', memo: d.memo, pricesIncludeTax: d.pricesIncludeTax } as Header, lines: d.lines as LineIn[] };
  }

  /** Shows the engine's exact figures while the user is still typing. Never saves anything. */
  function previewDocument(kind: DocKind, input: unknown) {
    const st = getSettings();
    const schema = kind === 'invoice' ? invoiceInput(st.unitDecimals) : creditMemoInput(st.unitDecimals);
    const parsed = schema.safeParse(input);
    if (!parsed.success)
      return { valid: false, issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })), lines: [], subtotal: null, taxTotal: null, total: null, dueDate: null as string | null };
    try {
      const d = parseDoc(kind, input);
      activeCustomer(d.header.customerId);
      const { calc } = buildLines(d.lines, st, d.header.pricesIncludeTax);
      const cust = requireCustomer(d.header.customerId);
      return {
        valid: true, issues: [] as Issue[], lines: calc.lines.map((l) => ({ net: toCanonical(l.net), tax: toCanonical(l.tax), amount: toCanonical(l.net + l.tax) })),
        subtotal: toCanonical(calc.subtotal), taxTotal: toCanonical(calc.taxTotal), total: toCanonical(calc.total),
        dueDate: kind === 'invoice' ? (d.header.dueDate ?? addDays(d.header.date, Number(cust.terms_days))) : null,
      };
    } catch (e) {
      if (e instanceof ApiError) return { valid: false, issues: e.issues ?? [{ path: '', message: e.message }], lines: [], subtotal: null, taxTotal: null, total: null, dueDate: null as string | null };
      throw e;
    }
  }

  function writeDraft(kind: DocKind, id: string | null, input: unknown) {
    requirePerm('sales.write');
    const c = docOf(kind);
    const d = parseDoc(kind, input);
    const cust = activeCustomer(d.header.customerId);
    const built = buildLines(d.lines, d.st, d.header.pricesIncludeTax);
    const due = kind === 'invoice' ? (d.header.dueDate ?? addDays(d.header.date, Number(cust.terms_days))) : null;
    if (kind === 'invoice' && due! < d.header.date) throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'dueDate', message: 'The due date cannot be before the invoice date' }]);
    if (kind === 'credit_memo' && d.header.relatedInvoiceId) {
      const inv = db.prepare("SELECT customer_id FROM invoices WHERE id = ? AND status = 'posted'").get(d.header.relatedInvoiceId) as Row | undefined;
      if (!inv || inv.customer_id !== d.header.customerId)
        throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'relatedInvoiceId', message: 'Choose a posted invoice of the same customer' }]);
    }
    if (id) {
      const cur = db.prepare(`SELECT status FROM ${c.table} WHERE id = ?`).get(id) as Row | undefined;
      if (!cur) throw refuse(404, 'not_found', `${c.label} not found`);
      if (cur.status !== 'draft') throw refuse(409, 'not_a_draft', `This ${c.label} is posted and locked. Void it and create a new one to make a correction.`);
    }
    return tx(() => {
      const docId = id ?? randomUUID();
      const { calc, prepared } = built;
      if (!id) {
        if (kind === 'invoice')
          db.prepare(`INSERT INTO invoices(id, customer_id, issue_date, due_date, reference, memo, status, amount_decimals, tax_rounding, prices_include_tax, subtotal, tax_total, total, created_by, created_at)
                      VALUES (?,?,?,?,?,?, 'draft', ?,?,?,?,?,?,?,?)`).run(docId, d.header.customerId, d.header.date, due, d.header.reference, d.header.memo, d.st.amountDecimals, d.st.taxRounding, d.header.pricesIncludeTax ? 1 : 0, calc.subtotal, calc.taxTotal, calc.total, actor(), now());
        else
          db.prepare(`INSERT INTO credit_memos(id, customer_id, date, related_invoice_id, reference, memo, status, amount_decimals, tax_rounding, prices_include_tax, subtotal, tax_total, total, created_by, created_at)
                      VALUES (?,?,?,?,?,?, 'draft', ?,?,?,?,?,?,?,?)`).run(docId, d.header.customerId, d.header.date, d.header.relatedInvoiceId ?? null, d.header.reference, d.header.memo, d.st.amountDecimals, d.st.taxRounding, d.header.pricesIncludeTax ? 1 : 0, calc.subtotal, calc.taxTotal, calc.total, actor(), now());
      } else {
        db.prepare(`DELETE FROM ${c.lines} WHERE ${c.fk} = ?`).run(docId);
        if (kind === 'invoice')
          db.prepare('UPDATE invoices SET customer_id=?, issue_date=?, due_date=?, reference=?, memo=?, amount_decimals=?, tax_rounding=?, prices_include_tax=?, subtotal=?, tax_total=?, total=? WHERE id=?')
            .run(d.header.customerId, d.header.date, due, d.header.reference, d.header.memo, d.st.amountDecimals, d.st.taxRounding, d.header.pricesIncludeTax ? 1 : 0, calc.subtotal, calc.taxTotal, calc.total, docId);
        else
          db.prepare('UPDATE credit_memos SET customer_id=?, date=?, related_invoice_id=?, reference=?, memo=?, amount_decimals=?, tax_rounding=?, prices_include_tax=?, subtotal=?, tax_total=?, total=? WHERE id=?')
            .run(d.header.customerId, d.header.date, d.header.relatedInvoiceId ?? null, d.header.reference, d.header.memo, d.st.amountDecimals, d.st.taxRounding, d.header.pricesIncludeTax ? 1 : 0, calc.subtotal, calc.taxTotal, calc.total, docId);
      }
      const ins = db.prepare(`INSERT INTO ${c.lines}(id, ${c.fk}, line_no, description, quantity, unit_price, revenue_account_id, tax_rate_id, tax_rate_ppm, discount_ppm, net, tax) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
      prepared.forEach((p, i) => ins.run(randomUUID(), docId, i + 1, p.description, p.qty, p.price, p.revenueAccountId, p.taxRateId, p.ratePpm, p.discountPpm, calc.lines[i].net, calc.lines[i].tax));
      log(c.table, docId, id ? 'update_draft' : 'create_draft', { customerId: d.header.customerId, total: toCanonical(calc.total) });
      return getDoc(kind, docId);
    });
  }

  function deleteDraftDoc(kind: DocKind, id: string) {
    requirePerm('sales.write');
    const c = docOf(kind);
    const cur = db.prepare(`SELECT status FROM ${c.table} WHERE id = ?`).get(id) as Row | undefined;
    if (!cur) throw refuse(404, 'not_found', `${c.label} not found`);
    if (cur.status !== 'draft') throw refuse(409, 'not_a_draft', `Only a draft ${c.label} can be deleted. A posted one is voided instead.`);
    tx(() => { db.prepare(`DELETE FROM ${c.table} WHERE id = ?`).run(id); log(c.table, id, 'delete_draft', {}); });
    return { deleted: true };
  }

  // ================================================================= reading documents
  function lineRows(kind: DocKind, id: string) {
    const c = docOf(kind);
    return (db.prepare(
      `SELECT l.line_no, l.description, CAST(l.quantity AS TEXT) AS quantity, CAST(l.unit_price AS TEXT) AS unit_price, l.revenue_account_id,
              a.code AS account_code, a.name AS account_name, l.tax_rate_id, l.tax_rate_ppm, l.discount_ppm, t.name AS tax_name, CAST(l.net AS TEXT) AS net, CAST(l.tax AS TEXT) AS tax
       FROM ${c.lines} l JOIN accounts a ON a.id = l.revenue_account_id LEFT JOIN tax_rates t ON t.id = l.tax_rate_id
       WHERE l.${c.fk} = ? ORDER BY l.line_no`).all(id) as Row[]).map((l) => ({
      lineNo: Number(l.line_no), description: l.description as string, quantity: cn(l.quantity), unitPrice: cn(l.unit_price),
      revenueAccountId: l.revenue_account_id as string, accountCode: l.account_code as string, accountName: l.account_name as string,
      taxRateId: (l.tax_rate_id ?? null) as string | null, taxName: (l.tax_name ?? null) as string | null, taxPercent: l.tax_rate_id ? formatPpmAsPercent(BigInt(l.tax_rate_ppm)) : null,
      discountPercent: formatPpmAsPercent(BigInt(l.discount_ppm)),
      net: cn(l.net), tax: cn(l.tax), amount: toCanonical(big(l.net) + big(l.tax)),
    }));
  }

  function docStatus(status: string, balance: bigint, applied: bigint, dueDate: string | null): string {
    if (status !== 'posted') return status;
    if (balance === 0n) return 'paid';
    if (dueDate && dueDate < today()) return 'overdue';
    return applied > 0n ? 'partial' : 'open';
  }

  function docDto(kind: DocKind, r: Row) {
    const c = docOf(kind);
    const st = getSettings();
    const cust = db.prepare('SELECT name FROM customers WHERE id = ?').get(r.customer_id) as Row;
    const date = r[c.dateCol] as string;
    const base = {
      id: r.id as string, kind, number: r.number === null ? null : Number(r.number), label: label(kind, r.number === null ? null : Number(r.number)),
      customerId: r.customer_id as string, customerName: cust.name as string, date, reference: r.reference as string, memo: r.memo as string,
      status: r.status as string, subtotal: cn(r.subtotal), taxTotal: cn(r.tax_total), total: cn(r.total),
      amountDecimals: Number(r.amount_decimals), taxRounding: r.tax_rounding as string, pricesIncludeTax: Number(r.prices_include_tax) === 1, entryId: (r.entry_id ?? null) as string | null,
      voidEntryId: (r.void_entry_id ?? null) as string | null, postedAt: (r.posted_at ?? null) as string | null, voidedAt: (r.voided_at ?? null) as string | null,
      voidReason: (r.void_reason ?? null) as string | null,
    };
    void st;
    if (kind === 'invoice') {
      const b = db.prepare('SELECT CAST(applied AS TEXT) AS applied, CAST(written_off AS TEXT) AS written_off, CAST(balance AS TEXT) AS balance FROM invoice_balances WHERE invoice_id = ?').get(r.id) as Row | undefined;
      const balance = b ? big(b.balance) : 0n;
      const applied = b ? big(b.applied) : 0n;
      const wo = b ? big(b.written_off) : 0n;
      const due = r.due_date as string;
      return {
        ...base, issueDate: date, dueDate: due, applied: toCanonical(applied), writtenOff: toCanonical(wo), balance: r.status === 'posted' ? toCanonical(balance) : '0',
        displayStatus: docStatus(r.status, balance, applied + wo, due), daysOverdue: r.status === 'posted' && balance > 0n ? Math.max(0, daysBetween(due, today())) : 0,
      };
    }
    const b = db.prepare('SELECT CAST(applied AS TEXT) AS applied, CAST(refunded AS TEXT) AS refunded, CAST(remainder AS TEXT) AS remainder FROM credit_remainders WHERE credit_memo_id = ?').get(r.id) as Row | undefined;
    const remainder = b ? big(b.remainder) : 0n;
    return {
      ...base, relatedInvoiceId: (r.related_invoice_id ?? null) as string | null, applied: b ? cn(b.applied) : '0', refunded: b ? cn(b.refunded) : '0',
      remainder: toCanonical(remainder), displayStatus: r.status === 'posted' ? (remainder === 0n ? 'used' : 'available') : r.status,
    };
  }

  function getDoc(kind: DocKind, id: string) {
    const c = docOf(kind);
    const r = db.prepare(`SELECT ${DOC_COLS[kind]} FROM ${c.table} WHERE id = ?`).get(id) as Row | undefined;
    if (!r) throw refuse(404, 'not_found', `${c.label[0].toUpperCase()}${c.label.slice(1)} not found`);
    const dto = docDto(kind, r);
    const lines = lineRows(kind, id);
    if (kind === 'invoice') return { ...dto, lines, applications: applicationsOf('invoice_id', id), writeOffs: writeOffsOf(id) };
    return { ...dto, lines, applications: applicationsOf('credit_memo', id), refunds: refundsOf('credit_memo', id) };
  }

  function listDocs(kind: DocKind, q: { status?: string; customerId?: string } = {}) {
    const c = docOf(kind);
    const rows = db.prepare(`SELECT ${DOC_COLS[kind]} FROM ${c.table} ${q.customerId ? 'WHERE customer_id = ?' : ''} ORDER BY ${c.dateCol} DESC, COALESCE(number, 1e18) DESC, created_at DESC`).all(...(q.customerId ? [q.customerId] : [])) as Row[];
    const out = rows.map((r) => docDto(kind, r));
    if (!q.status || q.status === 'all') return out;
    return out.filter((d) => (q.status === 'open' ? ['open', 'partial', 'overdue', 'available'].includes(d.displayStatus) : d.displayStatus === q.status));
  }

  function applicationsOf(by: 'invoice_id' | 'credit_memo', id: string) {
    const rows = (by === 'invoice_id'
      ? db.prepare(`SELECT a.id, a.kind, a.source_id, CAST(a.amount AS TEXT) AS amount, a.date, a.status, a.created_at, a.voided_at FROM applications a WHERE a.invoice_id = ? ORDER BY a.date, a.created_at`).all(id)
      : db.prepare(`SELECT a.id, a.kind, a.source_id, CAST(a.amount AS TEXT) AS amount, a.date, a.status, a.created_at, a.voided_at, a.invoice_id FROM applications a WHERE a.kind = 'credit_memo' AND a.source_id = ? ORDER BY a.date, a.created_at`).all(id)) as Row[];
    return rows.map((a) => {
      const src = a.kind === 'credit_memo'
        ? (db.prepare('SELECT number FROM credit_memos WHERE id = ?').get(a.source_id) as Row | undefined)
        : (db.prepare('SELECT number FROM payments WHERE id = ?').get(a.source_id) as Row | undefined);
      const counted = a.status === 'active' && (a.kind !== 'payment' || (db.prepare("SELECT 1 FROM payments WHERE id = ? AND status = 'posted'").get(a.source_id) as Row | undefined) !== undefined);
      const inv = a.invoice_id ? (db.prepare('SELECT number FROM invoices WHERE id = ?').get(a.invoice_id) as Row | undefined) : undefined;
      return {
        id: a.id as string, kind: a.kind as string, sourceId: a.source_id as string, amount: cn(a.amount), date: a.date as string, counted,
        status: counted ? 'active' : 'voided', sourceLabel: label(a.kind === 'credit_memo' ? 'credit_memo' : 'payment', src?.number ?? null),
        invoiceId: (a.invoice_id ?? null) as string | null, invoiceLabel: inv ? label('invoice', Number(inv.number)) : null,
        canUnapply: counted && a.kind !== 'payment',
      };
    });
  }
  function writeOffsOf(invoiceId: string) {
    return (db.prepare('SELECT id, number, date, CAST(amount AS TEXT) AS amount, reason, status FROM write_offs WHERE invoice_id = ? ORDER BY date, number').all(invoiceId) as Row[])
      .map((w) => ({ id: w.id as string, number: Number(w.number), label: label('write_off', Number(w.number)), date: w.date as string, amount: cn(w.amount), reason: w.reason as string, status: w.status as string }));
  }
  function refundsOf(kind: 'payment' | 'credit_memo', sourceId: string) {
    return (db.prepare('SELECT id, number, date, CAST(amount AS TEXT) AS amount, method, reference, status FROM refunds WHERE source_kind = ? AND source_id = ? ORDER BY date, number').all(kind, sourceId) as Row[])
      .map((r) => ({ id: r.id as string, number: Number(r.number), label: label('refund', Number(r.number)), date: r.date as string, amount: cn(r.amount), method: r.method as string, reference: r.reference as string, status: r.status as string }));
  }

  function openInvoices(customerId: string) {
    return (db.prepare(`SELECT i.id FROM invoices i JOIN invoice_balances b ON b.invoice_id = i.id WHERE i.customer_id = ? AND b.balance > 0 ORDER BY i.due_date, i.issue_date, i.number`).all(customerId) as Row[])
      .map((r) => getDoc('invoice', r.id) as ReturnType<typeof getDoc> & { balance: string });
  }

  /** Credit a customer has with us: unapplied payments and unapplied credit memos, with the amounts the engine says are free. */
  function customerCredits(customerId: string) {
    return {
      payments: (db.prepare("SELECT p.id, p.number, p.date, CAST(r.remainder AS TEXT) AS remainder FROM payments p JOIN payment_remainders r ON r.payment_id = p.id WHERE p.customer_id = ? AND r.remainder > 0 ORDER BY p.date, p.number").all(customerId) as Row[])
        .map((p) => ({ id: p.id as string, label: label('payment', Number(p.number)), date: p.date as string, remainder: cn(p.remainder) })),
      creditMemos: (db.prepare("SELECT c.id, c.number, c.date, CAST(r.remainder AS TEXT) AS remainder FROM credit_memos c JOIN credit_remainders r ON r.credit_memo_id = c.id WHERE c.customer_id = ? AND r.remainder > 0 ORDER BY c.date, c.number").all(customerId) as Row[])
        .map((c) => ({ id: c.id as string, label: label('credit_memo', Number(c.number)), date: c.date as string, remainder: cn(c.remainder) })),
    };
  }

  // ================================================================= posting
  /** Re-works a stored document from its own lines. Used before posting and by the health check. */
  function recompute(kind: DocKind, id: string, header: Row) {
    const c = docOf(kind);
    const lines = db.prepare(`SELECT CAST(quantity AS TEXT) AS q, CAST(unit_price AS TEXT) AS p, tax_rate_id, tax_rate_ppm, discount_ppm, revenue_account_id, CAST(net AS TEXT) AS net, CAST(tax AS TEXT) AS tax FROM ${c.lines} WHERE ${c.fk} = ? ORDER BY line_no`).all(id) as Row[];
    const calc = computeDocument(lines.map((l) => ({ quantity: big(l.q), unitPrice: big(l.p), taxRateId: l.tax_rate_id ?? null, ratePpm: BigInt(l.tax_rate_ppm), discountPpm: BigInt(l.discount_ppm) })), Number(header.amount_decimals), header.tax_rounding, Number(header.prices_include_tax) === 1);
    const same = lines.every((l, i) => calc.lines[i].net === big(l.net) && calc.lines[i].tax === big(l.tax))
      && calc.subtotal === big(header.subtotal) && calc.taxTotal === big(header.tax_total) && calc.total === big(header.total);
    return { calc, lines, same };
  }

  /** The journal lines a document produces, grouped by account. The same function builds them for posting and for checking. */
  function expectedEntryLines(kind: DocKind, id: string, total: bigint) {
    const c = docOf(kind);
    const revenue = new Map<string, bigint>();
    const tax = new Map<string, bigint>();
    for (const l of db.prepare(`SELECT l.revenue_account_id AS acc, CAST(l.net AS TEXT) AS net, CAST(l.tax AS TEXT) AS tax, t.account_id AS tax_acc
                                FROM ${c.lines} l LEFT JOIN tax_rates t ON t.id = l.tax_rate_id WHERE l.${c.fk} = ?`).all(id) as Row[]) {
      revenue.set(l.acc, (revenue.get(l.acc) ?? 0n) + big(l.net));
      if (big(l.tax) > 0n) tax.set(l.tax_acc, (tax.get(l.tax_acc) ?? 0n) + big(l.tax));
    }
    const ar = getSettings().receivablesAccountId;
    const lines: SysLine[] = [];
    const sale = kind === 'invoice';
    // an invoice debits receivables and credits revenue and tax; a credit memo is the mirror image
    lines.push(sale ? { accountId: ar, debit: total, credit: 0n } : { accountId: ar, debit: 0n, credit: total });
    for (const [acc, v] of revenue) if (v > 0n) lines.push(sale ? { accountId: acc, debit: 0n, credit: v } : { accountId: acc, debit: v, credit: 0n });
    for (const [acc, v] of tax) lines.push(sale ? { accountId: acc, debit: 0n, credit: v } : { accountId: acc, debit: v, credit: 0n });
    return lines;
  }

  function postDoc(kind: DocKind, id: string) {
    requirePerm('sales.write');
    const c = docOf(kind);
    const r = db.prepare(`SELECT ${DOC_COLS[kind]} FROM ${c.table} WHERE id = ?`).get(id) as Row | undefined;
    if (!r) throw refuse(404, 'not_found', `${c.label[0].toUpperCase()}${c.label.slice(1)} not found`);
    if (r.status !== 'draft') throw refuse(409, 'not_a_draft', `This ${c.label} is already ${r.status}.`);
    const cust = activeCustomer(r.customer_id);
    const date = r[c.dateCol] as string;
    const { same } = recompute(kind, id, r);
    if (!same) throw refuse(500, 'inconsistent_draft', `This draft's saved amounts do not match its lines. Open it and save it again.`);
    if (big(r.total) <= 0n) throw refuse(422, 'zero_total', `A ${c.label} must be for more than zero.`);
    requireOpenPeriod(date);
    return tx(() => {
      const number = nextNumber(c.table);
      const text = label(kind, number);
      const entryId = createSystemEntry({ date, memo: `${text} · ${cust.name}`, source: c.source, lines: expectedEntryLines(kind, id, big(r.total)).map((l) => ({ ...l, memo: text })) });
      const s = stamp();
      db.prepare(`UPDATE ${c.table} SET status = 'posted', number = ?, entry_id = ?, posted_at = ?, posted_by = ? WHERE id = ?`).run(number, entryId, s.at, s.by, id);
      log(c.table, id, 'post', { number, total: cn(r.total) });
      return getDoc(kind, id);
    });
  }

  // ================================================================= voiding
  function voidRow(kind: VoidKind, id: string): Row {
    const v = voidableOf(kind);
    const r = db.prepare(`SELECT * FROM ${v.table} WHERE id = ?`).get(id) as Row | undefined;
    if (!r) throw refuse(404, 'not_found', `${v.label[0].toUpperCase()}${v.label.slice(1)} not found`);
    return r;
  }
  /** Why a document cannot be voided on a date, or null. The void itself and the screen both ask this. */
  function voidProblem(kind: VoidKind, id: string, date: string): ApiError | null {
    const v = voidableOf(kind);
    const r = voidRow(kind, id);
    if (r.status === 'voided') return refuse(409, 'already_voided', `This ${v.label} is already voided.`);
    if (r.status !== 'posted') return refuse(409, 'not_posted', `Only a posted ${v.label} can be voided. A draft is deleted instead.`);
    if (!isoDate.safeParse(date).success) return refuse(422, 'validation_failed', 'Invalid date', [{ path: 'date', message: 'Use a real date written YYYY-MM-DD' }]);
    if (date < (r[v.dateCol] as string)) return refuse(422, 'date_before_document', `A void cannot be dated before the ${v.label} (${r[v.dateCol]}).`);
    if (ctx.isPeriodClosed(date)) return refuse(422, 'period_closed', `Period ${date.slice(0, 7)} is closed. Void it on a date in an open period, or reopen that period.`);
    if (kind === 'invoice') {
      const part = db.prepare("SELECT c.number FROM control_clearing_documents d JOIN control_clearings c ON c.id = d.clearing_id WHERE d.doc_id = ? AND c.status = 'posted'").get(id) as Row | undefined;
      if (part) return refuse(409, 'part_of_clearing', `This invoice was made by clearing a hand-posted balance (${formatDocNumber('CLR-', Number(part.number))}). Void that clearing instead: it voids its invoices together.`);
    }
    if (kind === 'invoice' && (Number((db.prepare('SELECT COUNT(*) AS n FROM counted_applications WHERE invoice_id = ?').get(id) as Row).n) > 0
      || Number((db.prepare("SELECT COUNT(*) AS n FROM write_offs WHERE invoice_id = ? AND status = 'posted'").get(id) as Row).n) > 0))
      return refuse(409, 'has_applications', 'Payments, credits or write-offs have been applied to this invoice. Void or unapply those first.');
    if (kind === 'credit_memo' && (Number((db.prepare("SELECT COUNT(*) AS n FROM counted_applications WHERE kind = 'credit_memo' AND source_id = ?").get(id) as Row).n) > 0
      || Number((db.prepare("SELECT COUNT(*) AS n FROM refunds WHERE source_kind = 'credit_memo' AND source_id = ? AND status = 'posted'").get(id) as Row).n) > 0))
      return refuse(409, 'has_applications', 'This credit memo has been applied to invoices or refunded. Unapply or void those first.');
    if (kind === 'payment' && (Number((db.prepare("SELECT COUNT(*) AS n FROM counted_applications WHERE kind = 'deposit' AND source_id = ?").get(id) as Row).n) > 0
      || Number((db.prepare("SELECT COUNT(*) AS n FROM refunds WHERE source_kind = 'payment' AND source_id = ? AND status = 'posted'").get(id) as Row).n) > 0))
      return refuse(409, 'has_applications', 'The unapplied balance of this payment was applied to invoices or refunded. Unapply or void those first.');
    return null;
  }
  function checkVoid(kind: VoidKind, id: string, input: { date?: string } = {}) {
    const p = voidProblem(kind, id, input.date ?? today());
    return p ? { ok: false as const, code: p.code, message: p.message } : { ok: true as const };
  }
  function voidDocument(kind: VoidKind, id: string, input: unknown) {
    requirePerm('sales.write');
    const v = voidableOf(kind);
    const d = validate(voidDocInput, input);
    const date = d.date ?? today();
    const problem = voidProblem(kind, id, date);
    if (problem) throw problem;
    const r = voidRow(kind, id);
    return tx(() => {
      const text = kind === 'write_off' ? label('write_off', Number(r.number)) : label(kind, r.number === null ? null : Number(r.number));
      const voidEntry = createVoidEntry(r.entry_id, date, `Void of ${v.label} ${text}`);
      const s = stamp();
      db.prepare(`UPDATE ${v.table} SET status = 'voided', void_entry_id = ?, voided_at = ?, voided_by = ?, void_reason = ? WHERE id = ?`).run(voidEntry, s.at, s.by, d.reason, id);
      log(v.table, id, 'void', { reason: d.reason, date });
      return voidResult(kind, id);
    });
  }
  const voidResult = (kind: VoidKind, id: string) =>
    kind === 'invoice' || kind === 'credit_memo' ? getDoc(kind, id) : kind === 'payment' ? getPayment(id) : { id, status: 'voided' };

  // ================================================================= payments
  function openInvoiceRow(id: string, customerId: string, path: string) {
    const b = db.prepare('SELECT b.invoice_id, CAST(b.balance AS TEXT) AS balance, i.issue_date, i.number FROM invoice_balances b JOIN invoices i ON i.id = b.invoice_id WHERE b.invoice_id = ? AND b.customer_id = ?').get(id, customerId) as Row | undefined;
    if (!b) throw refuse(422, 'invoice_not_open', 'That invoice is not a posted invoice of this customer.', [{ path, message: 'Choose one of this customer\'s posted invoices' }]);
    return b;
  }
  function assetAccount(id: string, path: string, what: string) {
    const a = db.prepare('SELECT code, name, type, archived, cash_flow FROM accounts WHERE id = ?').get(id) as Row | undefined;
    const st = getSettings();
    if (!a || a.type !== 'asset' || a.archived === 1 || id === st.receivablesAccountId)
      throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path, message: `${what} must be an active bank or cash account` }]);
    if (a.cash_flow !== 'cash')
      throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path, message: `${what} must be a bank or cash account. ${a.code} ${a.name} is not marked as one: open Accounts and set its cash flow to cash, or choose another account` }]);
  }

  /** What a payment would do: how much goes to invoices and how much stays as credit. Engine figures only. */
  function previewPayment(input: unknown) {
    const st = getSettings();
    const parsed = paymentInput(st.amountDecimals).safeParse(input);
    if (!parsed.success) return { valid: false, issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })), allocated: null, unapplied: null };
    const p = parsed.data;
    const issues: Issue[] = [];
    const amount = parseAmount(p.amount);
    let allocated = 0n;
    const seen = new Set<string>();
    p.allocations.forEach((a, i) => {
      const amt = parseAmount(a.amount);
      allocated += amt;
      if (seen.has(a.invoiceId)) issues.push({ path: `allocations.${i}.invoiceId`, message: 'This invoice is listed twice' });
      seen.add(a.invoiceId);
      const b = db.prepare('SELECT CAST(balance AS TEXT) AS balance, i.issue_date FROM invoice_balances b JOIN invoices i ON i.id = b.invoice_id WHERE b.invoice_id = ? AND b.customer_id = ?').get(a.invoiceId, p.customerId) as Row | undefined;
      if (!b) issues.push({ path: `allocations.${i}.invoiceId`, message: 'Not a posted invoice of this customer' });
      else {
        if (amt > big(b.balance)) issues.push({ path: `allocations.${i}.amount`, message: `More than the ${cn(b.balance)} this invoice still owes` });
        if (p.date < b.issue_date) issues.push({ path: 'date', message: `The payment cannot be dated before invoice ${b.issue_date}` });
      }
    });
    if (allocated > amount) issues.push({ path: 'amount', message: `The invoices add up to ${toCanonical(allocated)}, more than the payment` });
    return { valid: issues.length === 0, issues, allocated: toCanonical(allocated), unapplied: toCanonical(amount - allocated > 0n ? amount - allocated : 0n) };
  }

  /** Oldest-due-first suggestion for spreading a payment over a customer's open invoices. */
  function suggestAllocations(customerId: string, amountText: string) {
    requireCustomer(customerId);
    let left = parseAmount(amountText);
    const out: { invoiceId: string; label: string; balance: string; amount: string }[] = [];
    for (const r of db.prepare('SELECT i.id, i.number, CAST(b.balance AS TEXT) AS balance FROM invoices i JOIN invoice_balances b ON b.invoice_id = i.id WHERE i.customer_id = ? AND b.balance > 0 ORDER BY i.due_date, i.issue_date, i.number').all(customerId) as Row[]) {
      if (left <= 0n) break;
      const take = big(r.balance) < left ? big(r.balance) : left;
      out.push({ invoiceId: r.id, label: label('invoice', Number(r.number)), balance: cn(r.balance), amount: toCanonical(take) });
      left -= take;
    }
    return { allocations: out, unapplied: toCanonical(left > 0n ? left : 0n) };
  }

  function recordPayment(input: unknown) {
    requirePerm('sales.write');
    const st = getSettings();
    const p = validate(paymentInput(st.amountDecimals), input);
    const cust = activeCustomer(p.customerId);
    assetAccount(p.accountId, 'accountId', 'The account the money went into');
    const prev = previewPayment(p);
    if (!prev.valid) throw refuse(422, 'validation_failed', 'Some fields are not valid', prev.issues);
    requireOpenPeriod(p.date);
    const amount = parseAmount(p.amount);
    const allocated = p.allocations.reduce((a, x) => a + parseAmount(x.amount), 0n);
    return tx(() => {
      const id = randomUUID();
      db.prepare(`INSERT INTO payments(id, customer_id, date, method, reference, memo, account_id, amount, status, created_by, created_at) VALUES (?,?,?,?,?,?,?,?, 'draft', ?,?)`)
        .run(id, p.customerId, p.date, p.method, p.reference, p.memo, p.accountId, amount, actor(), now());
      const ins = db.prepare(`INSERT INTO applications(id, kind, source_id, invoice_id, amount, date, status, created_by, created_at) VALUES (?, 'payment', ?, ?, ?, ?, 'active', ?, ?)`);
      for (const a of p.allocations) ins.run(randomUUID(), id, a.invoiceId, parseAmount(a.amount), p.date, actor(), now());
      const number = nextNumber('payments');
      const text = label('payment', number);
      const ar = st.receivablesAccountId;
      const entryId = createSystemEntry({
        date: p.date, memo: `${text} · ${cust.name}`, source: 'payment',
        lines: [
          { accountId: p.accountId, debit: amount, credit: 0n, memo: text },
          { accountId: ar, debit: 0n, credit: allocated, memo: text },
          { accountId: st.depositsAccountId, debit: 0n, credit: amount - allocated, memo: text },
        ],
      });
      const s = stamp();
      db.prepare(`UPDATE payments SET status = 'posted', number = ?, entry_id = ?, posted_at = ?, posted_by = ? WHERE id = ?`).run(number, entryId, s.at, s.by, id);
      log('payments', id, 'post', { number, amount: toCanonical(amount) });
      return getPayment(id);
    });
  }

  const PAYMENT_COLS = `id, number, customer_id, date, method, reference, memo, account_id, CAST(amount AS TEXT) AS amount, status, entry_id, void_entry_id, created_at, posted_at, voided_at, void_reason`;
  function paymentDto(r: Row) {
    const cust = db.prepare('SELECT name FROM customers WHERE id = ?').get(r.customer_id) as Row;
    const acct = db.prepare('SELECT code, name FROM accounts WHERE id = ?').get(r.account_id) as Row;
    const rem = db.prepare('SELECT CAST(applied AS TEXT) AS applied, CAST(refunded AS TEXT) AS refunded, CAST(remainder AS TEXT) AS remainder FROM payment_remainders WHERE payment_id = ?').get(r.id) as Row | undefined;
    return {
      id: r.id as string, number: r.number === null ? null : Number(r.number), label: label('payment', r.number === null ? null : Number(r.number)),
      customerId: r.customer_id as string, customerName: cust.name as string, date: r.date as string, method: r.method as string, reference: r.reference as string,
      memo: r.memo as string, accountId: r.account_id as string, accountName: `${acct.code} · ${acct.name}`, amount: cn(r.amount), status: r.status as string,
      applied: rem ? cn(rem.applied) : '0', refunded: rem ? cn(rem.refunded) : '0', remainder: rem ? cn(rem.remainder) : '0',
      entryId: (r.entry_id ?? null) as string | null, voidEntryId: (r.void_entry_id ?? null) as string | null, postedAt: (r.posted_at ?? null) as string | null,
      voidedAt: (r.voided_at ?? null) as string | null, voidReason: (r.void_reason ?? null) as string | null,
    };
  }
  function getPayment(id: string) {
    const r = db.prepare(`SELECT ${PAYMENT_COLS} FROM payments WHERE id = ?`).get(id) as Row | undefined;
    if (!r) throw refuse(404, 'not_found', 'Payment not found');
    const apps = (db.prepare("SELECT a.id, a.kind, CAST(a.amount AS TEXT) AS amount, a.date, a.status, a.invoice_id, i.number AS inv_number FROM applications a JOIN invoices i ON i.id = a.invoice_id WHERE a.source_id = ? AND a.kind IN ('payment','deposit') ORDER BY a.date, a.created_at").all(id) as Row[])
      .map((a) => {
        const counted = a.status === 'active' && (a.kind !== 'payment' || r.status === 'posted');
        return { id: a.id as string, kind: a.kind as string, amount: cn(a.amount), date: a.date as string, invoiceId: a.invoice_id as string, invoiceLabel: label('invoice', Number(a.inv_number)), counted, canUnapply: counted && a.kind === 'deposit' };
      });
    return { ...paymentDto(r), applications: apps, refunds: refundsOf('payment', id) };
  }
  function listPayments(q: { customerId?: string } = {}) {
    return (db.prepare(`SELECT ${PAYMENT_COLS} FROM payments ${q.customerId ? 'WHERE customer_id = ?' : ''} ORDER BY date DESC, COALESCE(number, 1e18) DESC`).all(...(q.customerId ? [q.customerId] : [])) as Row[]).map(paymentDto);
  }

  // ================================================================= applying credit to invoices
  type AppKind = 'credit_memo' | 'deposit';
  function applicationProblem(kind: AppKind, sourceId: string, invoiceId: string, amount: bigint, date: string): ApiError | null {
    const src = kind === 'credit_memo'
      ? (db.prepare("SELECT c.customer_id, c.date, CAST(r.remainder AS TEXT) AS remainder FROM credit_memos c JOIN credit_remainders r ON r.credit_memo_id = c.id WHERE c.id = ?").get(sourceId) as Row | undefined)
      : (db.prepare("SELECT p.customer_id, p.date, CAST(r.remainder AS TEXT) AS remainder FROM payments p JOIN payment_remainders r ON r.payment_id = p.id WHERE p.id = ?").get(sourceId) as Row | undefined);
    if (!src) return refuse(404, 'not_found', kind === 'credit_memo' ? 'Credit memo not found or not posted' : 'Payment not found or not posted');
    const inv = db.prepare('SELECT b.customer_id, CAST(b.balance AS TEXT) AS balance, i.issue_date FROM invoice_balances b JOIN invoices i ON i.id = b.invoice_id WHERE b.invoice_id = ?').get(invoiceId) as Row | undefined;
    if (!inv) return refuse(422, 'invoice_not_open', 'That invoice is not posted.', [{ path: 'invoiceId', message: 'Choose a posted invoice' }]);
    if (inv.customer_id !== src.customer_id) return refuse(422, 'wrong_customer', 'The invoice belongs to a different customer.', [{ path: 'invoiceId', message: 'Choose an invoice of the same customer' }]);
    if (amount > big(src.remainder)) return refuse(422, 'amount_too_large', `Only ${cn(src.remainder)} is left to apply.`, [{ path: 'amount', message: `At most ${cn(src.remainder)}` }]);
    if (amount > big(inv.balance)) return refuse(422, 'amount_too_large', `The invoice only owes ${cn(inv.balance)}.`, [{ path: 'amount', message: `At most ${cn(inv.balance)}` }]);
    if (date < inv.issue_date) return refuse(422, 'date_before_document', `Nothing can be applied to an invoice before its date (${inv.issue_date}).`, [{ path: 'date', message: 'Before the invoice date' }]);
    if (date < src.date) return refuse(422, 'date_before_document', `This cannot be dated before the ${kind === 'credit_memo' ? 'credit memo' : 'payment'} (${src.date}).`, [{ path: 'date', message: 'Before the date it comes from' }]);
    return null;
  }
  /** Invoices a customer's credit can go to, with the amount the engine suggests (never more than either side has). */
  function applyOptions(kind: AppKind, sourceId: string) {
    const src = kind === 'credit_memo'
      ? (db.prepare('SELECT c.customer_id, CAST(r.remainder AS TEXT) AS remainder FROM credit_memos c JOIN credit_remainders r ON r.credit_memo_id = c.id WHERE c.id = ?').get(sourceId) as Row | undefined)
      : (db.prepare('SELECT p.customer_id, CAST(r.remainder AS TEXT) AS remainder FROM payments p JOIN payment_remainders r ON r.payment_id = p.id WHERE p.id = ?').get(sourceId) as Row | undefined);
    if (!src) throw refuse(404, 'not_found', 'Nothing to apply: not found or not posted');
    return {
      remainder: cn(src.remainder),
      invoices: (db.prepare('SELECT i.id, i.number, i.due_date, CAST(b.balance AS TEXT) AS balance FROM invoices i JOIN invoice_balances b ON b.invoice_id = i.id WHERE i.customer_id = ? AND b.balance > 0 ORDER BY i.due_date, i.number').all(src.customer_id) as Row[])
        .map((i) => ({ invoiceId: i.id as string, label: label('invoice', Number(i.number)), dueDate: i.due_date as string, balance: cn(i.balance), suggested: toCanonical(big(i.balance) < big(src.remainder) ? big(i.balance) : big(src.remainder)) })),
    };
  }
  function applyCredit(kind: AppKind, sourceId: string, input: unknown) {
    requirePerm('sales.write');
    const a = validate(applyInput(getSettings().amountDecimals), input);
    const amount = parseAmount(a.amount);
    const problem = applicationProblem(kind, sourceId, a.invoiceId, amount, a.date);
    if (problem) throw problem;
    const st = getSettings();
    if (kind === 'deposit') requireOpenPeriod(a.date);
    return tx(() => {
      const id = randomUUID();
      let entryId: string | null = null;
      if (kind === 'deposit') {
        const pay = db.prepare('SELECT number FROM payments WHERE id = ?').get(sourceId) as Row;
        const inv = db.prepare('SELECT number FROM invoices WHERE id = ?').get(a.invoiceId) as Row;
        const text = `${label('payment', Number(pay.number))} applied to ${label('invoice', Number(inv.number))}`;
        entryId = createSystemEntry({ date: a.date, memo: text, source: 'deposit_application', lines: [
          { accountId: st.depositsAccountId, debit: amount, credit: 0n, memo: text }, { accountId: st.receivablesAccountId, debit: 0n, credit: amount, memo: text }] });
      }
      db.prepare(`INSERT INTO applications(id, kind, source_id, invoice_id, amount, date, status, entry_id, created_by, created_at) VALUES (?,?,?,?,?,?, 'active', ?, ?, ?)`)
        .run(id, kind, sourceId, a.invoiceId, amount, a.date, entryId, actor(), now());
      log('applications', id, 'apply', { kind, sourceId, invoiceId: a.invoiceId, amount: a.amount });
      return kind === 'deposit' ? getPayment(sourceId) : getDoc('credit_memo', sourceId);
    });
  }
  function unapplyProblem(appId: string, date: string): ApiError | null {
    const a = db.prepare('SELECT kind, status, date, source_id FROM applications WHERE id = ?').get(appId) as Row | undefined;
    if (!a) return refuse(404, 'not_found', 'Application not found');
    if (a.kind === 'payment') return refuse(409, 'payment_allocation', 'This part of a payment was allocated when the payment was recorded. Void the payment to undo it.');
    if (a.status !== 'active') return refuse(409, 'already_voided', 'This application was already removed.');
    if (a.kind === 'deposit') {
      if (date < a.date) return refuse(422, 'date_before_document', `This cannot be dated before the application (${a.date}).`);
      if (ctx.isPeriodClosed(date)) return refuse(422, 'period_closed', `Period ${date.slice(0, 7)} is closed. Use a date in an open period.`);
    }
    return null;
  }
  function checkUnapply(appId: string, input: { date?: string } = {}) {
    const p = unapplyProblem(appId, input.date ?? today());
    return p ? { ok: false as const, code: p.code, message: p.message } : { ok: true as const };
  }
  function unapply(appId: string, input: unknown) {
    requirePerm('sales.write');
    const d = validate(voidDocInput, input);
    const date = d.date ?? today();
    const problem = unapplyProblem(appId, date);
    if (problem) throw problem;
    const a = db.prepare('SELECT kind, entry_id, source_id FROM applications WHERE id = ?').get(appId) as Row;
    return tx(() => {
      const voidEntry = a.kind === 'deposit' ? createVoidEntry(a.entry_id, date, 'Unapplied payment balance') : null;
      const s = stamp();
      db.prepare(`UPDATE applications SET status = 'voided', void_entry_id = ?, voided_at = ?, voided_by = ? WHERE id = ?`).run(voidEntry, s.at, s.by, appId);
      log('applications', appId, 'unapply', { reason: d.reason, date });
      return a.kind === 'deposit' ? getPayment(a.source_id) : getDoc('credit_memo', a.source_id);
    });
  }

  // ================================================================= refunds
  function refundProblem(r: { customerId: string; sourceKind: 'payment' | 'credit_memo'; sourceId: string; amount: bigint; date: string }): ApiError | null {
    const src = r.sourceKind === 'payment'
      ? (db.prepare('SELECT p.date, CAST(rm.remainder AS TEXT) AS remainder FROM payments p JOIN payment_remainders rm ON rm.payment_id = p.id WHERE p.id = ? AND p.customer_id = ?').get(r.sourceId, r.customerId) as Row | undefined)
      : (db.prepare('SELECT c.date, CAST(rm.remainder AS TEXT) AS remainder FROM credit_memos c JOIN credit_remainders rm ON rm.credit_memo_id = c.id WHERE c.id = ? AND c.customer_id = ?').get(r.sourceId, r.customerId) as Row | undefined);
    if (!src) return refuse(422, 'validation_failed', 'That payment or credit memo is not posted or belongs to another customer.', [{ path: 'sourceId', message: 'Choose one of this customer\'s credits' }]);
    if (r.amount > big(src.remainder)) return refuse(422, 'amount_too_large', `Only ${cn(src.remainder)} is left to refund.`, [{ path: 'amount', message: `At most ${cn(src.remainder)}` }]);
    if (r.date < src.date) return refuse(422, 'date_before_document', `A refund cannot be dated before what it refunds (${src.date}).`, [{ path: 'date', message: 'Before the date it comes from' }]);
    return null;
  }
  function createRefund(input: unknown) {
    requirePerm('sales.write');
    const st = getSettings();
    const r = validate(refundInput(st.amountDecimals), input);
    const cust = activeCustomer(r.customerId);
    assetAccount(r.accountId, 'accountId', 'The account the money is paid from');
    const amount = parseAmount(r.amount);
    const problem = refundProblem({ customerId: r.customerId, sourceKind: r.sourceKind, sourceId: r.sourceId, amount, date: r.date });
    if (problem) throw problem;
    requireOpenPeriod(r.date);
    return tx(() => {
      const id = randomUUID();
      const number = nextNumber('refunds');
      const text = label('refund', number);
      const entryId = createSystemEntry({
        date: r.date, memo: `${text} · ${cust.name}`, source: 'refund',
        lines: [
          { accountId: r.sourceKind === 'payment' ? st.depositsAccountId : st.receivablesAccountId, debit: amount, credit: 0n, memo: text },
          { accountId: r.accountId, debit: 0n, credit: amount, memo: text },
        ],
      });
      db.prepare(`INSERT INTO refunds(id, number, customer_id, date, source_kind, source_id, amount, account_id, method, reference, memo, status, entry_id, created_by, created_at)
                  VALUES (?,?,?,?,?,?,?,?,?,?,?, 'posted', ?, ?, ?)`).run(id, number, r.customerId, r.date, r.sourceKind, r.sourceId, amount, r.accountId, r.method, r.reference, r.memo, entryId, actor(), now());
      log('refunds', id, 'create', { number, amount: r.amount });
      return r.sourceKind === 'payment' ? getPayment(r.sourceId) : getDoc('credit_memo', r.sourceId);
    });
  }

  // ================================================================= write-offs
  function writeOffProblem(invoiceId: string, amount: bigint, date: string): ApiError | null {
    const inv = db.prepare('SELECT CAST(b.balance AS TEXT) AS balance, i.issue_date FROM invoice_balances b JOIN invoices i ON i.id = b.invoice_id WHERE b.invoice_id = ?').get(invoiceId) as Row | undefined;
    if (!inv) return refuse(422, 'invoice_not_open', 'Only a posted invoice can be written off.');
    if (amount > big(inv.balance)) return refuse(422, 'amount_too_large', `The invoice only owes ${cn(inv.balance)}.`, [{ path: 'amount', message: `At most ${cn(inv.balance)}` }]);
    if (date < inv.issue_date) return refuse(422, 'date_before_document', `A write-off cannot be dated before the invoice (${inv.issue_date}).`, [{ path: 'date', message: 'Before the invoice date' }]);
    return null;
  }
  /** Write-off of an uncollectible balance: against the allowance for doubtful accounts when there is one (the expense was recorded when the allowance was set up),
   *  otherwise directly to bad debt expense. */
  function writeOffInvoice(invoiceId: string, input: unknown) {
    requirePerm('sales.write');
    const st = getSettings();
    const w = validate(writeOffInput(st.amountDecimals), input);
    const amount = parseAmount(w.amount);
    const problem = writeOffProblem(invoiceId, amount, w.date);
    if (problem) throw problem;
    requireOpenPeriod(w.date);
    const inv = db.prepare('SELECT number FROM invoices WHERE id = ?').get(invoiceId) as Row;
    return tx(() => {
      const id = randomUUID();
      const number = nextNumber('write_offs');
      const text = `${label('write_off', number)} · ${label('invoice', Number(inv.number))}`;
      const entryId = createSystemEntry({ date: w.date, memo: text, source: 'write_off', lines: [
        { accountId: st.allowanceAccountId || st.badDebtAccountId, debit: amount, credit: 0n, memo: text }, { accountId: st.receivablesAccountId, debit: 0n, credit: amount, memo: text }] });
      db.prepare(`INSERT INTO write_offs(id, number, invoice_id, date, amount, reason, status, entry_id, created_by, created_at) VALUES (?,?,?,?,?,?, 'posted', ?, ?, ?)`)
        .run(id, number, invoiceId, w.date, amount, w.reason, entryId, actor(), now());
      log('write_offs', id, 'create', { number, amount: w.amount });
      return getDoc('invoice', invoiceId);
    });
  }

  // ================================================================= aging
  /** Every invoice with something still owed on a day, with what is owed. Shared by the aging report and the customer statements, so the two cannot disagree. */
  function openInvoiceRows(at: string, past: boolean): Row[] {
    // "not voided by then": never voided, or voided by an entry dated after the as-of date
    const live = (a: string) => `(${a}.void_entry_id IS NULL OR (SELECT e.date FROM journal_entries e WHERE e.id = ${a}.void_entry_id) > @d)`;
    return (past
      ? db.prepare(`SELECT id, number, customer_id, name, issue_date, due_date, CAST(total AS TEXT) AS total, CAST(balance AS TEXT) AS balance FROM (
          SELECT i.id, i.number, i.customer_id, c.name, i.issue_date, i.due_date, i.total, i.total
            - COALESCE((SELECT SUM(a.amount) FROM applications a WHERE a.invoice_id = i.id AND a.date <= @d AND (a.status = 'active' OR ${live('a')})
                AND (a.kind <> 'payment' OR EXISTS (SELECT 1 FROM payments p WHERE p.id = a.source_id AND p.status IN ('posted','voided') AND p.date <= @d AND ${live('p')}))), 0)
            - COALESCE((SELECT SUM(w.amount) FROM write_offs w WHERE w.invoice_id = i.id AND w.date <= @d AND ${live('w')}), 0) AS balance
          FROM invoices i JOIN customers c ON c.id = i.customer_id
          WHERE i.status IN ('posted','voided') AND i.issue_date <= @d AND ${live('i')}) WHERE balance > 0`).all({ d: at } as any)
      : db.prepare('SELECT i.id, i.number, i.customer_id, c.name, i.issue_date, i.due_date, CAST(i.total AS TEXT) AS total, CAST(b.balance AS TEXT) AS balance FROM invoices i JOIN invoice_balances b ON b.invoice_id = i.id JOIN customers c ON c.id = i.customer_id WHERE b.balance > 0').all()) as Row[];
  }

  /** Who owes what, by how late. As of today, or as of an earlier date (what the books said on that day: documents dated after it do not
   *  exist yet, and a void counts only from the date of its own entry). The totals tie to the ledger on that date, and the report shows the proof. */
  function arAging(asOfDate?: string, basis?: unknown) {
    accrualOnly(basis, 'receivables aging');
    if (asOfDate && !isoDate.safeParse(asOfDate).success) throw refuse(422, 'validation_failed', 'Invalid date', [{ path: 'asOf', message: 'Use a real date written YYYY-MM-DD' }]);
    const t = today();
    const at = asOfDate && asOfDate < t ? asOfDate : t;
    const past = at !== t;
    const buckets = ['current', 'days1to30', 'days31to60', 'days61to90', 'over90'] as const;
    type B = (typeof buckets)[number];
    const zero = () => Object.fromEntries(buckets.map((b) => [b, 0n])) as Record<B, bigint>;
    const rows = new Map<string, { customerId: string; customerName: string; b: Record<B, bigint> }>();
    // "not voided by then": never voided, or voided by an entry dated after the as-of date
    const live = (a: string) => `(${a}.void_entry_id IS NULL OR (SELECT e.date FROM journal_entries e WHERE e.id = ${a}.void_entry_id) > @d)`;
    const invoiceRows = openInvoiceRows(at, past);
    let overdueCount = 0; // documents past their due date on the as-of date
    for (const r of invoiceRows) {
      if (daysBetween(r.due_date, at) > 0) overdueCount++;
      const late = daysBetween(r.due_date, at);
      const k: B = late <= 0 ? 'current' : late <= 30 ? 'days1to30' : late <= 60 ? 'days31to60' : late <= 90 ? 'days61to90' : 'over90';
      const row = rows.get(r.customer_id) ?? { customerId: r.customer_id, customerName: r.name, b: zero() };
      row.b[k] += big(r.balance);
      rows.set(r.customer_id, row);
    }
    const credits = new Map<string, bigint>();
    const creditRows = (past
      ? db.prepare(`SELECT customer_id, CAST(SUM(remainder) AS TEXT) AS v FROM (
          SELECT c.customer_id, c.total
            - COALESCE((SELECT SUM(a.amount) FROM applications a WHERE a.source_id = c.id AND a.kind = 'credit_memo' AND a.date <= @d AND (a.status = 'active' OR ${live('a')})), 0)
            - COALESCE((SELECT SUM(r.amount) FROM refunds r WHERE r.source_kind = 'credit_memo' AND r.source_id = c.id AND r.date <= @d AND ${live('r')}), 0) AS remainder
          FROM credit_memos c WHERE c.status IN ('posted','voided') AND c.date <= @d AND ${live('c')}) WHERE remainder > 0 GROUP BY customer_id`).all({ d: at } as any)
      : db.prepare('SELECT customer_id, CAST(SUM(remainder) AS TEXT) AS v FROM credit_remainders WHERE remainder > 0 GROUP BY customer_id').all()) as Row[];
    for (const r of creditRows) credits.set(r.customer_id, big(r.v));
    const unapplied = new Map<string, bigint>();
    const unappliedRows = (past
      ? db.prepare(`SELECT customer_id, CAST(SUM(remainder) AS TEXT) AS v FROM (
          SELECT p.customer_id, p.amount
            - COALESCE((SELECT SUM(a.amount) FROM applications a WHERE a.source_id = p.id AND a.kind IN ('payment','deposit') AND a.date <= @d AND (a.status = 'active' OR ${live('a')})), 0)
            - COALESCE((SELECT SUM(r.amount) FROM refunds r WHERE r.source_kind = 'payment' AND r.source_id = p.id AND r.date <= @d AND ${live('r')}), 0) AS remainder
          FROM payments p WHERE p.status IN ('posted','voided') AND p.date <= @d AND ${live('p')}) WHERE remainder > 0 GROUP BY customer_id`).all({ d: at } as any)
      : db.prepare('SELECT customer_id, CAST(SUM(remainder) AS TEXT) AS v FROM payment_remainders WHERE remainder > 0 GROUP BY customer_id').all()) as Row[];
    for (const r of unappliedRows) unapplied.set(r.customer_id, big(r.v));
    for (const [cid, v] of [...credits, ...unapplied]) {
      if (!rows.has(cid)) rows.set(cid, { customerId: cid, customerName: (db.prepare('SELECT name FROM customers WHERE id = ?').get(cid) as Row).name, b: zero() });
      void v;
    }
    const out = [...rows.values()].sort((a, b) => a.customerName.localeCompare(b.customerName)).map((r) => {
      const owed = buckets.reduce((a, k) => a + r.b[k], 0n);
      return { customerId: r.customerId, customerName: r.customerName, ...Object.fromEntries(buckets.map((k) => [k, toCanonical(r.b[k])])) as Record<B, string>,
        owed: toCanonical(owed), creditMemoCredit: toCanonical(credits.get(r.customerId) ?? 0n), unappliedPayments: toCanonical(unapplied.get(r.customerId) ?? 0n) };
    });
    const sum = (k: string) => out.reduce((a, r) => a + parseAmount((r as any)[k]), 0n);
    const invoicesTotal = sum('owed');
    const creditTotal = sum('creditMemoCredit');
    const st = getSettings();
    const gl = (acct: string, debitNormal: boolean) => {
      const x = db.prepare("SELECT CAST(COALESCE(SUM(l.debit),0) AS TEXT) AS d, CAST(COALESCE(SUM(l.credit),0) AS TEXT) AS c FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id AND e.status = 'posted' WHERE l.account_id = ? AND e.date <= ?").get(acct, past ? at : '9999-12-31') as Row;
      return debitNormal ? big(x.d) - big(x.c) : big(x.c) - big(x.d);
    };
    const arLedger = gl(st.receivablesAccountId, true);
    const depLedger = gl(st.depositsAccountId, false);
    return {
      asOf: at, overdueCount, customers: out, totals: { ...Object.fromEntries(buckets.map((k) => [k, toCanonical(sum(k))])) as Record<B, string>, owed: toCanonical(invoicesTotal), creditMemoCredit: toCanonical(creditTotal), unappliedPayments: toCanonical(sum('unappliedPayments')) },
      reconciliation: {
        invoicesTotal: toCanonical(invoicesTotal), creditMemoCredit: toCanonical(creditTotal), receivablesLedger: toCanonical(arLedger),
        receivablesAgrees: invoicesTotal - creditTotal === arLedger, unappliedPayments: toCanonical(sum('unappliedPayments')),
        depositsLedger: toCanonical(depLedger), depositsAgree: sum('unappliedPayments') === depLedger,
      },
    };
  }

  // ================================================================= customer statements
  /** What one customer owes on a day, invoice by invoice. The invoices come from the same rows as the aging report and the totals from the aging
   *  report's own customer line, so a statement can never disagree with it. Credit memos not yet used and payments not yet applied come off the
   *  total. A statement is as of today or an earlier day. */
  function customerStatement(customerId: string, asOfDate?: string) {
    const c = requireCustomer(customerId);
    const ag = arAging(asOfDate);
    const at = ag.asOf;
    const past = at !== today();
    const line = ag.customers.find((x) => x.customerId === customerId);
    const zero = '0';
    const items = openInvoiceRows(at, past).filter((r) => r.customer_id === customerId)
      .sort((a, b) => String(a.issue_date).localeCompare(String(b.issue_date)) || Number(a.number) - Number(b.number))
      .map((r) => ({ invoiceId: r.id as string, label: label('invoice', Number(r.number)), issueDate: r.issue_date as string, dueDate: r.due_date as string, total: toCanonical(big(r.total)), balance: toCanonical(big(r.balance)), daysLate: Math.max(0, daysBetween(r.due_date, at)) }));
    const owed = parseAmount(line?.owed ?? zero), credit = parseAmount(line?.creditMemoCredit ?? zero), unapplied = parseAmount(line?.unappliedPayments ?? zero);
    const itemsTotal = items.reduce((a, r) => a + parseAmount(r.balance), 0n);
    return {
      asOf: at,
      customer: { id: c.id as string, name: c.name as string, address: c.address as string, email: c.email as string, taxId: c.tax_id as string },
      items,
      buckets: { current: line?.current ?? zero, days1to30: line?.days1to30 ?? zero, days31to60: line?.days31to60 ?? zero, days61to90: line?.days61to90 ?? zero, over90: line?.over90 ?? zero },
      owed: toCanonical(owed), creditMemoCredit: toCanonical(credit), unappliedPayments: toCanonical(unapplied),
      amountDue: toCanonical(owed - credit - unapplied),
      agrees: itemsTotal === owed,
    };
  }

  function customerStatementPdfData(customerId: string, asOfDate?: string) {
    const st = getSettings() as SalesSettings & { numberFormat: 'us' | 'eu' | 'plain'; dateFormat: string; name: string; currency: string };
    return {
      company: { name: st.name, currency: st.currency },
      statement: customerStatement(customerId, asOfDate),
      format: { amountDecimals: st.amountDecimals, unitDecimals: st.unitDecimals, numberFormat: st.numberFormat, dateFormat: st.dateFormat },
    };
  }

  // ================================================================= health checks
  function addChecks(add: (id: string, name: string, ok: boolean, detail: string) => void) {
    const st = getSettings();
    const agg = arAging();
    add('ar_ledger', 'Accounts receivable in the ledger equals what customers owe, less unapplied credit memos', agg.reconciliation.receivablesAgrees,
      `Invoices ${agg.reconciliation.invoicesTotal}, credit memos ${agg.reconciliation.creditMemoCredit}, ledger ${agg.reconciliation.receivablesLedger}`);
    add('deposits_ledger', 'Customer deposits in the ledger equal unapplied payments', agg.reconciliation.depositsAgree,
      `Unapplied payments ${agg.reconciliation.unappliedPayments}, ledger ${agg.reconciliation.depositsLedger}`);

    const gaps: string[] = [];
    for (const t of ['invoices', 'credit_memos', 'payments', 'refunds', 'write_offs']) {
      const r = db.prepare(`SELECT COUNT(number) AS n, MIN(number) AS lo, MAX(number) AS hi FROM ${t} WHERE number IS NOT NULL`).get() as Row;
      if (Number(r.n) > 0 && (Number(r.lo) !== 1 || Number(r.hi) !== Number(r.n))) gaps.push(`${t} (${r.n} numbered, ${r.lo} to ${r.hi})`);
    }
    add('doc_numbers', 'Invoice, credit memo, payment, refund and write-off numbers have no gaps', gaps.length === 0, gaps.length ? `Gaps in: ${gaps.join(', ')}` : 'All sequences are complete');

    const wrongEntries = Number((db.prepare(
      `SELECT (SELECT COUNT(*) FROM invoices x JOIN journal_entries e ON e.id = x.entry_id WHERE e.source <> 'invoice')
            + (SELECT COUNT(*) FROM credit_memos x JOIN journal_entries e ON e.id = x.entry_id WHERE e.source <> 'credit_memo')
            + (SELECT COUNT(*) FROM payments x JOIN journal_entries e ON e.id = x.entry_id WHERE e.source <> 'payment')
            + (SELECT COUNT(*) FROM refunds x JOIN journal_entries e ON e.id = x.entry_id WHERE e.source <> 'refund')
            + (SELECT COUNT(*) FROM write_offs x JOIN journal_entries e ON e.id = x.entry_id WHERE e.source <> 'write_off')
            + (SELECT COUNT(*) FROM applications x JOIN journal_entries e ON e.id = x.entry_id WHERE e.source <> 'deposit_application') AS n`).get() as Row).n);
    const orphanEntries = db.prepare(
      `SELECT e.number FROM journal_entries e WHERE e.status = 'posted' AND e.reversal_of IS NULL AND e.source IN ('invoice','payment','credit_memo','deposit_application','refund','write_off') AND
        (SELECT COUNT(*) FROM invoices WHERE entry_id = e.id) + (SELECT COUNT(*) FROM credit_memos WHERE entry_id = e.id) + (SELECT COUNT(*) FROM payments WHERE entry_id = e.id)
        + (SELECT COUNT(*) FROM refunds WHERE entry_id = e.id) + (SELECT COUNT(*) FROM write_offs WHERE entry_id = e.id) + (SELECT COUNT(*) FROM applications WHERE entry_id = e.id) <> 1`).all() as Row[];
    const orphanVoids = db.prepare(
      `SELECT e.number FROM journal_entries e WHERE e.status = 'posted' AND e.source = 'void' AND
        (SELECT COUNT(*) FROM invoices WHERE void_entry_id = e.id) + (SELECT COUNT(*) FROM credit_memos WHERE void_entry_id = e.id) + (SELECT COUNT(*) FROM payments WHERE void_entry_id = e.id)
        + (SELECT COUNT(*) FROM refunds WHERE void_entry_id = e.id) + (SELECT COUNT(*) FROM write_offs WHERE void_entry_id = e.id) + (SELECT COUNT(*) FROM applications WHERE void_entry_id = e.id)
        + (SELECT COUNT(*) FROM bills WHERE void_entry_id = e.id) + (SELECT COUNT(*) FROM vendor_credits WHERE void_entry_id = e.id) + (SELECT COUNT(*) FROM bill_payments WHERE void_entry_id = e.id)
        + (SELECT COUNT(*) FROM vendor_refunds WHERE void_entry_id = e.id) + (SELECT COUNT(*) FROM bill_write_offs WHERE void_entry_id = e.id) + (SELECT COUNT(*) FROM bill_applications WHERE void_entry_id = e.id)
        + (SELECT COUNT(*) FROM control_clearings WHERE void_entry_id = e.id) <> 1`).all() as Row[];
    const control = db.prepare(
      `SELECT DISTINCT e.number FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
       WHERE e.status = 'posted' AND l.account_id IN (?, ?) AND e.source NOT IN ('void','invoice','payment','credit_memo','deposit_application','refund','write_off','control_clearing')
         AND NOT (e.source IN ('manual','reversal') AND NOT EXISTS (SELECT 1 FROM journal_lines l2 WHERE l2.entry_id = e.id AND l2.account_id IN (?, ?)
           AND NOT EXISTS (SELECT 1 FROM control_clearing_lines x JOIN control_clearings c ON c.id = x.clearing_id AND c.status = 'posted' WHERE x.line_id = l2.id)
           AND NOT EXISTS (SELECT 1 FROM control_clearings c WHERE c.status = 'posted' AND c.mode = 'residual' AND c.side = 'receivable' AND c.date >= e.date AND l2.account_id = ?)))`).all(st.receivablesAccountId, st.depositsAccountId, st.receivablesAccountId, st.depositsAccountId, st.receivablesAccountId) as Row[];
    const probs = [wrongEntries > 0 ? `${wrongEntries} document(s) point at an entry of the wrong kind` : '', orphanEntries.length ? `entries without exactly one document: ${orphanEntries.map((r) => r.number).join(', ')}` : '',
      orphanVoids.length ? `void entries without exactly one document: ${orphanVoids.map((r) => r.number).join(', ')}` : '', control.length ? `other entries touch receivables or deposits: ${control.map((r) => r.number).join(', ')}` : ''].filter(Boolean);
    add('doc_entries', 'Every document and its journal entry belong together, and only documents touch receivables and deposits', probs.length === 0, probs.length ? probs.join('; ') : 'Documents and entries match one to one');

    const bad: string[] = [];
    for (const kind of ['invoice', 'credit_memo'] as DocKind[]) {
      const c = docOf(kind);
      for (const h of db.prepare(`SELECT ${DOC_COLS[kind]} FROM ${c.table} WHERE status IN ('posted','voided')`).all() as Row[]) {
        const text = label(kind, Number(h.number));
        const { same } = recompute(kind, h.id, h);
        if (!same) { bad.push(`${text}: amounts do not match its lines`); continue; }
        const want = new Map<string, bigint>();
        for (const l of expectedEntryLines(kind, h.id, big(h.total))) want.set(`${l.accountId}|${l.debit > 0n ? 'd' : 'c'}`, (want.get(`${l.accountId}|${l.debit > 0n ? 'd' : 'c'}`) ?? 0n) + (l.debit > 0n ? l.debit : l.credit));
        const got = new Map<string, bigint>();
        for (const l of db.prepare('SELECT account_id, CAST(debit AS TEXT) AS d, CAST(credit AS TEXT) AS c FROM journal_lines WHERE entry_id = ?').all(h.entry_id) as Row[]) {
          const k = `${l.account_id}|${big(l.d) > 0n ? 'd' : 'c'}`;
          got.set(k, (got.get(k) ?? 0n) + (big(l.d) > 0n ? big(l.d) : big(l.c)));
        }
        if (want.size !== got.size || [...want].some(([k, v]) => got.get(k) !== v)) bad.push(`${text}: its journal entry does not match its lines`);
      }
    }
    add('doc_math', 'Every invoice and credit memo adds up from its lines, and its journal entry matches', bad.length === 0, bad.length ? bad.slice(0, 5).join('; ') : 'All documents recompute exactly');

    const neg = Number((db.prepare('SELECT (SELECT COUNT(*) FROM invoice_balances WHERE balance < 0) + (SELECT COUNT(*) FROM payment_remainders WHERE remainder < 0) + (SELECT COUNT(*) FROM credit_remainders WHERE remainder < 0) AS n').get() as Row).n);
    add('balances_sane', 'No invoice, payment or credit memo has been over-applied', neg === 0, neg ? `${neg} over-applied document(s)` : 'No negative balances');
  }

  // precise types for the two kinds of document, so callers get the right fields
  type DocDetail = ReturnType<typeof getDoc>;
  type InvoiceDetail = Extract<DocDetail, { dueDate: string }>;
  type CreditMemoDetail = Extract<DocDetail, { remainder: string }>;
  type DocListItem = ReturnType<typeof docDto>;
  type InvoiceItem = Extract<DocListItem, { dueDate: string }>;
  type CreditMemoItem = Extract<DocListItem, { remainder: string }>;
  const inv = (x: DocDetail) => x as InvoiceDetail;
  const cm = (x: DocDetail) => x as CreditMemoDetail;

  /** Everything the invoice PDF shows, gathered in one place. */
  function invoicePdfData(id: string) {
    const i = inv(getDoc('invoice', id));
    const c = requireCustomer(i.customerId);
    const st = getSettings() as SalesSettings & { numberFormat: 'us' | 'eu' | 'plain'; dateFormat: string; name: string; currency: string };
    return {
      company: { name: st.name, currency: st.currency },
      customer: { name: c.name as string, address: c.address as string, email: c.email as string, taxId: c.tax_id as string },
      invoice: {
        label: i.label, status: i.status, issueDate: i.issueDate, dueDate: i.dueDate, reference: i.reference, memo: i.memo, pricesIncludeTax: i.pricesIncludeTax,
        subtotal: i.subtotal, taxTotal: i.taxTotal, total: i.total, applied: i.applied, writtenOff: i.writtenOff, balance: i.balance,
        lines: i.lines.map((l) => ({ description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, discountPercent: l.discountPercent, taxName: l.taxName, taxPercent: l.taxPercent, net: l.net, tax: l.tax })),
      },
      format: { amountDecimals: st.amountDecimals, unitDecimals: st.unitDecimals, numberFormat: st.numberFormat, dateFormat: st.dateFormat },
    };
  }

  const api = {
    invoicePdfData,
    // customers
    listCustomers, getCustomer, createCustomer, updateCustomer, setCustomerArchived, deleteCustomer, customerArchiveProblem,
    // tax
    listTaxRates, createTaxRate, updateTaxRate, setTaxRateArchived, deleteTaxRate,
    // invoices
    previewInvoice: (input: unknown) => previewDocument('invoice', input),
    createInvoiceDraft: (input: unknown) => inv(writeDraft('invoice', null, input)),
    updateInvoiceDraft: (id: string, input: unknown) => inv(writeDraft('invoice', id, input)),
    deleteInvoiceDraft: (id: string) => deleteDraftDoc('invoice', id),
    postInvoice: (id: string) => inv(postDoc('invoice', id)),
    getInvoice: (id: string) => inv(getDoc('invoice', id)),
    listInvoices: (q?: { status?: string; customerId?: string }) => listDocs('invoice', q) as InvoiceItem[],
    // credit memos
    previewCreditMemo: (input: unknown) => previewDocument('credit_memo', input),
    createCreditMemoDraft: (input: unknown) => cm(writeDraft('credit_memo', null, input)),
    updateCreditMemoDraft: (id: string, input: unknown) => cm(writeDraft('credit_memo', id, input)),
    deleteCreditMemoDraft: (id: string) => deleteDraftDoc('credit_memo', id),
    postCreditMemo: (id: string) => cm(postDoc('credit_memo', id)),
    getCreditMemo: (id: string) => cm(getDoc('credit_memo', id)),
    listCreditMemos: (q?: { status?: string; customerId?: string }) => listDocs('credit_memo', q) as CreditMemoItem[],
    // payments, applications, refunds, write-offs
    previewPayment, suggestAllocations, recordPayment, getPayment, listPayments,
    applyOptions, applyCredit, checkUnapply, unapply, createRefund, writeOffInvoice,
    checkVoid, voidDocument,
    customerCredits, openInvoices,
    arAging, customerStatement, customerStatementPdfData,
  };
  return { api, addChecks };
}
