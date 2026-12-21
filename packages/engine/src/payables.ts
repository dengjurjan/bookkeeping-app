// Payables: vendors, bills, vendor credits, bill payments, applications and vendor refunds.
// It follows the same principles as sales.ts (see PLAN.md section 12): the engine computes every amount, every action
// pre-checks in plain language what the database would refuse, and a posted document never changes - it can only be voided.
//
// Purchases differ from sales in three ways:
//  - the vendor's own bill number (vendor_ref) is kept, and the same one cannot be entered twice
//  - lines post to expense or asset accounts (equipment, prepaid expenses, inventory), never to a controlled account
//  - there is no tax on bills in this version: tax paid on a purchase is part of what the line cost
import { accrualOnly } from './basis.ts';
import { randomUUID } from 'node:crypto';
import type { ZodType } from 'zod';
import type { Db } from './db.ts';
import { ApiError } from './errors.ts';
import { chartWidth, scaleStart } from './codes.ts';
import {
  addDays, applyBillInput, billInput, billPaymentInput, computeDocument, customerInput, daysBetween, formatDocNumber, isoDate, parseAmount, toCanonical,
  billWriteOffSettingsInput, vendorCreditInput, vendorRefundInput, voidDocInput, writeOffInput,
} from '../../shared/src/index.ts';

type Row = Record<string, any>;
type Issue = { path: string; message: string };
type SysLine = { accountId: string; debit: bigint; credit: bigint; memo?: string };

export type PayablesSettings = {
  amountDecimals: number; unitDecimals: number; receivablesAccountId: string; depositsAccountId: string; payablesAccountId: string; prepaymentsAccountId: string;
  billPrefix: string; billPaymentPrefix: string; vendorCreditPrefix: string; vendorRefundPrefix: string; billWriteoffPrefix: string; billWriteoffAccountId: string;
};
export type PayablesCtx = {
  db: Db;
  tx: <T>(fn: () => T) => T;
  validate: <T>(schema: ZodType<T>, input: unknown) => T;
  log: (table: string, recordId: string, action: string, detail: unknown, asUser?: string) => void;
  actor: () => string;
  requirePerm: (p: 'read' | 'settings.manage' | 'sales.write') => void;
  now: () => string;
  today: () => string;
  getSettings: () => PayablesSettings;
  createSystemEntry: (p: { date: string; memo: string; source: string; lines: SysLine[]; reversalOf?: string }) => string;
  createVoidEntry: (origEntryId: string, date: string, memo: string) => string;
  requireOpenPeriod: (date: string) => void;
  createAccount: (i: unknown) => { id: string };
  isPeriodClosed: (date: string) => boolean;
};

const big = (v: unknown) => BigInt(String(v ?? 0));
const cn = (v: unknown) => toCanonical(big(v));
const refuse = (status: number, code: string, message: string, issues?: Issue[]) => new ApiError(status, code, message, issues);

const DOC = {
  bill: { table: 'bills', lines: 'bill_lines', fk: 'bill_id', source: 'bill', dateCol: 'bill_date', label: 'bill', apSide: 'credit' },
  vendor_credit: { table: 'vendor_credits', lines: 'vendor_credit_lines', fk: 'vendor_credit_id', source: 'vendor_credit', dateCol: 'date', label: 'vendor credit', apSide: 'debit' },
} as const;
type DocKind = keyof typeof DOC;

const VOIDABLE = {
  bill: { table: 'bills', dateCol: 'bill_date', label: 'bill' },
  vendor_credit: { table: 'vendor_credits', dateCol: 'date', label: 'vendor credit' },
  bill_payment: { table: 'bill_payments', dateCol: 'date', label: 'payment' },
  vendor_refund: { table: 'vendor_refunds', dateCol: 'date', label: 'refund' },
  bill_write_off: { table: 'bill_write_offs', dateCol: 'date', label: 'write-off' },
} as const;

/** A document kind is looked up in fixed tables whose values become table names in SQL, so only the tables' own keys are accepted (not "constructor" or "__proto__"). */
const docOf = (kind: string) => { if (!Object.hasOwn(DOC, kind)) throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'kind', message: 'That is not a kind of document' }]); return DOC[kind as DocKind]; };
const voidableOf = (kind: string) => { if (!Object.hasOwn(VOIDABLE, kind)) throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'kind', message: 'That cannot be voided' }]); return VOIDABLE[kind as keyof typeof VOIDABLE]; };

export type PurchaseVoidKind = keyof typeof VOIDABLE;

const MONEY = (c: string) => `CAST(${c} AS TEXT) AS ${c}`;
const DOC_COLS: Record<DocKind, string> = {
  bill: `id, number, vendor_id, bill_date, due_date, vendor_ref, memo, status, amount_decimals, ${MONEY('total')}, entry_id, void_entry_id, created_at, posted_at, voided_at, void_reason`,
  vendor_credit: `id, number, vendor_id, date, related_bill_id, vendor_ref, memo, status, amount_decimals, ${MONEY('total')}, entry_id, void_entry_id, created_at, posted_at, voided_at, void_reason`,
};

export function createPayables(ctx: PayablesCtx) {
  const { db, tx, validate, log, actor, requirePerm, now, today, getSettings, createSystemEntry, createVoidEntry, requireOpenPeriod } = ctx;
  type What = 'bill' | 'vendor_credit' | 'bill_payment' | 'vendor_refund' | 'bill_write_off';
  const prefixOf = (st: PayablesSettings, what: What) => ({ bill: st.billPrefix, vendor_credit: st.vendorCreditPrefix, bill_payment: st.billPaymentPrefix, vendor_refund: st.vendorRefundPrefix, bill_write_off: st.billWriteoffPrefix })[what];
  const label = (what: What, n: number | null) => formatDocNumber(prefixOf(getSettings(), what), n);
  const nextNumber = (table: string) => Number((db.prepare(`SELECT COALESCE(MAX(number), 0) + 1 AS n FROM ${table}`).get() as Row).n);
  const stamp = () => ({ at: now(), by: actor() });

  // ================================================================= vendors
  const vendorDto = (r: Row) => ({
    id: r.id as string, name: r.name as string, email: r.email as string, phone: r.phone as string, address: r.address as string,
    taxId: r.tax_id as string, termsDays: Number(r.terms_days), notes: r.notes as string, archived: r.archived === 1, createdAt: r.created_at as string,
  });
  const VENDOR_SQL = `SELECT v.*,
    CAST(COALESCE((SELECT SUM(balance) FROM bill_balances WHERE vendor_id = v.id), 0) AS TEXT) AS owed,
    CAST(COALESCE((SELECT SUM(remainder) FROM vendor_credit_remainders WHERE vendor_id = v.id), 0) AS TEXT) AS vendor_credit_credit,
    CAST(COALESCE((SELECT SUM(remainder) FROM bill_payment_remainders WHERE vendor_id = v.id), 0) AS TEXT) AS prepayments,
    EXISTS (SELECT 1 FROM bills WHERE vendor_id = v.id) OR EXISTS (SELECT 1 FROM vendor_credits WHERE vendor_id = v.id)
      OR EXISTS (SELECT 1 FROM bill_payments WHERE vendor_id = v.id) AS has_documents FROM vendors v`;
  const vendorWithBalances = (r: Row) => ({ ...vendorDto(r), owed: cn(r.owed), vendorCreditCredit: cn(r.vendor_credit_credit), prepayments: cn(r.prepayments), hasDocuments: Number(r.has_documents) === 1 });
  function requireVendor(id: string): Row {
    const r = db.prepare('SELECT * FROM vendors WHERE id = ?').get(id) as Row | undefined;
    if (!r) throw refuse(404, 'not_found', 'Vendor not found');
    return r;
  }
  function activeVendor(id: string, path = 'vendorId'): Row {
    const r = db.prepare('SELECT * FROM vendors WHERE id = ?').get(id) as Row | undefined;
    if (!r) throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path, message: 'Choose a vendor' }]);
    if (r.archived === 1) throw refuse(422, 'vendor_archived', `${r.name} is archived. Restore the vendor first.`, [{ path, message: 'This vendor is archived' }]);
    return r;
  }
  const listVendors = () => (db.prepare(`${VENDOR_SQL} ORDER BY lower(v.name)`).all() as Row[]).map(vendorWithBalances);
  function getVendor(id: string) {
    requireVendor(id);
    return { ...vendorWithBalances(db.prepare(`${VENDOR_SQL} WHERE v.id = ?`).get(id) as Row), openBills: openBills(id), credits: vendorCredits(id) };
  }
  function createVendor(input: unknown) {
    requirePerm('sales.write');
    const c = validate(customerInput, input);
    if (db.prepare('SELECT 1 FROM vendors WHERE lower(name) = lower(?)').get(c.name)) throw refuse(409, 'duplicate_name', `A vendor named ${c.name} already exists`);
    return tx(() => {
      const id = randomUUID();
      db.prepare('INSERT INTO vendors(id, name, email, phone, address, tax_id, terms_days, notes, created_at, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(id, c.name, c.email, c.phone, c.address, c.taxId, c.termsDays, c.notes, now(), actor());
      log('vendors', id, 'create', { name: c.name });
      return getVendor(id);
    });
  }
  function updateVendor(id: string, input: unknown) {
    requirePerm('sales.write');
    const before = requireVendor(id);
    const c = validate(customerInput, input);
    if (db.prepare('SELECT 1 FROM vendors WHERE lower(name) = lower(?) AND id <> ?').get(c.name, id)) throw refuse(409, 'duplicate_name', `A vendor named ${c.name} already exists`);
    return tx(() => {
      db.prepare('UPDATE vendors SET name=?, email=?, phone=?, address=?, tax_id=?, terms_days=?, notes=? WHERE id=?').run(c.name, c.email, c.phone, c.address, c.taxId, c.termsDays, c.notes, id);
      log('vendors', id, 'update', { before: vendorDto(before), after: c });
      return getVendor(id);
    });
  }
  function vendorArchiveProblem(id: string): string | null {
    const v = requireVendor(id);
    const owed = big((db.prepare('SELECT COALESCE(SUM(balance),0) AS v FROM bill_balances WHERE vendor_id = ?').get(id) as Row).v);
    const credit = big((db.prepare('SELECT COALESCE(SUM(remainder),0) AS v FROM vendor_credit_remainders WHERE vendor_id = ?').get(id) as Row).v)
      + big((db.prepare('SELECT COALESCE(SUM(remainder),0) AS v FROM bill_payment_remainders WHERE vendor_id = ?').get(id) as Row).v);
    const drafts = Number((db.prepare("SELECT (SELECT COUNT(*) FROM bills WHERE vendor_id = ? AND status = 'draft') + (SELECT COUNT(*) FROM vendor_credits WHERE vendor_id = ? AND status = 'draft') AS n").get(id, id) as Row).n);
    if (owed > 0n) return `You still owe ${v.name} ${toCanonical(owed)}. Pay it first.`;
    if (credit > 0n) return `${v.name} holds ${toCanonical(credit)} of credit for you. Apply or get a refund for it first.`;
    if (drafts > 0) return `${v.name} has ${drafts} draft document(s). Post or delete them first.`;
    return null;
  }
  function setVendorArchived(id: string, archived: boolean) {
    requirePerm('sales.write');
    const v = requireVendor(id);
    if ((v.archived === 1) === archived) return getVendor(id);
    if (archived) { const p = vendorArchiveProblem(id); if (p) throw refuse(409, 'vendor_not_clear', p); }
    return tx(() => {
      db.prepare('UPDATE vendors SET archived = ? WHERE id = ?').run(archived ? 1 : 0, id);
      log('vendors', id, archived ? 'archive' : 'unarchive', {});
      return getVendor(id);
    });
  }
  function deleteVendor(id: string) {
    requirePerm('sales.write');
    const v = requireVendor(id);
    const used = db.prepare('SELECT (SELECT COUNT(*) FROM bills WHERE vendor_id = @i) + (SELECT COUNT(*) FROM vendor_credits WHERE vendor_id = @i) + (SELECT COUNT(*) FROM bill_payments WHERE vendor_id = @i) + (SELECT COUNT(*) FROM vendor_refunds WHERE vendor_id = @i) AS n').get({ i: id } as any) as Row;
    if (Number(used.n) > 0) throw refuse(409, 'has_history', `${v.name} has documents. Archive the vendor instead of deleting.`);
    tx(() => { db.prepare('DELETE FROM vendors WHERE id = ?').run(id); log('vendors', id, 'delete', { name: v.name }); });
    return { deleted: true };
  }

  // ================================================================= bill and vendor credit drafts
  type LineIn = { description: string; quantity: string; unitPrice: string; accountId: string };
  type Header = { vendorId: string; date: string; dueDate?: string; relatedBillId?: string | null; vendorRef: string; memo: string };

  /** Typed lines to exact amounts, through the shared document math (no tax on purchases). */
  function buildLines(inputs: LineIn[], st: PayablesSettings) {
    const issues: Issue[] = [];
    const prepared = inputs.map((l, i) => {
      const a = db.prepare('SELECT type, archived FROM accounts WHERE id = ?').get(l.accountId) as Row | undefined;
      const control = l.accountId === st.receivablesAccountId || l.accountId === st.prepaymentsAccountId;
      if (!a || !['expense', 'asset'].includes(a.type) || a.archived === 1 || control) issues.push({ path: `lines.${i}.accountId`, message: 'Choose an active expense or asset account' });
      return { ...l, qty: parseAmount(l.quantity), price: parseAmount(l.unitPrice) };
    });
    if (issues.length) throw refuse(422, 'validation_failed', 'Some fields are not valid', issues);
    const calc = computeDocument(prepared.map((p) => ({ quantity: p.qty, unitPrice: p.price, taxRateId: null, ratePpm: 0n })), st.amountDecimals, 'line');
    return { prepared, calc };
  }

  function parseDoc(kind: DocKind, input: unknown) {
    const st = getSettings();
    if (kind === 'bill') {
      const d = validate(billInput(st.unitDecimals), input);
      return { st, header: { vendorId: d.vendorId, date: d.billDate, dueDate: d.dueDate, vendorRef: d.vendorRef, memo: d.memo } as Header, lines: d.lines as LineIn[] };
    }
    const d = validate(vendorCreditInput(st.unitDecimals), input);
    return { st, header: { vendorId: d.vendorId, date: d.date, relatedBillId: d.relatedBillId ?? null, vendorRef: d.vendorRef, memo: d.memo } as Header, lines: d.lines as LineIn[] };
  }

  /** Whether the vendor's own reference is already used by another live document of the same kind, for a friendly refusal. */
  function duplicateRef(kind: DocKind, vendorId: string, ref: string, exceptId: string | null): ApiError | null {
    if (!ref) return null;
    const c = docOf(kind);
    const dup = db.prepare(`SELECT number, status FROM ${c.table} WHERE vendor_id = ? AND lower(vendor_ref) = lower(?) AND status <> 'voided' AND id <> ?`).get(vendorId, ref, exceptId ?? '') as Row | undefined;
    if (!dup) return null;
    return refuse(409, 'duplicate_vendor_ref', `This vendor's ${c.label} number ${ref} is already entered${dup.number ? ` (${label(kind, Number(dup.number))})` : ' as a draft'}. Entering it twice could mean paying it twice.`,
      [{ path: 'vendorRef', message: 'Already entered for this vendor' }]);
  }

  function previewDocument(kind: DocKind, input: unknown) {
    const st = getSettings();
    const schema = kind === 'bill' ? billInput(st.unitDecimals) : vendorCreditInput(st.unitDecimals);
    const parsed = schema.safeParse(input);
    const none = { subtotal: null, total: null, lines: [] as { net: string; amount: string }[], dueDate: null as string | null };
    if (!parsed.success) return { valid: false, issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })), ...none };
    try {
      const d = parseDoc(kind, input);
      activeVendor(d.header.vendorId);
      const { calc } = buildLines(d.lines, st);
      const v = requireVendor(d.header.vendorId);
      const dup = duplicateRef(kind, d.header.vendorId, d.header.vendorRef, (input as any)?.__draftId ?? null);
      return {
        valid: !dup, issues: dup ? (dup.issues ?? []) : ([] as Issue[]), lines: calc.lines.map((l) => ({ net: toCanonical(l.net), amount: toCanonical(l.net) })),
        subtotal: toCanonical(calc.subtotal), total: toCanonical(calc.total),
        dueDate: kind === 'bill' ? (d.header.dueDate ?? addDays(d.header.date, Number(v.terms_days))) : null,
      };
    } catch (e) {
      if (e instanceof ApiError) return { valid: false, issues: e.issues ?? [{ path: '', message: e.message }], ...none };
      throw e;
    }
  }

  function writeDraft(kind: DocKind, id: string | null, input: unknown) {
    requirePerm('sales.write');
    const c = docOf(kind);
    const d = parseDoc(kind, input);
    const vendor = activeVendor(d.header.vendorId);
    const built = buildLines(d.lines, d.st);
    const due = kind === 'bill' ? (d.header.dueDate ?? addDays(d.header.date, Number(vendor.terms_days))) : null;
    if (kind === 'bill' && due! < d.header.date) throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'dueDate', message: 'The due date cannot be before the bill date' }]);
    const dup = duplicateRef(kind, d.header.vendorId, d.header.vendorRef, id);
    if (dup) throw dup;
    if (kind === 'vendor_credit' && d.header.relatedBillId) {
      const b = db.prepare("SELECT vendor_id FROM bills WHERE id = ? AND status = 'posted'").get(d.header.relatedBillId) as Row | undefined;
      if (!b || b.vendor_id !== d.header.vendorId) throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'relatedBillId', message: 'Choose a posted bill of the same vendor' }]);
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
        if (kind === 'bill')
          db.prepare(`INSERT INTO bills(id, vendor_id, bill_date, due_date, vendor_ref, memo, status, amount_decimals, total, created_by, created_at) VALUES (?,?,?,?,?,?, 'draft', ?,?,?,?)`)
            .run(docId, d.header.vendorId, d.header.date, due, d.header.vendorRef, d.header.memo, d.st.amountDecimals, calc.total, actor(), now());
        else
          db.prepare(`INSERT INTO vendor_credits(id, vendor_id, date, related_bill_id, vendor_ref, memo, status, amount_decimals, total, created_by, created_at) VALUES (?,?,?,?,?,?, 'draft', ?,?,?,?)`)
            .run(docId, d.header.vendorId, d.header.date, d.header.relatedBillId ?? null, d.header.vendorRef, d.header.memo, d.st.amountDecimals, calc.total, actor(), now());
      } else {
        db.prepare(`DELETE FROM ${c.lines} WHERE ${c.fk} = ?`).run(docId);
        if (kind === 'bill')
          db.prepare('UPDATE bills SET vendor_id=?, bill_date=?, due_date=?, vendor_ref=?, memo=?, amount_decimals=?, total=? WHERE id=?').run(d.header.vendorId, d.header.date, due, d.header.vendorRef, d.header.memo, d.st.amountDecimals, calc.total, docId);
        else
          db.prepare('UPDATE vendor_credits SET vendor_id=?, date=?, related_bill_id=?, vendor_ref=?, memo=?, amount_decimals=?, total=? WHERE id=?').run(d.header.vendorId, d.header.date, d.header.relatedBillId ?? null, d.header.vendorRef, d.header.memo, d.st.amountDecimals, calc.total, docId);
      }
      const ins = db.prepare(`INSERT INTO ${c.lines}(id, ${c.fk}, line_no, description, quantity, unit_price, account_id, net) VALUES (?,?,?,?,?,?,?,?)`);
      prepared.forEach((p, i) => ins.run(randomUUID(), docId, i + 1, p.description, p.qty, p.price, p.accountId, calc.lines[i].net));
      log(c.table, docId, id ? 'update_draft' : 'create_draft', { vendorId: d.header.vendorId, total: toCanonical(calc.total) });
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
      `SELECT l.line_no, l.description, CAST(l.quantity AS TEXT) AS quantity, CAST(l.unit_price AS TEXT) AS unit_price, l.account_id, a.code AS account_code, a.name AS account_name, CAST(l.net AS TEXT) AS net
       FROM ${c.lines} l JOIN accounts a ON a.id = l.account_id WHERE l.${c.fk} = ? ORDER BY l.line_no`).all(id) as Row[]).map((l) => ({
      lineNo: Number(l.line_no), description: l.description as string, quantity: cn(l.quantity), unitPrice: cn(l.unit_price),
      accountId: l.account_id as string, accountCode: l.account_code as string, accountName: l.account_name as string, net: cn(l.net), amount: cn(l.net),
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
    const v = db.prepare('SELECT name FROM vendors WHERE id = ?').get(r.vendor_id) as Row;
    const date = r[c.dateCol] as string;
    const base = {
      id: r.id as string, kind, number: r.number === null ? null : Number(r.number), label: label(kind, r.number === null ? null : Number(r.number)),
      vendorId: r.vendor_id as string, vendorName: v.name as string, date, vendorRef: r.vendor_ref as string, memo: r.memo as string, status: r.status as string,
      total: cn(r.total), amountDecimals: Number(r.amount_decimals), entryId: (r.entry_id ?? null) as string | null, voidEntryId: (r.void_entry_id ?? null) as string | null,
      postedAt: (r.posted_at ?? null) as string | null, voidedAt: (r.voided_at ?? null) as string | null, voidReason: (r.void_reason ?? null) as string | null,
    };
    if (kind === 'bill') {
      const b = db.prepare('SELECT CAST(applied AS TEXT) AS applied, CAST(written_off AS TEXT) AS written_off, CAST(balance AS TEXT) AS balance FROM bill_balances WHERE bill_id = ?').get(r.id) as Row | undefined;
      const balance = b ? big(b.balance) : 0n;
      const applied = b ? big(b.applied) : 0n;
      const writtenOff = b ? big(b.written_off) : 0n;
      const due = r.due_date as string;
      return { ...base, billDate: date, dueDate: due, applied: toCanonical(applied), writtenOff: toCanonical(writtenOff), balance: r.status === 'posted' ? toCanonical(balance) : '0',
        displayStatus: docStatus(r.status, balance, applied + writtenOff, due), daysOverdue: r.status === 'posted' && balance > 0n ? Math.max(0, daysBetween(due, today())) : 0 };
    }
    const b = db.prepare('SELECT CAST(applied AS TEXT) AS applied, CAST(refunded AS TEXT) AS refunded, CAST(remainder AS TEXT) AS remainder FROM vendor_credit_remainders WHERE vendor_credit_id = ?').get(r.id) as Row | undefined;
    const remainder = b ? big(b.remainder) : 0n;
    return { ...base, relatedBillId: (r.related_bill_id ?? null) as string | null, applied: b ? cn(b.applied) : '0', refunded: b ? cn(b.refunded) : '0',
      remainder: toCanonical(remainder), displayStatus: r.status === 'posted' ? (remainder === 0n ? 'used' : 'available') : r.status };
  }
  function getDoc(kind: DocKind, id: string) {
    const c = docOf(kind);
    const r = db.prepare(`SELECT ${DOC_COLS[kind]} FROM ${c.table} WHERE id = ?`).get(id) as Row | undefined;
    if (!r) throw refuse(404, 'not_found', `${c.label[0].toUpperCase()}${c.label.slice(1)} not found`);
    const dto = docDto(kind, r);
    const lines = lineRows(kind, id);
    return kind === 'bill' ? { ...dto, lines, applications: applicationsOf('bill', id), writeOffs: writeOffsOf(id) } : { ...dto, lines, applications: applicationsOf('vendor_credit', id), refunds: refundsOf('vendor_credit', id) };
  }
  function listDocs(kind: DocKind, q: { status?: string; vendorId?: string } = {}) {
    const c = docOf(kind);
    const rows = db.prepare(`SELECT ${DOC_COLS[kind]} FROM ${c.table} ${q.vendorId ? 'WHERE vendor_id = ?' : ''} ORDER BY ${c.dateCol} DESC, COALESCE(number, 1e18) DESC, created_at DESC`).all(...(q.vendorId ? [q.vendorId] : [])) as Row[];
    const out = rows.map((r) => docDto(kind, r));
    if (!q.status || q.status === 'all') return out;
    return out.filter((d) => (q.status === 'open' ? ['open', 'partial', 'overdue', 'available'].includes(d.displayStatus) : d.displayStatus === q.status));
  }
  function writeOffsOf(billId: string) {
    return (db.prepare('SELECT id, number, date, CAST(amount AS TEXT) AS amount, reason, status FROM bill_write_offs WHERE bill_id = ? ORDER BY date, number').all(billId) as Row[])
      .map((w) => ({ id: w.id as string, number: Number(w.number), label: label('bill_write_off', Number(w.number)), date: w.date as string, amount: cn(w.amount), reason: w.reason as string, status: w.status as string }));
  }
  function applicationsOf(by: 'bill' | 'vendor_credit', id: string) {
    const rows = (by === 'bill'
      ? db.prepare('SELECT id, kind, source_id, CAST(amount AS TEXT) AS amount, date, status FROM bill_applications WHERE bill_id = ? ORDER BY date, created_at').all(id)
      : db.prepare("SELECT id, kind, source_id, bill_id, CAST(amount AS TEXT) AS amount, date, status FROM bill_applications WHERE kind = 'vendor_credit' AND source_id = ? ORDER BY date, created_at").all(id)) as Row[];
    return rows.map((a) => {
      const src = a.kind === 'vendor_credit' ? (db.prepare('SELECT number FROM vendor_credits WHERE id = ?').get(a.source_id) as Row | undefined) : (db.prepare('SELECT number FROM bill_payments WHERE id = ?').get(a.source_id) as Row | undefined);
      const counted = a.status === 'active' && (a.kind !== 'payment' || db.prepare("SELECT 1 FROM bill_payments WHERE id = ? AND status = 'posted'").get(a.source_id) !== undefined);
      const bill = a.bill_id ? (db.prepare('SELECT number FROM bills WHERE id = ?').get(a.bill_id) as Row | undefined) : undefined;
      return { id: a.id as string, kind: a.kind as string, sourceId: a.source_id as string, amount: cn(a.amount), date: a.date as string, counted, status: counted ? 'active' : 'voided',
        sourceLabel: label(a.kind === 'vendor_credit' ? 'vendor_credit' : 'bill_payment', src?.number ?? null), billId: (a.bill_id ?? null) as string | null,
        billLabel: bill ? label('bill', Number(bill.number)) : null, canUnapply: counted && a.kind !== 'payment' };
    });
  }
  function refundsOf(kind: 'prepayment' | 'vendor_credit', sourceId: string) {
    return (db.prepare('SELECT id, number, date, CAST(amount AS TEXT) AS amount, method, reference, status FROM vendor_refunds WHERE source_kind = ? AND source_id = ? ORDER BY date, number').all(kind, sourceId) as Row[])
      .map((r) => ({ id: r.id as string, number: Number(r.number), label: label('vendor_refund', Number(r.number)), date: r.date as string, amount: cn(r.amount), method: r.method as string, reference: r.reference as string, status: r.status as string }));
  }
  function openBills(vendorId: string) {
    return (db.prepare('SELECT b.id FROM bills b JOIN bill_balances x ON x.bill_id = b.id WHERE b.vendor_id = ? AND x.balance > 0 ORDER BY b.due_date, b.bill_date, b.number').all(vendorId) as Row[])
      .map((r) => getDoc('bill', r.id) as ReturnType<typeof getDoc> & { balance: string });
  }
  /** Credit a vendor holds for us: prepayments (money we paid ahead) and vendor credits not yet used. */
  function vendorCredits(vendorId: string) {
    return {
      prepayments: (db.prepare('SELECT p.id, p.number, p.date, CAST(r.remainder AS TEXT) AS remainder FROM bill_payments p JOIN bill_payment_remainders r ON r.payment_id = p.id WHERE p.vendor_id = ? AND r.remainder > 0 ORDER BY p.date, p.number').all(vendorId) as Row[])
        .map((p) => ({ id: p.id as string, label: label('bill_payment', Number(p.number)), date: p.date as string, remainder: cn(p.remainder) })),
      vendorCredits: (db.prepare('SELECT c.id, c.number, c.date, CAST(r.remainder AS TEXT) AS remainder FROM vendor_credits c JOIN vendor_credit_remainders r ON r.vendor_credit_id = c.id WHERE c.vendor_id = ? AND r.remainder > 0 ORDER BY c.date, c.number').all(vendorId) as Row[])
        .map((c) => ({ id: c.id as string, label: label('vendor_credit', Number(c.number)), date: c.date as string, remainder: cn(c.remainder) })),
    };
  }

  // ================================================================= posting
  function recompute(kind: DocKind, id: string, header: Row) {
    const c = docOf(kind);
    const lines = db.prepare(`SELECT CAST(quantity AS TEXT) AS q, CAST(unit_price AS TEXT) AS p, account_id, CAST(net AS TEXT) AS net FROM ${c.lines} WHERE ${c.fk} = ? ORDER BY line_no`).all(id) as Row[];
    const calc = computeDocument(lines.map((l) => ({ quantity: big(l.q), unitPrice: big(l.p), taxRateId: null, ratePpm: 0n })), Number(header.amount_decimals), 'line');
    const same = lines.every((l, i) => calc.lines[i].net === big(l.net)) && calc.total === big(header.total);
    return { calc, lines, same };
  }
  /** The journal lines a document makes, grouped by account. The same function builds them for posting and for checking. */
  function expectedEntryLines(kind: DocKind, id: string, total: bigint): SysLine[] {
    const c = docOf(kind);
    const byAccount = new Map<string, bigint>();
    for (const l of db.prepare(`SELECT account_id AS acc, CAST(net AS TEXT) AS net FROM ${c.lines} WHERE ${c.fk} = ?`).all(id) as Row[]) byAccount.set(l.acc, (byAccount.get(l.acc) ?? 0n) + big(l.net));
    const ap = getSettings().payablesAccountId;
    const bill = kind === 'bill';
    const lines: SysLine[] = [bill ? { accountId: ap, debit: 0n, credit: total } : { accountId: ap, debit: total, credit: 0n }];
    for (const [acc, v] of byAccount) if (v > 0n) lines.push(bill ? { accountId: acc, debit: v, credit: 0n } : { accountId: acc, debit: 0n, credit: v });
    return lines;
  }
  function postDoc(kind: DocKind, id: string) {
    requirePerm('sales.write');
    const c = docOf(kind);
    const r = db.prepare(`SELECT ${DOC_COLS[kind]} FROM ${c.table} WHERE id = ?`).get(id) as Row | undefined;
    if (!r) throw refuse(404, 'not_found', `${c.label[0].toUpperCase()}${c.label.slice(1)} not found`);
    if (r.status !== 'draft') throw refuse(409, 'not_a_draft', `This ${c.label} is already ${r.status}.`);
    const vendor = activeVendor(r.vendor_id);
    const date = r[c.dateCol] as string;
    if (!recompute(kind, id, r).same) throw refuse(500, 'inconsistent_draft', `This draft's saved amounts do not match its lines. Open it and save it again.`);
    if (big(r.total) <= 0n) throw refuse(422, 'zero_total', `A ${c.label} must be for more than zero.`);
    requireOpenPeriod(date);
    return tx(() => {
      const number = nextNumber(c.table);
      const text = label(kind, number);
      const entryId = createSystemEntry({ date, memo: `${text} · ${vendor.name}${r.vendor_ref ? ` · ${r.vendor_ref}` : ''}`, source: c.source, lines: expectedEntryLines(kind, id, big(r.total)).map((l) => ({ ...l, memo: text })) });
      const s = stamp();
      db.prepare(`UPDATE ${c.table} SET status = 'posted', number = ?, entry_id = ?, posted_at = ?, posted_by = ? WHERE id = ?`).run(number, entryId, s.at, s.by, id);
      log(c.table, id, 'post', { number, total: cn(r.total) });
      return getDoc(kind, id);
    });
  }

  // ================================================================= voiding
  function voidRow(kind: PurchaseVoidKind, id: string): Row {
    const v = voidableOf(kind);
    const r = db.prepare(`SELECT * FROM ${v.table} WHERE id = ?`).get(id) as Row | undefined;
    if (!r) throw refuse(404, 'not_found', `${v.label[0].toUpperCase()}${v.label.slice(1)} not found`);
    return r;
  }
  function voidProblem(kind: PurchaseVoidKind, id: string, date: string): ApiError | null {
    const v = voidableOf(kind);
    const r = voidRow(kind, id);
    if (r.status === 'voided') return refuse(409, 'already_voided', `This ${v.label} is already voided.`);
    if (r.status !== 'posted') return refuse(409, 'not_posted', `Only a posted ${v.label} can be voided. A draft is deleted instead.`);
    if (!isoDate.safeParse(date).success) return refuse(422, 'validation_failed', 'Invalid date', [{ path: 'date', message: 'Use a real date written YYYY-MM-DD' }]);
    if (date < (r[v.dateCol] as string)) return refuse(422, 'date_before_document', `A void cannot be dated before the ${v.label} (${r[v.dateCol]}).`);
    if (ctx.isPeriodClosed(date)) return refuse(422, 'period_closed', `Period ${date.slice(0, 7)} is closed. Void it on a date in an open period, or reopen that period.`);
    if (kind === 'bill') {
      const part = db.prepare("SELECT c.number FROM control_clearing_documents d JOIN control_clearings c ON c.id = d.clearing_id WHERE d.doc_id = ? AND c.status = 'posted'").get(id) as Row | undefined;
      if (part) return refuse(409, 'part_of_clearing', `This bill was made by clearing a hand-posted balance (${formatDocNumber('CLR-', Number(part.number))}). Void that clearing instead: it voids its bills together.`);
    }
    const n = (sql: string) => Number((db.prepare(sql).get(id) as Row).n);
    if (kind === 'bill' && n('SELECT COUNT(*) AS n FROM counted_bill_applications WHERE bill_id = ?') > 0)
      return refuse(409, 'has_applications', 'Payments or credits have been applied to this bill. Void or unapply those first.');
    if (kind === 'bill' && n("SELECT COUNT(*) AS n FROM bill_write_offs WHERE bill_id = ? AND status = 'posted'") > 0)
      return refuse(409, 'has_applications', 'This bill has a write-off. Void the write-off first.');
    if (kind === 'vendor_credit' && (n("SELECT COUNT(*) AS n FROM counted_bill_applications WHERE kind = 'vendor_credit' AND source_id = ?") > 0 || n("SELECT COUNT(*) AS n FROM vendor_refunds WHERE source_kind = 'vendor_credit' AND source_id = ? AND status = 'posted'") > 0))
      return refuse(409, 'has_applications', 'This vendor credit has been applied to bills or refunded. Unapply or void those first.');
    if (kind === 'bill_payment' && (n("SELECT COUNT(*) AS n FROM counted_bill_applications WHERE kind = 'prepayment' AND source_id = ?") > 0 || n("SELECT COUNT(*) AS n FROM vendor_refunds WHERE source_kind = 'prepayment' AND source_id = ? AND status = 'posted'") > 0))
      return refuse(409, 'has_applications', 'The unapplied balance of this payment was applied to bills or refunded. Unapply or void those first.');
    return null;
  }
  function checkVoid(kind: PurchaseVoidKind, id: string, input: { date?: string } = {}) {
    const p = voidProblem(kind, id, input.date ?? today());
    return p ? { ok: false as const, code: p.code, message: p.message } : { ok: true as const };
  }
  function voidDocument(kind: PurchaseVoidKind, id: string, input: unknown) {
    requirePerm('sales.write');
    const v = voidableOf(kind);
    const d = validate(voidDocInput, input);
    const date = d.date ?? today();
    const problem = voidProblem(kind, id, date);
    if (problem) throw problem;
    const r = voidRow(kind, id);
    return tx(() => {
      const text = label(kind, r.number === null ? null : Number(r.number));
      const voidEntry = createVoidEntry(r.entry_id, date, `Void of ${v.label} ${text}`);
      const s = stamp();
      db.prepare(`UPDATE ${v.table} SET status = 'voided', void_entry_id = ?, voided_at = ?, voided_by = ?, void_reason = ? WHERE id = ?`).run(voidEntry, s.at, s.by, d.reason, id);
      log(v.table, id, 'void', { reason: d.reason, date });
      return kind === 'bill' || kind === 'vendor_credit' ? getDoc(kind, id) : kind === 'bill_payment' ? getPayment(id) : kind === 'bill_write_off' ? getDoc('bill', r.bill_id) : { id, status: 'voided' };
    });
  }

  // ================================================================= bill payments
  function assetAccount(id: string, path: string, what: string) {
    const a = db.prepare('SELECT code, name, type, archived, cash_flow FROM accounts WHERE id = ?').get(id) as Row | undefined;
    const st = getSettings();
    if (!a || a.type !== 'asset' || a.archived === 1 || id === st.receivablesAccountId || id === st.prepaymentsAccountId)
      throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path, message: `${what} must be an active bank or cash account` }]);
    if (a.cash_flow !== 'cash')
      throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path, message: `${what} must be a bank or cash account. ${a.code} ${a.name} is not marked as one: open Accounts and set its cash flow to cash, or choose another account` }]);
  }
  function previewPayment(input: unknown) {
    const st = getSettings();
    const parsed = billPaymentInput(st.amountDecimals).safeParse(input);
    if (!parsed.success) return { valid: false, issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })), allocated: null, unapplied: null };
    const p = parsed.data;
    const issues: Issue[] = [];
    const amount = parseAmount(p.amount);
    let allocated = 0n;
    const seen = new Set<string>();
    p.allocations.forEach((a, i) => {
      const amt = parseAmount(a.amount);
      allocated += amt;
      if (seen.has(a.billId)) issues.push({ path: `allocations.${i}.billId`, message: 'This bill is listed twice' });
      seen.add(a.billId);
      const b = db.prepare('SELECT CAST(x.balance AS TEXT) AS balance, bl.bill_date FROM bill_balances x JOIN bills bl ON bl.id = x.bill_id WHERE x.bill_id = ? AND x.vendor_id = ?').get(a.billId, p.vendorId) as Row | undefined;
      if (!b) issues.push({ path: `allocations.${i}.billId`, message: 'Not a posted bill of this vendor' });
      else {
        if (amt > big(b.balance)) issues.push({ path: `allocations.${i}.amount`, message: `More than the ${cn(b.balance)} this bill still owes` });
        if (p.date < b.bill_date) issues.push({ path: 'date', message: `The payment cannot be dated before bill ${b.bill_date}` });
      }
    });
    if (allocated > amount) issues.push({ path: 'amount', message: `The bills add up to ${toCanonical(allocated)}, more than the payment` });
    return { valid: issues.length === 0, issues, allocated: toCanonical(allocated), unapplied: toCanonical(amount - allocated > 0n ? amount - allocated : 0n) };
  }
  /** Oldest-due-first suggestion for spreading a payment over a vendor's open bills. */
  function suggestAllocations(vendorId: string, amountText: string) {
    requireVendor(vendorId);
    let left = parseAmount(amountText);
    const out: { billId: string; label: string; balance: string; amount: string }[] = [];
    for (const r of db.prepare('SELECT b.id, b.number, CAST(x.balance AS TEXT) AS balance FROM bills b JOIN bill_balances x ON x.bill_id = b.id WHERE b.vendor_id = ? AND x.balance > 0 ORDER BY b.due_date, b.bill_date, b.number').all(vendorId) as Row[]) {
      if (left <= 0n) break;
      const take = big(r.balance) < left ? big(r.balance) : left;
      out.push({ billId: r.id, label: label('bill', Number(r.number)), balance: cn(r.balance), amount: toCanonical(take) });
      left -= take;
    }
    return { allocations: out, unapplied: toCanonical(left > 0n ? left : 0n) };
  }
  function recordPayment(input: unknown) {
    requirePerm('sales.write');
    const st = getSettings();
    const p = validate(billPaymentInput(st.amountDecimals), input);
    const vendor = activeVendor(p.vendorId);
    assetAccount(p.accountId, 'accountId', 'The account the money was paid from');
    const prev = previewPayment(p);
    if (!prev.valid) throw refuse(422, 'validation_failed', 'Some fields are not valid', prev.issues);
    requireOpenPeriod(p.date);
    const amount = parseAmount(p.amount);
    const allocated = p.allocations.reduce((a, x) => a + parseAmount(x.amount), 0n);
    return tx(() => {
      const id = randomUUID();
      db.prepare(`INSERT INTO bill_payments(id, vendor_id, date, method, reference, memo, account_id, amount, status, created_by, created_at) VALUES (?,?,?,?,?,?,?,?, 'draft', ?,?)`)
        .run(id, p.vendorId, p.date, p.method, p.reference, p.memo, p.accountId, amount, actor(), now());
      const ins = db.prepare(`INSERT INTO bill_applications(id, kind, source_id, bill_id, amount, date, status, created_by, created_at) VALUES (?, 'payment', ?, ?, ?, ?, 'active', ?, ?)`);
      for (const a of p.allocations) ins.run(randomUUID(), id, a.billId, parseAmount(a.amount), p.date, actor(), now());
      const number = nextNumber('bill_payments');
      const text = label('bill_payment', number);
      const entryId = createSystemEntry({
        date: p.date, memo: `${text} · ${vendor.name}`, source: 'bill_payment',
        lines: [
          { accountId: p.accountId, debit: 0n, credit: amount, memo: text },
          { accountId: st.payablesAccountId, debit: allocated, credit: 0n, memo: text },
          { accountId: st.prepaymentsAccountId, debit: amount - allocated, credit: 0n, memo: text },
        ],
      });
      const s = stamp();
      db.prepare(`UPDATE bill_payments SET status = 'posted', number = ?, entry_id = ?, posted_at = ?, posted_by = ? WHERE id = ?`).run(number, entryId, s.at, s.by, id);
      log('bill_payments', id, 'post', { number, amount: toCanonical(amount) });
      return getPayment(id);
    });
  }
  const PAYMENT_COLS = `id, number, vendor_id, date, method, reference, memo, account_id, CAST(amount AS TEXT) AS amount, status, entry_id, void_entry_id, created_at, posted_at, voided_at, void_reason`;
  function paymentDto(r: Row) {
    const v = db.prepare('SELECT name FROM vendors WHERE id = ?').get(r.vendor_id) as Row;
    const acct = db.prepare('SELECT code, name FROM accounts WHERE id = ?').get(r.account_id) as Row;
    const rem = db.prepare('SELECT CAST(applied AS TEXT) AS applied, CAST(refunded AS TEXT) AS refunded, CAST(remainder AS TEXT) AS remainder FROM bill_payment_remainders WHERE payment_id = ?').get(r.id) as Row | undefined;
    return {
      id: r.id as string, number: r.number === null ? null : Number(r.number), label: label('bill_payment', r.number === null ? null : Number(r.number)),
      vendorId: r.vendor_id as string, vendorName: v.name as string, date: r.date as string, method: r.method as string, reference: r.reference as string, memo: r.memo as string,
      accountId: r.account_id as string, accountName: `${acct.code} · ${acct.name}`, amount: cn(r.amount), status: r.status as string,
      applied: rem ? cn(rem.applied) : '0', refunded: rem ? cn(rem.refunded) : '0', remainder: rem ? cn(rem.remainder) : '0',
      entryId: (r.entry_id ?? null) as string | null, voidEntryId: (r.void_entry_id ?? null) as string | null, voidReason: (r.void_reason ?? null) as string | null,
    };
  }
  function getPayment(id: string) {
    const r = db.prepare(`SELECT ${PAYMENT_COLS} FROM bill_payments WHERE id = ?`).get(id) as Row | undefined;
    if (!r) throw refuse(404, 'not_found', 'Payment not found');
    const apps = (db.prepare("SELECT a.id, a.kind, CAST(a.amount AS TEXT) AS amount, a.date, a.status, a.bill_id, b.number AS bill_number FROM bill_applications a JOIN bills b ON b.id = a.bill_id WHERE a.source_id = ? AND a.kind IN ('payment','prepayment') ORDER BY a.date, a.created_at").all(id) as Row[])
      .map((a) => {
        const counted = a.status === 'active' && (a.kind !== 'payment' || r.status === 'posted');
        return { id: a.id as string, kind: a.kind as string, amount: cn(a.amount), date: a.date as string, billId: a.bill_id as string, billLabel: label('bill', Number(a.bill_number)), counted, canUnapply: counted && a.kind === 'prepayment' };
      });
    return { ...paymentDto(r), applications: apps, refunds: refundsOf('prepayment', id) };
  }
  const listPayments = (q: { vendorId?: string } = {}) =>
    (db.prepare(`SELECT ${PAYMENT_COLS} FROM bill_payments ${q.vendorId ? 'WHERE vendor_id = ?' : ''} ORDER BY date DESC, COALESCE(number, 1e18) DESC`).all(...(q.vendorId ? [q.vendorId] : [])) as Row[]).map(paymentDto);

  // ================================================================= applying credit to bills
  type AppKind = 'vendor_credit' | 'prepayment';
  function applicationProblem(kind: AppKind, sourceId: string, billId: string, amount: bigint, date: string): ApiError | null {
    const src = kind === 'vendor_credit'
      ? (db.prepare('SELECT c.vendor_id, c.date, CAST(r.remainder AS TEXT) AS remainder FROM vendor_credits c JOIN vendor_credit_remainders r ON r.vendor_credit_id = c.id WHERE c.id = ?').get(sourceId) as Row | undefined)
      : (db.prepare('SELECT p.vendor_id, p.date, CAST(r.remainder AS TEXT) AS remainder FROM bill_payments p JOIN bill_payment_remainders r ON r.payment_id = p.id WHERE p.id = ?').get(sourceId) as Row | undefined);
    if (!src) return refuse(404, 'not_found', kind === 'vendor_credit' ? 'Vendor credit not found or not posted' : 'Payment not found or not posted');
    const bill = db.prepare('SELECT b.vendor_id, CAST(x.balance AS TEXT) AS balance, b.bill_date FROM bill_balances x JOIN bills b ON b.id = x.bill_id WHERE x.bill_id = ?').get(billId) as Row | undefined;
    if (!bill) return refuse(422, 'bill_not_open', 'That bill is not posted.', [{ path: 'billId', message: 'Choose a posted bill' }]);
    if (bill.vendor_id !== src.vendor_id) return refuse(422, 'wrong_vendor', 'The bill belongs to a different vendor.', [{ path: 'billId', message: 'Choose a bill of the same vendor' }]);
    if (amount > big(src.remainder)) return refuse(422, 'amount_too_large', `Only ${cn(src.remainder)} is left to apply.`, [{ path: 'amount', message: `At most ${cn(src.remainder)}` }]);
    if (amount > big(bill.balance)) return refuse(422, 'amount_too_large', `The bill only owes ${cn(bill.balance)}.`, [{ path: 'amount', message: `At most ${cn(bill.balance)}` }]);
    if (date < bill.bill_date) return refuse(422, 'date_before_document', `Nothing can be applied to a bill before its date (${bill.bill_date}).`, [{ path: 'date', message: 'Before the bill date' }]);
    if (date < src.date) return refuse(422, 'date_before_document', `This cannot be dated before the ${kind === 'vendor_credit' ? 'vendor credit' : 'payment'} (${src.date}).`, [{ path: 'date', message: 'Before the date it comes from' }]);
    return null;
  }
  function applyOptions(kind: AppKind, sourceId: string) {
    const src = kind === 'vendor_credit'
      ? (db.prepare('SELECT c.vendor_id, CAST(r.remainder AS TEXT) AS remainder FROM vendor_credits c JOIN vendor_credit_remainders r ON r.vendor_credit_id = c.id WHERE c.id = ?').get(sourceId) as Row | undefined)
      : (db.prepare('SELECT p.vendor_id, CAST(r.remainder AS TEXT) AS remainder FROM bill_payments p JOIN bill_payment_remainders r ON r.payment_id = p.id WHERE p.id = ?').get(sourceId) as Row | undefined);
    if (!src) throw refuse(404, 'not_found', 'Nothing to apply: not found or not posted');
    return {
      remainder: cn(src.remainder),
      bills: (db.prepare('SELECT b.id, b.number, b.due_date, CAST(x.balance AS TEXT) AS balance FROM bills b JOIN bill_balances x ON x.bill_id = b.id WHERE b.vendor_id = ? AND x.balance > 0 ORDER BY b.due_date, b.number').all(src.vendor_id) as Row[])
        .map((b) => ({ billId: b.id as string, label: label('bill', Number(b.number)), dueDate: b.due_date as string, balance: cn(b.balance), suggested: toCanonical(big(b.balance) < big(src.remainder) ? big(b.balance) : big(src.remainder)) })),
    };
  }
  function applyCredit(kind: AppKind, sourceId: string, input: unknown) {
    requirePerm('sales.write');
    const st = getSettings();
    const a = validate(applyBillInput(st.amountDecimals), input);
    const amount = parseAmount(a.amount);
    const problem = applicationProblem(kind, sourceId, a.billId, amount, a.date);
    if (problem) throw problem;
    if (kind === 'prepayment') requireOpenPeriod(a.date);
    return tx(() => {
      const id = randomUUID();
      let entryId: string | null = null;
      if (kind === 'prepayment') {
        const pay = db.prepare('SELECT number FROM bill_payments WHERE id = ?').get(sourceId) as Row;
        const bill = db.prepare('SELECT number FROM bills WHERE id = ?').get(a.billId) as Row;
        const text = `${label('bill_payment', Number(pay.number))} applied to ${label('bill', Number(bill.number))}`;
        entryId = createSystemEntry({ date: a.date, memo: text, source: 'prepayment_application', lines: [
          { accountId: st.payablesAccountId, debit: amount, credit: 0n, memo: text }, { accountId: st.prepaymentsAccountId, debit: 0n, credit: amount, memo: text }] });
      }
      db.prepare(`INSERT INTO bill_applications(id, kind, source_id, bill_id, amount, date, status, entry_id, created_by, created_at) VALUES (?,?,?,?,?,?, 'active', ?, ?, ?)`)
        .run(id, kind, sourceId, a.billId, amount, a.date, entryId, actor(), now());
      log('bill_applications', id, 'apply', { kind, sourceId, billId: a.billId, amount: a.amount });
      return kind === 'prepayment' ? getPayment(sourceId) : getDoc('vendor_credit', sourceId);
    });
  }
  function unapplyProblem(appId: string, date: string): ApiError | null {
    const a = db.prepare('SELECT kind, status, date FROM bill_applications WHERE id = ?').get(appId) as Row | undefined;
    if (!a) return refuse(404, 'not_found', 'Application not found');
    if (a.kind === 'payment') return refuse(409, 'payment_allocation', 'This part of a payment was allocated when the payment was recorded. Void the payment to undo it.');
    if (a.status !== 'active') return refuse(409, 'already_voided', 'This application was already removed.');
    if (a.kind === 'prepayment') {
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
    const a = db.prepare('SELECT kind, entry_id, source_id FROM bill_applications WHERE id = ?').get(appId) as Row;
    return tx(() => {
      const voidEntry = a.kind === 'prepayment' ? createVoidEntry(a.entry_id, date, 'Unapplied payment balance') : null;
      const s = stamp();
      db.prepare(`UPDATE bill_applications SET status = 'voided', void_entry_id = ?, voided_at = ?, voided_by = ? WHERE id = ?`).run(voidEntry, s.at, s.by, appId);
      log('bill_applications', appId, 'unapply', { reason: d.reason, date });
      return a.kind === 'prepayment' ? getPayment(a.source_id) : getDoc('vendor_credit', a.source_id);
    });
  }

  // ================================================================= vendor refunds
  function refundProblem(r: { vendorId: string; sourceKind: 'prepayment' | 'vendor_credit'; sourceId: string; amount: bigint; date: string }): ApiError | null {
    const src = r.sourceKind === 'prepayment'
      ? (db.prepare('SELECT p.date, CAST(rm.remainder AS TEXT) AS remainder FROM bill_payments p JOIN bill_payment_remainders rm ON rm.payment_id = p.id WHERE p.id = ? AND p.vendor_id = ?').get(r.sourceId, r.vendorId) as Row | undefined)
      : (db.prepare('SELECT c.date, CAST(rm.remainder AS TEXT) AS remainder FROM vendor_credits c JOIN vendor_credit_remainders rm ON rm.vendor_credit_id = c.id WHERE c.id = ? AND c.vendor_id = ?').get(r.sourceId, r.vendorId) as Row | undefined);
    if (!src) return refuse(422, 'validation_failed', 'That payment or vendor credit is not posted or belongs to another vendor.', [{ path: 'sourceId', message: "Choose one of this vendor's credits" }]);
    if (r.amount > big(src.remainder)) return refuse(422, 'amount_too_large', `Only ${cn(src.remainder)} is left to refund.`, [{ path: 'amount', message: `At most ${cn(src.remainder)}` }]);
    if (r.date < src.date) return refuse(422, 'date_before_document', `A refund cannot be dated before what it refunds (${src.date}).`, [{ path: 'date', message: 'Before the date it comes from' }]);
    return null;
  }
  function createRefund(input: unknown) {
    requirePerm('sales.write');
    const st = getSettings();
    const r = validate(vendorRefundInput(st.amountDecimals), input);
    const vendor = activeVendor(r.vendorId);
    assetAccount(r.accountId, 'accountId', 'The account the money went into');
    const amount = parseAmount(r.amount);
    const problem = refundProblem({ vendorId: r.vendorId, sourceKind: r.sourceKind, sourceId: r.sourceId, amount, date: r.date });
    if (problem) throw problem;
    requireOpenPeriod(r.date);
    return tx(() => {
      const id = randomUUID();
      const number = nextNumber('vendor_refunds');
      const text = label('vendor_refund', number);
      const entryId = createSystemEntry({
        date: r.date, memo: `${text} · ${vendor.name}`, source: 'vendor_refund',
        lines: [
          { accountId: r.accountId, debit: amount, credit: 0n, memo: text },
          { accountId: r.sourceKind === 'prepayment' ? st.prepaymentsAccountId : st.payablesAccountId, debit: 0n, credit: amount, memo: text },
        ],
      });
      db.prepare(`INSERT INTO vendor_refunds(id, number, vendor_id, date, source_kind, source_id, amount, account_id, method, reference, memo, status, entry_id, created_by, created_at)
                  VALUES (?,?,?,?,?,?,?,?,?,?,?, 'posted', ?, ?, ?)`).run(id, number, r.vendorId, r.date, r.sourceKind, r.sourceId, amount, r.accountId, r.method, r.reference, r.memo, entryId, actor(), now());
      log('vendor_refunds', id, 'create', { number, amount: r.amount });
      return r.sourceKind === 'prepayment' ? getPayment(r.sourceId) : getDoc('vendor_credit', r.sourceId);
    });
  }

  // ================================================================= bill write-offs
  const writeOffSettingsRow = () => db.prepare('SELECT bill_writeoff_account_id AS acc, bill_writeoff_prefix AS prefix FROM company_settings WHERE id = 1').get() as Row;
  function getBillWriteOffSettings() {
    requirePerm('read');
    const r = writeOffSettingsRow();
    return { accountId: (r.acc ?? null) as string | null, prefix: r.prefix as string, inUse: db.prepare('SELECT 1 FROM bill_write_offs').get() !== undefined };
  }
  /** Which income account a forgiven bill is recognised in. Once a write-off exists the account cannot change (the entries would split between two accounts). */
  function setBillWriteOffSettings(input: unknown) {
    requirePerm('settings.manage');
    const v = validate(billWriteOffSettingsInput, input);
    const bad = (path: string, message: string) => refuse(422, 'validation_failed', 'Some fields are not valid', [{ path, message }]);
    if (v.createAccount && v.accountId) throw bad('accountId', 'Choose an account or ask for a new one, not both');
    const before = writeOffSettingsRow();
    let accountId = v.accountId;
    if (v.createAccount) {
      if (db.prepare("SELECT 1 FROM accounts WHERE type = 'revenue' AND archived = 0 AND lower(name) = 'debt forgiveness income'").get()) throw refuse(409, 'writeoff_account_exists', 'An account with that name already exists. Choose it from the list.');
      let n = scaleStart(4900, chartWidth(db));
      while (db.prepare('SELECT 1 FROM accounts WHERE code = ?').get(String(n))) n++;
      accountId = ctx.createAccount({ code: String(n), name: 'Debt Forgiveness Income', type: 'revenue' }).id;
    }
    if (accountId) {
      const a = db.prepare('SELECT type, archived FROM accounts WHERE id = ?').get(accountId) as Row | undefined;
      const st = getSettings();
      if (!a || a.type !== 'revenue' || a.archived === 1 || [st.receivablesAccountId, st.depositsAccountId, st.payablesAccountId, st.prepaymentsAccountId].includes(accountId))
        throw bad('accountId', 'Choose an active revenue (income) account');
    }
    if ((before.acc ?? null) !== (accountId ?? null) && before.acc && db.prepare('SELECT 1 FROM bill_write_offs').get())
      throw refuse(409, 'writeoff_account_in_use', 'Bill write-offs already use this account, so it cannot be changed or switched off.');
    tx(() => {
      db.prepare('UPDATE company_settings SET bill_writeoff_account_id = ?, bill_writeoff_prefix = ?, updated_at = ? WHERE id = 1').run(accountId, v.prefix, now());
      // logged under its own name: a change to the company settings record would make an open Settings screen think someone else edited it
      log('bill_writeoff_settings', '1', 'set_bill_writeoff', { accountId, prefix: v.prefix });
    });
    return getBillWriteOffSettings();
  }
  function writeOffProblem(billId: string, amount: bigint, date: string): ApiError | null {
    const b = db.prepare('SELECT CAST(x.balance AS TEXT) AS balance, bl.bill_date FROM bill_balances x JOIN bills bl ON bl.id = x.bill_id WHERE x.bill_id = ?').get(billId) as Row | undefined;
    if (!b) return refuse(422, 'bill_not_open', 'Only a posted bill can be written off.');
    if (amount > big(b.balance)) return refuse(422, 'amount_too_large', `The bill only has ${cn(b.balance)} left to pay.`, [{ path: 'amount', message: `At most ${cn(b.balance)}` }]);
    if (date < b.bill_date) return refuse(422, 'date_before_document', `A write-off cannot be dated before the bill (${b.bill_date}).`, [{ path: 'date', message: 'Before the bill date' }]);
    return null;
  }
  /** Take what is left of a bill out of payables because it is no longer owed (forgiven or lapsed): debit accounts payable, credit the chosen income account. */
  function writeOffBill(billId: string, input: unknown) {
    requirePerm('sales.write');
    const st = getSettings();
    const w = validate(writeOffInput(st.amountDecimals), input);
    const amount = parseAmount(w.amount);
    const incomeId = writeOffSettingsRow().acc as string | null;
    if (!incomeId) throw refuse(409, 'writeoff_account_missing', 'Choose the income account for written-off bills in the settings first.');
    const problem = writeOffProblem(billId, amount, w.date);
    if (problem) throw problem;
    requireOpenPeriod(w.date);
    const bill = db.prepare('SELECT number FROM bills WHERE id = ?').get(billId) as Row;
    return tx(() => {
      const id = randomUUID();
      const number = nextNumber('bill_write_offs');
      const text = `${label('bill_write_off', number)} · ${label('bill', Number(bill.number))}`;
      const entryId = createSystemEntry({ date: w.date, memo: text, source: 'bill_write_off', lines: [
        { accountId: st.payablesAccountId, debit: amount, credit: 0n, memo: text }, { accountId: incomeId, debit: 0n, credit: amount, memo: text }] });
      db.prepare(`INSERT INTO bill_write_offs(id, number, bill_id, date, amount, reason, status, entry_id, created_by, created_at) VALUES (?,?,?,?,?,?, 'posted', ?, ?, ?)`)
        .run(id, number, billId, w.date, amount, w.reason, entryId, actor(), now());
      log('bill_write_offs', id, 'create', { number, amount: w.amount });
      return getDoc('bill', billId);
    });
  }

  // ================================================================= aging
  /** What we owe, by how late. As of today, or as of an earlier date (what the books said on that day: documents dated after it do not
   *  exist yet, and a void counts only from the date of its own entry). The totals tie to the ledger on that date and the report shows the proof. */
  function apAging(asOfDate?: string, basis?: unknown) {
    accrualOnly(basis, 'payables aging');
    if (asOfDate && !isoDate.safeParse(asOfDate).success) throw refuse(422, 'validation_failed', 'Invalid date', [{ path: 'asOf', message: 'Use a real date written YYYY-MM-DD' }]);
    const t = today();
    const at = asOfDate && asOfDate < t ? asOfDate : t;
    const past = at !== t;
    const buckets = ['current', 'days1to30', 'days31to60', 'days61to90', 'over90'] as const;
    type B = (typeof buckets)[number];
    const zero = () => Object.fromEntries(buckets.map((b) => [b, 0n])) as Record<B, bigint>;
    const rows = new Map<string, { vendorId: string; vendorName: string; b: Record<B, bigint> }>();
    // "not voided by then": never voided, or voided by an entry dated after the as-of date
    const live = (a: string) => `(${a}.void_entry_id IS NULL OR (SELECT e.date FROM journal_entries e WHERE e.id = ${a}.void_entry_id) > @d)`;
    const billRows = (past
      ? db.prepare(`SELECT vendor_id, name, due_date, CAST(balance AS TEXT) AS balance FROM (
          SELECT b.vendor_id, v.name, b.due_date, b.total
            - COALESCE((SELECT SUM(a.amount) FROM bill_applications a WHERE a.bill_id = b.id AND a.date <= @d AND (a.status = 'active' OR ${live('a')})
                AND (a.kind <> 'payment' OR EXISTS (SELECT 1 FROM bill_payments p WHERE p.id = a.source_id AND p.status IN ('posted','voided') AND p.date <= @d AND ${live('p')}))), 0)
            - COALESCE((SELECT SUM(w.amount) FROM bill_write_offs w WHERE w.bill_id = b.id AND w.date <= @d AND ${live('w')}), 0) AS balance
          FROM bills b JOIN vendors v ON v.id = b.vendor_id
          WHERE b.status IN ('posted','voided') AND b.bill_date <= @d AND ${live('b')}) WHERE balance > 0`).all({ d: at } as any)
      : db.prepare('SELECT b.vendor_id, v.name, b.due_date, CAST(x.balance AS TEXT) AS balance FROM bills b JOIN bill_balances x ON x.bill_id = b.id JOIN vendors v ON v.id = b.vendor_id WHERE x.balance > 0').all()) as Row[];
    let overdueCount = 0; // documents past their due date on the as-of date
    for (const r of billRows) {
      if (daysBetween(r.due_date, at) > 0) overdueCount++;
      const late = daysBetween(r.due_date, at);
      const k: B = late <= 0 ? 'current' : late <= 30 ? 'days1to30' : late <= 60 ? 'days31to60' : late <= 90 ? 'days61to90' : 'over90';
      const row = rows.get(r.vendor_id) ?? { vendorId: r.vendor_id, vendorName: r.name, b: zero() };
      row.b[k] += big(r.balance);
      rows.set(r.vendor_id, row);
    }
    const credits = new Map<string, bigint>();
    const creditRows = (past
      ? db.prepare(`SELECT vendor_id, CAST(SUM(remainder) AS TEXT) AS v FROM (
          SELECT c.vendor_id, c.total
            - COALESCE((SELECT SUM(a.amount) FROM bill_applications a WHERE a.source_id = c.id AND a.kind = 'vendor_credit' AND a.date <= @d AND (a.status = 'active' OR ${live('a')})), 0)
            - COALESCE((SELECT SUM(r.amount) FROM vendor_refunds r WHERE r.source_kind = 'vendor_credit' AND r.source_id = c.id AND r.date <= @d AND ${live('r')}), 0) AS remainder
          FROM vendor_credits c WHERE c.status IN ('posted','voided') AND c.date <= @d AND ${live('c')}) WHERE remainder > 0 GROUP BY vendor_id`).all({ d: at } as any)
      : db.prepare('SELECT vendor_id, CAST(SUM(remainder) AS TEXT) AS v FROM vendor_credit_remainders WHERE remainder > 0 GROUP BY vendor_id').all()) as Row[];
    for (const r of creditRows) credits.set(r.vendor_id, big(r.v));
    const prepaid = new Map<string, bigint>();
    const prepaidRows = (past
      ? db.prepare(`SELECT vendor_id, CAST(SUM(remainder) AS TEXT) AS v FROM (
          SELECT p.vendor_id, p.amount
            - COALESCE((SELECT SUM(a.amount) FROM bill_applications a WHERE a.source_id = p.id AND a.kind IN ('payment','prepayment') AND a.date <= @d AND (a.status = 'active' OR ${live('a')})), 0)
            - COALESCE((SELECT SUM(r.amount) FROM vendor_refunds r WHERE r.source_kind = 'prepayment' AND r.source_id = p.id AND r.date <= @d AND ${live('r')}), 0) AS remainder
          FROM bill_payments p WHERE p.status IN ('posted','voided') AND p.date <= @d AND ${live('p')}) WHERE remainder > 0 GROUP BY vendor_id`).all({ d: at } as any)
      : db.prepare('SELECT vendor_id, CAST(SUM(remainder) AS TEXT) AS v FROM bill_payment_remainders WHERE remainder > 0 GROUP BY vendor_id').all()) as Row[];
    for (const r of prepaidRows) prepaid.set(r.vendor_id, big(r.v));
    for (const vid of [...credits.keys(), ...prepaid.keys()])
      if (!rows.has(vid)) rows.set(vid, { vendorId: vid, vendorName: (db.prepare('SELECT name FROM vendors WHERE id = ?').get(vid) as Row).name, b: zero() });
    const out = [...rows.values()].sort((a, b) => a.vendorName.localeCompare(b.vendorName)).map((r) => {
      const owed = buckets.reduce((a, k) => a + r.b[k], 0n);
      return { vendorId: r.vendorId, vendorName: r.vendorName, ...Object.fromEntries(buckets.map((k) => [k, toCanonical(r.b[k])])) as Record<B, string>,
        owed: toCanonical(owed), vendorCreditCredit: toCanonical(credits.get(r.vendorId) ?? 0n), prepayments: toCanonical(prepaid.get(r.vendorId) ?? 0n) };
    });
    const sum = (k: string) => out.reduce((a, r) => a + parseAmount((r as any)[k]), 0n);
    const st = getSettings();
    const gl = (acct: string, debitNormal: boolean) => {
      const x = db.prepare("SELECT CAST(COALESCE(SUM(l.debit),0) AS TEXT) AS d, CAST(COALESCE(SUM(l.credit),0) AS TEXT) AS c FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id AND e.status = 'posted' WHERE l.account_id = ? AND e.date <= ?").get(acct, past ? at : '9999-12-31') as Row;
      return debitNormal ? big(x.d) - big(x.c) : big(x.c) - big(x.d);
    };
    const apLedger = gl(st.payablesAccountId, false);
    const preLedger = gl(st.prepaymentsAccountId, true);
    return {
      asOf: at, overdueCount, vendors: out,
      totals: { ...Object.fromEntries(buckets.map((k) => [k, toCanonical(sum(k))])) as Record<B, string>, owed: toCanonical(sum('owed')), vendorCreditCredit: toCanonical(sum('vendorCreditCredit')), prepayments: toCanonical(sum('prepayments')) },
      reconciliation: {
        billsTotal: toCanonical(sum('owed')), vendorCreditCredit: toCanonical(sum('vendorCreditCredit')), payablesLedger: toCanonical(apLedger),
        payablesAgrees: sum('owed') - sum('vendorCreditCredit') === apLedger, prepayments: toCanonical(sum('prepayments')),
        prepaymentsLedger: toCanonical(preLedger), prepaymentsAgree: sum('prepayments') === preLedger,
      },
    };
  }

  // ================================================================= health checks
  function addChecks(add: (id: string, name: string, ok: boolean, detail: string) => void) {
    const st = getSettings();
    const agg = apAging();
    add('ap_ledger', 'Accounts payable in the ledger equals what we owe vendors, less unused vendor credits', agg.reconciliation.payablesAgrees,
      `Bills ${agg.reconciliation.billsTotal}, vendor credits ${agg.reconciliation.vendorCreditCredit}, ledger ${agg.reconciliation.payablesLedger}`);
    add('prepayments_ledger', 'Vendor prepayments in the ledger equal unapplied payments to vendors', agg.reconciliation.prepaymentsAgree,
      `Unapplied payments ${agg.reconciliation.prepayments}, ledger ${agg.reconciliation.prepaymentsLedger}`);

    const gaps: string[] = [];
    for (const t of ['bills', 'vendor_credits', 'bill_payments', 'vendor_refunds', 'bill_write_offs']) {
      const r = db.prepare(`SELECT COUNT(number) AS n, MIN(number) AS lo, MAX(number) AS hi FROM ${t} WHERE number IS NOT NULL`).get() as Row;
      if (Number(r.n) > 0 && (Number(r.lo) !== 1 || Number(r.hi) !== Number(r.n))) gaps.push(`${t} (${r.n} numbered, ${r.lo} to ${r.hi})`);
    }
    add('purchase_numbers', 'Bill, vendor credit, bill payment, vendor refund and bill write-off numbers have no gaps', gaps.length === 0, gaps.length ? `Gaps in: ${gaps.join(', ')}` : 'All sequences are complete');

    const wrong = Number((db.prepare(
      `SELECT (SELECT COUNT(*) FROM bills x JOIN journal_entries e ON e.id = x.entry_id WHERE e.source <> 'bill')
            + (SELECT COUNT(*) FROM vendor_credits x JOIN journal_entries e ON e.id = x.entry_id WHERE e.source <> 'vendor_credit')
            + (SELECT COUNT(*) FROM bill_payments x JOIN journal_entries e ON e.id = x.entry_id WHERE e.source <> 'bill_payment')
            + (SELECT COUNT(*) FROM vendor_refunds x JOIN journal_entries e ON e.id = x.entry_id WHERE e.source <> 'vendor_refund')
            + (SELECT COUNT(*) FROM bill_write_offs x JOIN journal_entries e ON e.id = x.entry_id WHERE e.source <> 'bill_write_off')
            + (SELECT COUNT(*) FROM bill_applications x JOIN journal_entries e ON e.id = x.entry_id WHERE e.source <> 'prepayment_application') AS n`).get() as Row).n);
    const orphans = db.prepare(
      `SELECT e.number FROM journal_entries e WHERE e.status = 'posted' AND e.reversal_of IS NULL AND e.source IN ('bill','bill_payment','vendor_credit','prepayment_application','vendor_refund','bill_write_off') AND
        (SELECT COUNT(*) FROM bills WHERE entry_id = e.id) + (SELECT COUNT(*) FROM vendor_credits WHERE entry_id = e.id) + (SELECT COUNT(*) FROM bill_payments WHERE entry_id = e.id)
        + (SELECT COUNT(*) FROM vendor_refunds WHERE entry_id = e.id) + (SELECT COUNT(*) FROM bill_write_offs WHERE entry_id = e.id) + (SELECT COUNT(*) FROM bill_applications WHERE entry_id = e.id) <> 1`).all() as Row[];
    const control = db.prepare(
      `SELECT DISTINCT e.number FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
       WHERE e.status = 'posted' AND l.account_id IN (?, ?) AND e.source NOT IN ('void','invoice','payment','credit_memo','deposit_application','refund','write_off','bill','bill_payment','vendor_credit','prepayment_application','vendor_refund','bill_write_off','control_clearing')
         AND NOT (e.source IN ('manual','reversal') AND NOT EXISTS (SELECT 1 FROM journal_lines l2 WHERE l2.entry_id = e.id AND l2.account_id IN (?, ?)
           AND NOT EXISTS (SELECT 1 FROM control_clearing_lines x JOIN control_clearings c ON c.id = x.clearing_id AND c.status = 'posted' WHERE x.line_id = l2.id)
           AND NOT EXISTS (SELECT 1 FROM control_clearings c WHERE c.status = 'posted' AND c.mode = 'residual' AND c.side = 'payable' AND c.date >= e.date AND l2.account_id = ?)))`).all(st.payablesAccountId, st.prepaymentsAccountId, st.payablesAccountId, st.prepaymentsAccountId, st.payablesAccountId) as Row[];
    const crossed = db.prepare(
      `SELECT DISTINCT e.number FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
       WHERE e.status = 'posted' AND ((l.account_id IN (?, ?) AND e.source IN ('invoice','payment','credit_memo','deposit_application','refund','write_off'))
          OR (l.account_id IN (?, ?) AND e.source IN ('bill','bill_payment','vendor_credit','prepayment_application','vendor_refund','bill_write_off')))`).all(st.payablesAccountId, st.prepaymentsAccountId, st.receivablesAccountId, st.depositsAccountId) as Row[];
    const probs = [wrong > 0 ? `${wrong} document(s) point at an entry of the wrong kind` : '', orphans.length ? `entries without exactly one document: ${orphans.map((r) => r.number).join(', ')}` : '',
      control.length ? `other entries touch payables or prepayments: ${control.map((r) => r.number).join(', ')}` : '', crossed.length ? `sales and purchase accounts mixed in entries: ${crossed.map((r) => r.number).join(', ')}` : ''].filter(Boolean);
    add('purchase_entries', 'Every purchase document and its journal entry belong together, and only documents touch payables and prepayments', probs.length === 0, probs.length ? probs.join('; ') : 'Documents and entries match one to one');

    const bad: string[] = [];
    for (const kind of ['bill', 'vendor_credit'] as DocKind[]) {
      const c = docOf(kind);
      for (const h of db.prepare(`SELECT ${DOC_COLS[kind]} FROM ${c.table} WHERE status IN ('posted','voided')`).all() as Row[]) {
        const text = label(kind, Number(h.number));
        if (!recompute(kind, h.id, h).same) { bad.push(`${text}: amount does not match its lines`); continue; }
        const key = (accountId: string, debit: boolean) => `${accountId}|${debit ? 'd' : 'c'}`;
        const want = new Map<string, bigint>();
        for (const l of expectedEntryLines(kind, h.id, big(h.total))) want.set(key(l.accountId, l.debit > 0n), (want.get(key(l.accountId, l.debit > 0n)) ?? 0n) + (l.debit > 0n ? l.debit : l.credit));
        const got = new Map<string, bigint>();
        for (const l of db.prepare('SELECT account_id, CAST(debit AS TEXT) AS d, CAST(credit AS TEXT) AS c FROM journal_lines WHERE entry_id = ?').all(h.entry_id) as Row[]) {
          const k = key(l.account_id, big(l.d) > 0n);
          got.set(k, (got.get(k) ?? 0n) + (big(l.d) > 0n ? big(l.d) : big(l.c)));
        }
        if (want.size !== got.size || [...want].some(([k, v]) => got.get(k) !== v)) bad.push(`${text}: its journal entry does not match its lines`);
      }
    }
    add('purchase_math', 'Every bill and vendor credit adds up from its lines, and its journal entry matches', bad.length === 0, bad.length ? bad.slice(0, 5).join('; ') : 'All documents recompute exactly');

    const dupes = db.prepare("SELECT vendor_id, lower(vendor_ref) AS ref, COUNT(*) AS n FROM bills WHERE vendor_ref <> '' AND status <> 'voided' GROUP BY vendor_id, lower(vendor_ref) HAVING COUNT(*) > 1").all() as Row[];
    add('duplicate_bills', 'No vendor bill number is entered twice', dupes.length === 0, dupes.length ? `${dupes.length} vendor bill number(s) appear more than once` : 'No duplicates');

    const neg = Number((db.prepare('SELECT (SELECT COUNT(*) FROM bill_balances WHERE balance < 0) + (SELECT COUNT(*) FROM bill_payment_remainders WHERE remainder < 0) + (SELECT COUNT(*) FROM vendor_credit_remainders WHERE remainder < 0) AS n').get() as Row).n);
    add('purchase_balances_sane', 'No bill, payment or vendor credit has been over-applied', neg === 0, neg ? `${neg} over-applied document(s)` : 'No negative balances');
  }

  type DocDetail = ReturnType<typeof getDoc>;
  type BillDetail = Extract<DocDetail, { dueDate: string }>;
  type VendorCreditDetail = Extract<DocDetail, { remainder: string }>;
  type DocListItem = ReturnType<typeof docDto>;
  type BillItem = Extract<DocListItem, { dueDate: string }>;
  type VendorCreditItem = Extract<DocListItem, { remainder: string }>;
  const bill = (x: DocDetail) => x as BillDetail;
  const vc = (x: DocDetail) => x as VendorCreditDetail;

  const api = {
    listVendors, getVendor, createVendor, updateVendor, setVendorArchived, deleteVendor, vendorArchiveProblem,
    previewBill: (input: unknown) => previewDocument('bill', input),
    createBillDraft: (input: unknown) => bill(writeDraft('bill', null, input)),
    updateBillDraft: (id: string, input: unknown) => bill(writeDraft('bill', id, input)),
    deleteBillDraft: (id: string) => deleteDraftDoc('bill', id),
    postBill: (id: string) => bill(postDoc('bill', id)),
    getBill: (id: string) => bill(getDoc('bill', id)),
    listBills: (q?: { status?: string; vendorId?: string }) => listDocs('bill', q) as BillItem[],
    previewVendorCredit: (input: unknown) => previewDocument('vendor_credit', input),
    createVendorCreditDraft: (input: unknown) => vc(writeDraft('vendor_credit', null, input)),
    updateVendorCreditDraft: (id: string, input: unknown) => vc(writeDraft('vendor_credit', id, input)),
    deleteVendorCreditDraft: (id: string) => deleteDraftDoc('vendor_credit', id),
    postVendorCredit: (id: string) => vc(postDoc('vendor_credit', id)),
    getVendorCredit: (id: string) => vc(getDoc('vendor_credit', id)),
    listVendorCredits: (q?: { status?: string; vendorId?: string }) => listDocs('vendor_credit', q) as VendorCreditItem[],
    previewBillPayment: previewPayment, suggestBillAllocations: suggestAllocations, recordBillPayment: recordPayment, getBillPayment: getPayment, listBillPayments: listPayments,
    purchaseApplyOptions: applyOptions, applyPurchaseCredit: applyCredit, checkPurchaseUnapply: checkUnapply, unapplyPurchase: unapply, createVendorRefund: createRefund,
    checkPurchaseVoid: checkVoid, voidPurchase: voidDocument, writeOffBill, getBillWriteOffSettings, setBillWriteOffSettings,
    vendorCredits, openBills, apAging,
  };
  return { api, addChecks };
}
