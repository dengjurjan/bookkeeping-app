// Data in and out (M7): CSV export of records and reports, CSV import for setup data, and the full open-format export.
//
// Import never has its own rules. Every row goes through the same engine function a person's click would use, so it gets exactly the same
// validation, numbering and database safeguards. A preview runs the whole file for real inside a transaction and rolls it back;
// the import runs it again and keeps it only if every single row succeeded. A file with any problem changes nothing.
import { createHash } from 'node:crypto';
import { buildReportDoc, reportTitle, type ReportDoc } from './report-export.ts';
import { crc32, deflateRawSync } from 'node:zlib';
import type { Db } from './db.ts';
import { ApiError } from './errors.ts';
import { formatDocNumber, formatPpmAsPercent, parseAmount, passwordIssue, toCanonical } from '../../shared/src/index.ts';
import { sealExport } from './seal.ts';

type Row = Record<string, any>;
type Perm = 'read' | 'data.export' | 'entries.write' | 'sales.write' | 'accounts.write' | 'files.manage';
type Col = { key: string; label: string; num?: boolean };

export type DataIoCtx = {
  db: Db;
  tx: <T>(fn: () => T) => T;
  requirePerm: (p: Perm) => void;
  log: (table: string, recordId: string, action: string, detail: unknown) => void;
  today: () => string;
  now: () => string;
  getSettings: () => Row;
  /** The company logo for a PDF, or null. */
  logoForPdf: () => Buffer | null;
  ops: () => {
    createAccount: (i: unknown) => unknown;
    setArchived: (id: string, archived: boolean) => unknown;
    createCustomer: (i: unknown) => unknown;
    createVendor: (i: unknown) => unknown;
    createInvoiceDraft: (i: unknown) => { id: string };
    postInvoice: (id: string) => unknown;
    createBillDraft: (i: unknown) => { id: string };
    postBill: (id: string) => unknown;
    createTaxRate: (i: unknown) => unknown;
    recordPayment: (i: unknown) => unknown;
    recordBillPayment: (i: unknown) => unknown;
    createCreditMemoDraft: (i: unknown) => { id: string };
    postCreditMemo: (id: string) => unknown;
    createVendorCreditDraft: (i: unknown) => { id: string };
    postVendorCredit: (id: string) => unknown;
    createDraft: (i: unknown) => { id: string };
    postEntry: (id: string) => unknown;
    previewEntry: (i: unknown) => { valid: boolean; issues: { path: string; message: string }[]; balanced: boolean; difference: string | null };
    trialBalance: (q: unknown) => any; incomeStatement: (q: unknown) => any; balanceSheet: (q: unknown) => any; cashFlow: (q: unknown) => any;
    equityStatement: (q: unknown) => any; salesTaxSummary: (q: unknown) => any; arAging: (asOf?: string) => any; apAging: (asOf?: string) => any;
  };
};

const refuse = (status: number, code: string, message: string, issues: { path: string; message: string }[] = []) => new ApiError(status, code, message, issues);

// ================================================================= CSV text
/** A spreadsheet runs text that starts with these as a formula, so such text is made harmless. Numbers are left alone. */
const FORMULA_START = /^[=+\-@\t\r]/;
const NUMERIC = /^-?\d+(\.\d+)?$/;
export function cell(v: unknown, num?: boolean): string {
  let s = v === null || v === undefined ? '' : String(v);
  if (!(num && NUMERIC.test(s)) && FORMULA_START.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}
/** UTF-8 with a byte order mark (so Excel reads accents correctly) and Windows line ends. */
export function toCsv(cols: Col[], rows: Row[]): string {
  return '﻿' + [cols.map((c) => cell(c.label)).join(','), ...rows.map((r) => cols.map((c) => cell(r[c.key], c.num)).join(','))].join('\r\n') + '\r\n';
}

/** Reads CSV text: quotes, doubled quotes, the delimiter (a comma unless told otherwise) and line breaks inside quotes, CRLF or LF. */
export function parseCsv(textIn: string, delimiter = ','): string[][] {
  const text = textIn.replace(/^﻿/, '');
  const out: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let sawAny = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false; } else field += c;
    } else if (c === '"' && field === '') { quoted = true; sawAny = true; }
    else if (c === delimiter) { row.push(field); field = ''; sawAny = true; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      if (sawAny || field !== '' || row.length) { row.push(field); out.push(row); }
      row = []; field = ''; sawAny = false;
    } else { field += c; sawAny = true; }
  }
  if (quoted) throw refuse(422, 'bad_csv', 'The file has a quote that is never closed.');
  if (sawAny || field !== '' || row.length) { row.push(field); out.push(row); }
  return out.filter((r) => r.some((f) => f.trim() !== ''));
}

const fixed = (v: unknown, places: number): string => {
  if (v === null || v === undefined || v === '') return '';
  const s = String(v);
  if (!NUMERIC.test(s)) return s;
  const [i, f = ''] = s.split('.');
  return places > 0 ? `${i}.${f.padEnd(places, '0').slice(0, Math.max(places, f.length))}` : i;
};

// ================================================================= ZIP writer
export function zip(files: { name: string; data: Buffer }[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  const dt = new Date();
  const time = (dt.getUTCHours() << 11) | (dt.getUTCMinutes() << 5) | (dt.getUTCSeconds() >> 1);
  const date = ((Math.max(dt.getUTCFullYear(), 1980) - 1980) << 9) | ((dt.getUTCMonth() + 1) << 5) | dt.getUTCDate();
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const packed = deflateRawSync(f.data);
    const useDeflate = packed.length < f.data.length;
    const body = useDeflate ? packed : f.data;
    const crc = crc32(f.data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(useDeflate ? 8 : 0, 8);
    local.writeUInt16LE(time, 10); local.writeUInt16LE(date, 12); local.writeUInt32LE(crc, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    parts.push(local, name, body);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x0800, 8); cd.writeUInt16LE(useDeflate ? 8 : 0, 10);
    cd.writeUInt16LE(time, 12); cd.writeUInt16LE(date, 14); cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(body.length, 20); cd.writeUInt32LE(f.data.length, 24);
    cd.writeUInt16LE(name.length, 28); cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += 30 + name.length + body.length;
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cdBuf, end]);
}

// ================================================================= import definitions
type ImportDef = { perm: Perm; columns: { name: string; required: boolean }[]; example: string; help: string };
const col = (name: string, required = false) => ({ name, required });
export const IMPORTS: Record<string, ImportDef> = {
  accounts: {
    perm: 'accounts.write', columns: [col('code', true), col('name', true), col('type', true), col('cash_flow'), col('archived')],
    example: 'code,name,type,cash_flow,archived\r\n1010,Savings,asset,cash,no\r\n', help: 'Type is one of asset, liability, equity, revenue, expense. cash_flow and archived can be left empty or out; an exported accounts file can be imported as it is.',
  },
  customers: {
    perm: 'sales.write', columns: [col('name', true), col('email'), col('phone'), col('address'), col('tax_id'), col('terms_days'), col('notes')],
    example: 'name,email,phone,address,tax_id,terms_days,notes\r\nAcme Ltd,ap@acme.test,,,,30,\r\n', help: 'Payment terms default to 30 days.',
  },
  vendors: {
    perm: 'sales.write', columns: [col('name', true), col('email'), col('phone'), col('address'), col('tax_id'), col('terms_days'), col('notes')],
    example: 'name,email,phone,address,tax_id,terms_days,notes\r\nPaper Mill Inc,,,,,30,\r\n', help: 'Payment terms default to 30 days.',
  },
  open_invoices: {
    perm: 'sales.write', columns: [col('customer', true), col('issue_date', true), col('amount', true), col('revenue_account'), col('reference'), col('due_date'), col('description')],
    example: 'customer,issue_date,due_date,reference,description,amount,revenue_account\r\nAcme Ltd,2025-11-30,2025-12-30,A-1001,Balance brought forward,1250.00,4000\r\n',
    help: 'Customers must exist already (import them first). Each row becomes one posted invoice for the amount still owed, dated in the past. Leave revenue_account empty for balances brought forward: they are then taken against an "Opening balance equity" account (3900, made for you) and never show as sales. Name a revenue account only if you want the amount to count as that period\'s sales.',
  },
  open_bills: {
    perm: 'sales.write', columns: [col('vendor', true), col('bill_date', true), col('amount', true), col('account'), col('vendor_ref'), col('due_date'), col('description')],
    example: 'vendor,bill_date,due_date,vendor_ref,description,amount,account\r\nPaper Mill Inc,2025-11-20,2025-12-20,PM-77,Balance brought forward,310.00,6100\r\n',
    help: 'Vendors must exist already. Each row becomes one posted bill for the amount still owed, dated in the past. Leave account empty for balances brought forward: they are then taken against an "Opening balance equity" account (3900, made for you) and never show as costs. Name an account only if you want the amount charged to it.',
  },
  tax_rates: {
    perm: 'sales.write', columns: [col('name', true), col('rate_percent', true), col('tax_account', true)],
    example: 'name,rate_percent,tax_account\r\nState sales tax,6.5,2100\r\n',
    help: 'rate_percent is a percentage from 0 to 100 with up to 4 decimals, like 8.25. tax_account is the code of the liability account that holds the tax you owe (the starter chart has 2100, Sales Tax Payable). A rate whose name already exists is refused.',
  },
  payments: {
    perm: 'sales.write', columns: [col('customer', true), col('date', true), col('amount', true), col('account', true), col('invoice'), col('payment'), col('method'), col('reference'), col('memo')],
    example: 'customer,date,invoice,amount,account,method,reference,payment,memo\r\nAcme Ltd,2026-01-15,INV-0001,400.00,1000,check,CHK-1001,,\r\n',
    help: 'Money customers paid against invoices that are already in the books (import open invoices first). Each row pays one invoice, named by its number (INV-0001) or by the reference it was given. Leave invoice empty to keep the amount as the customer\'s credit. Rows that share a payment value are one payment over several invoices (same customer, date, account and method). account is the code of the bank or cash account the money went into. method is cash, check, card, transfer or other (other when empty). A payment cannot be dated before its invoice or take an invoice above what it still owes.',
  },
  bill_payments: {
    perm: 'sales.write', columns: [col('vendor', true), col('date', true), col('amount', true), col('account', true), col('bill'), col('payment'), col('method'), col('reference'), col('memo')],
    example: 'vendor,date,bill,amount,account,method,reference,payment,memo\r\nPaper Mill Inc,2026-01-20,BILL-0001,150.00,1000,check,1001,,\r\n',
    help: 'Money paid to vendors against bills that are already in the books (import open bills first). Each row pays one bill, named by its number (BILL-0001) or by the vendor\'s reference. Leave bill empty to keep the amount as a prepayment to the vendor. Rows that share a payment value are one payment over several bills (same vendor, date, account and method). account is the code of the bank or cash account the money was paid from. method is cash, check, card, transfer or other (other when empty).',
  },
  credit_memos: {
    perm: 'sales.write', columns: [col('customer', true), col('date', true), col('amount', true), col('revenue_account'), col('description'), col('invoice')],
    example: 'customer,date,amount,revenue_account,description,invoice\r\nAcme Ltd,2026-01-10,30.00,,Returned goods,INV-0001\r\n',
    help: 'Each row becomes one posted credit memo, without tax, for the amount the customer is owed back. Customers must exist already. Leave revenue_account empty for credits brought forward: they are then taken against "Opening balance equity" (3900, made for you) and never reduce sales. Name a revenue account only if the credit should reduce that account\'s sales. invoice is optional and only links the memo to that invoice (by number or reference); it does not apply the credit.',
  },
  vendor_credits: {
    perm: 'sales.write', columns: [col('vendor', true), col('date', true), col('amount', true), col('account'), col('vendor_ref'), col('description'), col('bill')],
    example: 'vendor,date,amount,account,vendor_ref,description,bill\r\nPaper Mill Inc,2026-01-12,20.00,,VC-7,Returned goods,BILL-0001\r\n',
    help: 'Each row becomes one posted vendor credit for the amount a vendor owes back. Vendors must exist already. Leave account empty for credits brought forward: they are then taken against "Opening balance equity" (3900, made for you) and never reduce costs. Name an account only if the credit should reduce that account. bill is optional and only links the credit to that bill (by number or vendor reference); it does not apply the credit.',
  },
  journal_entries: {
    perm: 'entries.write', columns: [col('entry', true), col('date', true), col('account', true), col('debit'), col('credit'), col('memo'), col('line_memo')],
    example: 'entry,date,memo,account,debit,credit,line_memo\r\n1,2025-12-31,Opening balances,1000,5000.00,,\r\n1,2025-12-31,Opening balances,3000,,5000.00,\r\n',
    help: 'Rows with the same entry value form one entry. Entries are created as drafts for you to review and post.',
  },
};
const MAX_IMPORT_ROWS = 2000;
export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;

class Rollback extends Error {}

const README = `OPEN BOOKS EXPORT
=================
This folder holds everything in the company file in plain, open formats, so the books can be read without this program.

  manifest.json   what is here, with a SHA-256 fingerprint of every file, and the counts of records
  settings.json   company settings (name, currency, decimal places, number prefixes)
  csv/            one CSV file per kind of record (UTF-8, comma separated, one header row, amounts with a dot as the decimal point)
                  accounts, customers, vendors, tax_rates, invoices, credit_memos, bills, vendor_credits, payments, bill_payments,
                  journal (every journal line of every entry), audit_log (every change, with who and when), attachments (index),
                  bank_statements (index of the statement files)
  attachments/    every attached file, byte for byte as it was stored
  bank-statements/ the original file of every imported bank statement, byte for byte as it was imported

Documents (invoices, credit memos, bills, vendor credits) have one row per line, with the document's number, date, status and total repeated.
A status of "voided" means the document was cancelled; it stays in the books with its number. Journal entries with status "draft" were never posted.
To check a file has not changed, compute its SHA-256 and compare it with manifest.json.
`;

export function createDataIo(ctx: DataIoCtx) {
  const { db, tx, requirePerm } = ctx;
  const logImport = (fingerprint: string, detail: unknown) => ctx.log('imports', fingerprint, 'import', detail);
  const places = () => Number(ctx.getSettings().amountDecimals);
  const label = (prefix: string, n: number | null) => formatDocNumber(prefix, n);

  // ================================================================= CSV export
  type Dataset = { cols: Col[]; rows: () => Row[] };
  const amt = (v: unknown) => fixed(v, places());
  const micro = (c: string) => `CAST(${c} AS TEXT)`;
  const money = (v: unknown) => {
    // stored as 1/1,000,000 units; show with the company's decimal places
    if (v === null || v === undefined) return '';
    const n = BigInt(String(v));
    const neg = n < 0n;
    const a = neg ? -n : n;
    const whole = a / 1_000_000n;
    const frac = (a % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
    return amt(`${neg ? '-' : ''}${whole}${frac ? '.' + frac : ''}`);
  };
  const DATASETS: Record<string, Dataset> = {
    accounts: {
      cols: [{ key: 'code', label: 'code' }, { key: 'name', label: 'name' }, { key: 'type', label: 'type' }, { key: 'cash_flow', label: 'cash_flow' }, { key: 'archived', label: 'archived' }],
      rows: () => db.prepare('SELECT code, name, type, COALESCE(cash_flow, \'\') AS cash_flow, CASE archived WHEN 1 THEN \'yes\' ELSE \'no\' END AS archived FROM accounts ORDER BY code').all() as Row[],
    },
    customers: partyDataset('customers'),
    vendors: partyDataset('vendors'),
    tax_rates: {
      cols: [{ key: 'name', label: 'name' }, { key: 'rate', label: 'rate_percent', num: true }, { key: 'account', label: 'tax_account' }, { key: 'archived', label: 'archived' }],
      rows: () => (db.prepare('SELECT t.name, t.rate_ppm, a.code AS account, t.archived FROM tax_rates t JOIN accounts a ON a.id = t.account_id ORDER BY lower(t.name)').all() as Row[])
        .map((r) => ({ name: r.name, rate: String(Number(r.rate_ppm) / 10000), account: r.account, archived: r.archived ? 'yes' : 'no' })),
    },
    invoices: docDataset('invoices', 'invoice_lines', 'invoice_id', 'customers', 'customer_id', 'issue_date', 'revenue_account_id', 'invoicePrefix', true),
    credit_memos: docDataset('credit_memos', 'credit_memo_lines', 'credit_memo_id', 'customers', 'customer_id', 'date', 'revenue_account_id', 'creditMemoPrefix', true),
    bills: docDataset('bills', 'bill_lines', 'bill_id', 'vendors', 'vendor_id', 'bill_date', 'account_id', 'billPrefix', false),
    vendor_credits: docDataset('vendor_credits', 'vendor_credit_lines', 'vendor_credit_id', 'vendors', 'vendor_id', 'date', 'account_id', 'vendorCreditPrefix', false),
    payments: paymentDataset('payments', 'customers', 'customer_id', 'paymentPrefix', 'applications', 'source_id', "kind IN ('payment','deposit')"),
    bill_payments: paymentDataset('bill_payments', 'vendors', 'vendor_id', 'billPaymentPrefix', 'bill_applications', 'source_id', "kind IN ('payment','prepayment')"),
    journal: {
      cols: [{ key: 'number', label: 'entry_number' }, { key: 'date', label: 'date' }, { key: 'status', label: 'status' }, { key: 'source', label: 'source' }, { key: 'memo', label: 'memo' },
        { key: 'line', label: 'line', num: true }, { key: 'code', label: 'account_code' }, { key: 'name', label: 'account_name' }, { key: 'debit', label: 'debit', num: true }, { key: 'credit', label: 'credit', num: true }, { key: 'line_memo', label: 'line_memo' }],
      rows: () => (db.prepare(`SELECT e.number, e.date, e.status, e.source, e.memo, l.line_no AS line, a.code, a.name, ${micro('l.debit')} AS debit, ${micro('l.credit')} AS credit, l.memo AS line_memo
        FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id JOIN accounts a ON a.id = l.account_id ORDER BY e.date, COALESCE(e.number, 1e18), e.created_at, l.line_no`).all() as Row[])
        .map((r) => ({ ...r, number: r.number ?? '', debit: money(r.debit), credit: money(r.credit) })),
    },
  };
  function partyDataset(table: 'customers' | 'vendors'): Dataset {
    return {
      cols: ['name', 'email', 'phone', 'address', 'tax_id', 'terms_days', 'notes', 'archived'].map((k) => ({ key: k, label: k, num: k === 'terms_days' })),
      rows: () => (db.prepare(`SELECT name, email, phone, address, tax_id, terms_days, notes, archived FROM ${table} ORDER BY lower(name)`).all() as Row[]).map((r) => ({ ...r, archived: r.archived ? 'yes' : 'no' })),
    };
  }
  function docDataset(head: string, lines: string, fk: string, party: string, partyFk: string, dateCol: string, acctCol: string, prefixKey: string, hasTax: boolean): Dataset {
    const cols: Col[] = [{ key: 'label', label: 'number' }, { key: 'party', label: party === 'customers' ? 'customer' : 'vendor' }, { key: 'date', label: 'date' }, { key: 'due', label: 'due_date' }, { key: 'status', label: 'status' },
      { key: 'ref', label: 'reference' }, { key: 'line', label: 'line', num: true }, { key: 'description', label: 'description' }, { key: 'quantity', label: 'quantity', num: true }, { key: 'unit_price', label: 'unit_price', num: true }, ...(hasTax ? [{ key: 'discount', label: 'discount_percent', num: true }] : []),
      { key: 'account', label: 'account_code' }, { key: 'net', label: 'line_amount', num: true }, ...(hasTax ? [{ key: 'tax', label: 'line_tax', num: true }, { key: 'rate', label: 'tax_rate' }, { key: 'incl', label: 'prices_include_tax' }] : []), { key: 'total', label: 'document_total', num: true }];
    const hasDue = head === 'invoices' || head === 'bills';
    const refCol = head === 'invoices' || head === 'credit_memos' ? 'reference' : 'vendor_ref';
    return {
      cols,
      rows: () => (db.prepare(`SELECT h.number, p.name AS party, h.${dateCol} AS date, ${hasDue ? 'h.due_date' : "''"} AS due, h.status, h.${refCol} AS ref, l.line_no AS line, l.description,
          ${micro('l.quantity')} AS quantity, ${micro('l.unit_price')} AS unit_price, a.code AS account, ${micro('l.net')} AS net, ${hasTax ? `l.discount_ppm AS discount_ppm, ${micro('l.tax')} AS tax, COALESCE((SELECT name FROM tax_rates WHERE id = l.tax_rate_id), '') AS rate, h.prices_include_tax AS incl,` : ''} ${micro('h.total')} AS total
        FROM ${head} h JOIN ${party} p ON p.id = h.${partyFk} JOIN ${lines} l ON l.${fk} = h.id JOIN accounts a ON a.id = l.${acctCol} ORDER BY h.${dateCol}, COALESCE(h.number, 1e18), h.created_at, l.line_no`).all() as Row[])
        .map((r) => ({ ...r, label: label(String(ctx.getSettings()[prefixKey]), r.number === null ? null : Number(r.number)), quantity: unitText(r.quantity), unit_price: unitText(r.unit_price), discount: r.discount_ppm === undefined ? undefined : formatPpmAsPercent(BigInt(r.discount_ppm)),
          net: money(r.net), tax: r.tax === undefined ? undefined : money(r.tax), incl: r.incl === undefined ? undefined : (Number(r.incl) === 1 ? 'yes' : 'no'), total: money(r.total) })),
    };
  }
  const unitText = (v: unknown) => { const n = BigInt(String(v)); const w = n / 1_000_000n; const f = (n % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, ''); return `${w}${f ? '.' + f : ''}`; };
  function paymentDataset(head: string, party: string, partyFk: string, prefixKey: string, apps: string, srcCol: string, kinds: string): Dataset {
    return {
      cols: [{ key: 'label', label: 'number' }, { key: 'party', label: party === 'customers' ? 'customer' : 'vendor' }, { key: 'date', label: 'date' }, { key: 'method', label: 'method' }, { key: 'reference', label: 'reference' },
        { key: 'account', label: 'bank_account_code' }, { key: 'amount', label: 'amount', num: true }, { key: 'applied', label: 'applied', num: true }, { key: 'status', label: 'status' }],
      rows: () => (db.prepare(`SELECT h.number, p.name AS party, h.date, h.method, h.reference, a.code AS account, ${micro('h.amount')} AS amount, h.status,
          ${micro(`COALESCE((SELECT SUM(amount) FROM ${apps} WHERE ${srcCol} = h.id AND status = 'active' AND ${kinds}), 0)`)} AS applied
        FROM ${head} h JOIN ${party} p ON p.id = h.${partyFk} JOIN accounts a ON a.id = h.account_id ORDER BY h.date, COALESCE(h.number, 1e18)`).all() as Row[])
        .map((r) => ({ ...r, label: label(String(ctx.getSettings()[prefixKey]), r.number === null ? null : Number(r.number)), amount: money(r.amount), applied: money(r.applied) })),
    };
  }

  /** Report CSVs: flat rows with a section column, so they open cleanly in a spreadsheet. */
  /** The query a report takes. Cash basis exists only where it is built (income statement, balance sheet); anywhere else it is refused, never quietly answered on the accrual basis. */
  function reportQuery(name: string, query: Row): Row {
    const q = Object.fromEntries(Object.entries(query).filter(([k]) => ['from', 'to', 'asOf', 'basis'].includes(k)));
    if (q.basis === 'cash' && !['income_statement', 'balance_sheet'].includes(name))
      throw refuse(422, 'validation_failed', 'The cash basis is available for the income statement and the balance sheet only. Choose the accrual basis for this report.');
    return q;
  }
  const REPORTS: Record<string, (q: Row) => { cols: Col[]; rows: Row[] }> = {
    trial_balance: (q) => {
      const r = ctx.ops().trialBalance(q);
      return { cols: [{ key: 'code', label: 'code' }, { key: 'name', label: 'name' }, { key: 'type', label: 'type' }, { key: 'debit', label: 'debit', num: true }, { key: 'credit', label: 'credit', num: true }],
        rows: [...r.accounts.map((a: Row) => ({ code: a.code, name: a.name, type: a.type, debit: amt(a.debit), credit: amt(a.credit) })), { code: '', name: 'Total', type: '', debit: amt(r.totalDebit), credit: amt(r.totalCredit) }] };
    },
    income_statement: (q) => {
      const r = ctx.ops().incomeStatement(q);
      const rows: Row[] = [...r.revenue.map((a: Row) => ({ section: 'Revenue', code: a.code, name: a.name, amount: amt(a.amount) })), { section: 'Revenue', code: '', name: 'Total revenue', amount: amt(r.totalRevenue) },
        ...r.expenses.map((a: Row) => ({ section: 'Expenses', code: a.code, name: a.name, amount: amt(a.amount) })), { section: 'Expenses', code: '', name: 'Total expenses', amount: amt(r.totalExpenses) }, { section: '', code: '', name: 'Net income', amount: amt(r.netIncome) }];
      return { cols: [{ key: 'section', label: 'section' }, { key: 'code', label: 'code' }, { key: 'name', label: 'name' }, { key: 'amount', label: `amount (${r.basis === 'cash' ? 'cash basis, not GAAP,' : 'accrual basis'} ${r.from} to ${r.to})`, num: true }], rows };
    },
    balance_sheet: (q) => {
      const r = ctx.ops().balanceSheet(q);
      const sec = (s: string, xs: Row[], total: string, tl: string): Row[] => [...xs.map((a) => ({ section: s, code: a.code, name: a.name, amount: amt(a.amount) })), { section: s, code: '', name: tl, amount: amt(total) }];
      return { cols: [{ key: 'section', label: 'section' }, { key: 'code', label: 'code' }, { key: 'name', label: 'name' }, { key: 'amount', label: `amount (${r.basis === 'cash' ? 'cash basis, not GAAP, ' : ''}as of ${r.asOf})`, num: true }],
        rows: [...sec('Assets', r.assets, r.totalAssets, 'Total assets'), ...sec('Liabilities', r.liabilities, r.totalLiabilities, 'Total liabilities'),
          ...sec('Equity', [...r.equity, { code: '', name: 'Current earnings (not yet closed)', amount: r.unclosedEarnings }, ...(r.basis === 'cash' && r.timingDifference !== '0' ? [{ code: '', name: 'Timing difference to cash basis', amount: r.timingDifference }] : [])], r.totalEquity, 'Total equity')] };
    },
    cash_flow: (q) => {
      const r = ctx.ops().cashFlow(q);
      const sec = (s: string, d: Row, tl: string): Row[] => [...d.lines.map((a: Row) => ({ section: s, code: a.code, name: a.kind === 'net_income' ? a.name : `Change in ${a.name}`, amount: amt(a.amount) })), { section: s, code: '', name: tl, amount: amt(d.total) }];
      return { cols: [{ key: 'section', label: 'section' }, { key: 'code', label: 'code' }, { key: 'name', label: 'name' }, { key: 'amount', label: `amount (${r.from} to ${r.to})`, num: true }],
        rows: [...sec('Operating', r.operating, 'Cash from operating activities'), ...sec('Investing', r.investing, 'Cash from investing activities'), ...sec('Financing', r.financing, 'Cash from financing activities'),
          { section: '', code: '', name: 'Net change in cash', amount: amt(r.netChange) }, { section: '', code: '', name: 'Cash at the start', amount: amt(r.openingCash) }, { section: '', code: '', name: 'Cash at the end', amount: amt(r.closingCash) }] };
    },
    sales_tax: (q) => {
      const r = ctx.ops().salesTaxSummary(q);
      return { cols: ['name', 'rate_percent', 'taxable_sales', 'tax_charged', 'credit_memos', 'tax_credited', 'net_taxable', 'net_tax_due'].map((k, i) => ({ key: k, label: k, num: i > 0 })),
        rows: r.rates.map((t: Row) => ({ name: t.name, rate_percent: t.ratePercent, taxable_sales: amt(t.taxableSales), tax_charged: amt(t.taxCharged), credit_memos: amt(t.creditNet), tax_credited: amt(t.creditTax), net_taxable: amt(t.netTaxable), net_tax_due: amt(t.netTax) })) };
    },
    ar_aging: (q) => aging(ctx.ops().arAging(q.asOf as string | undefined), 'customers', 'customerName', 'owed'),
    ap_aging: (q) => aging(ctx.ops().apAging(q.asOf as string | undefined), 'vendors', 'vendorName', 'owed'),
  };
  function aging(r: Row, listKey: string, nameKey: string, owedKey: string) {
    const ks = ['current', 'days1to30', 'days31to60', 'days61to90', 'over90', owedKey];
    return { cols: [{ key: 'name', label: listKey === 'customers' ? 'customer' : 'vendor' }, ...ks.map((k) => ({ key: k, label: k === owedKey ? 'owed' : k, num: true }))],
      rows: [...r[listKey].map((c: Row) => ({ name: c[nameKey], ...Object.fromEntries(ks.map((k) => [k, amt(c[k])])) })), { name: 'Total', ...Object.fromEntries(ks.map((k) => [k, amt(r.totals[k])])) }] };
  }

  const exportNames = () => ({ records: Object.keys(DATASETS), reports: Object.keys(REPORTS) });
  function exportCsv(name: string, query: Row = {}) {
    requirePerm('data.export'); // reading a screen is one thing; taking whole tables out is another
    const ds = DATASETS[name];
    if (ds) return { filename: `${name}.csv`, csv: toCsv(ds.cols, ds.rows()) };
    const rp = REPORTS[name];
    if (!rp) throw refuse(404, 'not_found', `There is no export called "${name}".`);
    const r = rp(reportQuery(name, query));
    return { filename: `${name}.csv`, csv: toCsv(r.cols, r.rows) };
  }

  /** A report described for a PDF or an Excel file (needs the same right as the CSV). */
  function exportReportDoc(name: string, query: Row = {}): ReportDoc {
    requirePerm('data.export');
    const rp = REPORTS[name];
    if (!rp || !reportTitle(name)) throw refuse(404, 'not_found', `There is no report called "${name}".`);
    const q = reportQuery(name, query);
    const st = ctx.getSettings() as Row;
    const subtitle: string[] = [];
    if (name === 'ar_aging' || name === 'ap_aging') subtitle.push(`As of ${(name === 'ar_aging' ? ctx.ops().arAging(q.asOf) : ctx.ops().apAging(q.asOf)).asOf}`);
    if (name === 'trial_balance') subtitle.push(q.asOf ? `As of ${q.asOf}` : 'All posted entries to date');
    if (name === 'sales_tax') { const t = ctx.ops().salesTaxSummary(q); subtitle.push(`${t.from} to ${t.to}`); }
    const doc = buildReportDoc(name, rp(q), { company: String(st.name ?? ''), currency: String(st.currency ?? ''), decimals: places(), madeOn: new Date().toISOString().slice(0, 10), subtitle, format: { amountDecimals: places(), numberFormat: st.numberFormat as 'us' | 'eu' | 'plain', dateFormat: String(st.dateFormat ?? 'YYYY-MM-DD') }, party: name === 'ar_aging' ? 'Customer' : name === 'ap_aging' ? 'Vendor' : undefined });
    if (name === 'balance_sheet') { // the screen's closing line and its balanced check, which the CSV has no row for
      const b = ctx.ops().balanceSheet(q);
      doc.rows.push({ kind: 'total', cells: { name: 'Total liabilities and equity', amount: amt(b.totalLiabilitiesAndEquity) } });
      doc.notes.push(b.balanced ? 'The balance sheet balances.' : `Out of balance by ${amt(b.difference)}.`);
    }
    doc.logo = ctx.logoForPdf();
    return doc;
  }

  // ================================================================= full open export
  function exportFull(input?: unknown) {
    requirePerm('files.manage');
    const pw = input && typeof input === 'object' ? (input as { password?: unknown }).password : undefined;
    if (pw !== undefined && pw !== null && pw !== '') {
      const bad = typeof pw === 'string' ? passwordIssue(pw) : 'Password must be text';
      if (bad) throw refuse(422, 'validation_failed', bad, [{ path: 'password', message: bad }]);
    }
    const password = typeof pw === 'string' && pw !== '' ? pw : null;
    const files: { name: string; data: Buffer }[] = [];
    const add = (name: string, data: string | Buffer) => files.push({ name, data: Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8') });
    const counts: Record<string, number> = {};
    for (const [name, ds] of Object.entries(DATASETS)) { const rows = ds.rows(); counts[name] = rows.length; add(`csv/${name}.csv`, toCsv(ds.cols, rows)); }
    const audit = db.prepare('SELECT id, at, user_id, device_id, table_name, record_id, action, detail FROM change_log ORDER BY id').all() as Row[];
    counts.audit_log = audit.length;
    add('csv/audit_log.csv', toCsv(['id', 'at', 'user_id', 'device_id', 'table_name', 'record_id', 'action', 'detail'].map((k) => ({ key: k, label: k })), audit));
    const atts = db.prepare('SELECT id, parent_kind, parent_id, filename, content_type, size, sha256, created_at FROM attachments ORDER BY created_at').all() as Row[];
    const used = new Set<string>();
    const index: Row[] = [];
    for (const a of atts) {
      const data = db.prepare('SELECT data FROM attachments WHERE id = ?').get(a.id) as Row;
      const bytes = Buffer.from(data.data as Buffer);
      if (createHash('sha256').update(bytes).digest('hex') !== a.sha256) throw refuse(500, 'attachment_corrupt', `The attached file "${a.filename}" no longer matches what was stored, so the export was stopped. Restore a backup to recover it.`);
      let path = `attachments/${a.id.slice(0, 8)}-${String(a.filename).replace(/[^A-Za-z0-9._ -]/g, '_')}`;
      while (used.has(path)) path += '_';
      used.add(path);
      add(path, bytes);
      index.push({ ...a, path });
    }
    counts.attachments = atts.length;
    // The original file of each imported bank statement is kept inside its row (not in attachments), so it is added here, same right, same check.
    const stmts = db.prepare('SELECT s.id, s.account_id, a.code AS account_code, s.source, s.filename, s.sha256, length(s.file_data) AS size, s.period_from, s.period_to, s.line_count, s.created_at FROM bank_statements s JOIN accounts a ON a.id = s.account_id ORDER BY s.created_at, s.id').all() as Row[];
    const stIndex: Row[] = [];
    for (const st of stmts) {
      const data = db.prepare('SELECT file_data FROM bank_statements WHERE id = ?').get(st.id) as Row;
      const bytes = Buffer.from(data.file_data as Buffer);
      if (createHash('sha256').update(bytes).digest('hex') !== st.sha256) throw refuse(500, 'statement_file_corrupt', `The bank statement file "${st.filename}" no longer matches what was imported, so the export was stopped. Restore a backup to recover it.`);
      let path = `bank-statements/${String(st.id).slice(0, 8)}-${String(st.filename).replace(/[^A-Za-z0-9._ -]/g, '_').replace(/\.{2,}/g, '.')}`;
      while (used.has(path)) path += '_';
      used.add(path);
      add(path, bytes);
      stIndex.push({ id: st.id, account_id: st.account_id, account_code: st.account_code, filename: st.filename, source: st.source, size: st.size, sha256: st.sha256, period_from: st.period_from, period_to: st.period_to, line_count: st.line_count, imported_at: st.created_at, path });
    }
    counts.bank_statements = stmts.length;
    add('csv/bank_statements.csv', toCsv(['id', 'account_id', 'account_code', 'filename', 'source', 'size', 'sha256', 'period_from', 'period_to', 'line_count', 'imported_at', 'path'].map((k) => ({ key: k, label: k })), stIndex));
    add('csv/attachments.csv', toCsv(['id', 'parent_kind', 'parent_id', 'filename', 'content_type', 'size', 'sha256', 'created_at', 'path'].map((k) => ({ key: k, label: k })), index));
    const settings = ctx.getSettings();
    add('settings.json', JSON.stringify(settings, null, 2));
    add('README.txt', README);
    const manifest = {
      format: 'open-books-export', version: 1, exportedAt: ctx.now(), company: settings.name, currency: settings.currency, amountDecimals: settings.amountDecimals,
      schemaVersion: (db.prepare('PRAGMA user_version').get() as Row).user_version, counts,
      files: files.map((f) => ({ path: f.name, bytes: f.data.length, sha256: createHash('sha256').update(f.data).digest('hex') })),
    };
    add('manifest.json', JSON.stringify(manifest, null, 2));
    const stamp = ctx.today();
    const zipped = zip(files);
    return password ? { filename: `books-export-${stamp}.zip.obx`, bytes: sealExport(zipped, password), sealed: true } : { filename: `books-export-${stamp}.zip`, bytes: zipped, sealed: false };
  }

  // ================================================================= import
  const norm = (h: string) => h.trim().toLowerCase().replace(/[\s-]+/g, '_');
  const findOne = (sql: string, ...p: unknown[]) => db.prepare(sql).get(...p) as Row | undefined;
  const need = (v: string, what: string) => { if (!v.trim()) throw new Error(`${what} is required`); return v.trim(); };

  function describe(e: unknown): string {
    if (e instanceof ApiError) {
      const extra = (e.issues ?? []).map((i) => i.message).filter((m) => m && !e.message.includes(m));
      return extra.length ? `${e.message}: ${[...new Set(extra)].join('; ')}` : e.message;
    }
    return e instanceof Error ? e.message.replace(/^.*?:\s*/, '') : 'Unknown problem';
  }

  function rowAction(kind: string): (r: Record<string, string>, ctxRows?: Record<string, string>[]) => string {
    const o = ctx.ops();
    // Balances brought forward: the document is made against a clearing account, and one balancing entry moves the same amount to Opening balance equity,
    // so nothing shows as sales or cost. Only ordinary engine operations are used, so every safeguard applies; a row that fails undoes the accounts too.
    const ensureAccount = (code: string, name: string, type: 'equity' | 'revenue' | 'expense') => {
      const a = findOne('SELECT id, name, type, archived FROM accounts WHERE code = ?', code);
      if (a && (a.type !== type || a.archived === 1)) throw new Error(`Account code ${code} is already used for "${a.name}" (${a.archived === 1 ? 'archived' : a.type}). Balances brought forward need ${code} for "${name}", so rename or renumber that account, or name a revenue or expense account in the file.`);
      if (!a) o.createAccount({ code, name, type });
      return findOne('SELECT id FROM accounts WHERE code = ?', code)!.id as string;
    };
    const balanceToOpeningEquity = (date: string, amount: string, clearing: string, equity: string, creditEquity: boolean) => {
      const lines = creditEquity
        ? [{ accountId: clearing, debit: amount, credit: '0' }, { accountId: equity, debit: '0', credit: amount }]
        : [{ accountId: equity, debit: amount, credit: '0' }, { accountId: clearing, debit: '0', credit: amount }];
      o.postEntry(o.createDraft({ date, memo: 'Balance brought forward to Opening balance equity', lines }).id);
    };
    const acctByCode = (code: string) => {
      const a = findOne('SELECT id FROM accounts WHERE code = ?', need(code, 'The account code'));
      if (!a) throw new Error(`No account with code ${code.trim()}`);
      return a.id as string;
    };
    switch (kind) {
      case 'accounts': return (r) => {
        const archived = (r.archived ?? '').trim().toLowerCase();
        if (!['', 'no', 'yes'].includes(archived)) throw new Error('archived must be yes, no or empty');
        const cashFlow = (r.cash_flow ?? '').trim().toLowerCase();
        const made = o.createAccount({ code: r.code, name: r.name, type: r.type, ...(cashFlow ? { cashFlow } : {}) }) as { id: string };
        if (archived === 'yes') o.setArchived(made.id, true);
        return `${r.code} ${r.name}`;
      };
      case 'customers': case 'vendors': return (r) => {
        const body = { name: r.name, email: r.email ?? '', phone: r.phone ?? '', address: r.address ?? '', taxId: r.tax_id ?? '', termsDays: r.terms_days ? Number(r.terms_days) : 30, notes: r.notes ?? '' };
        if (r.terms_days && !/^\d{1,3}$/.test(r.terms_days.trim())) throw new Error('terms_days must be a whole number of days');
        (kind === 'customers' ? o.createCustomer : o.createVendor)(body);
        return r.name;
      };
      case 'open_invoices': return (r) => {
        const c = findOne('SELECT id FROM customers WHERE lower(name) = lower(?)', need(r.customer, 'The customer'));
        if (!c) throw new Error(`Customer "${r.customer.trim()}" does not exist. Import customers first.`);
        const opening = !(r.revenue_account ?? '').trim();
        const equity = opening ? ensureAccount('3900', 'Opening balance equity', 'equity') : null;
        const clearing = opening ? ensureAccount('4990', 'Opening balances clearing (sales)', 'revenue') : null;
        const d = o.createInvoiceDraft({ customerId: c.id, issueDate: r.issue_date, dueDate: r.due_date || undefined, reference: r.reference ?? '', memo: 'Imported open balance',
          lines: [{ description: r.description?.trim() || 'Balance brought forward', quantity: '1', unitPrice: need(r.amount, 'The amount'), revenueAccountId: opening ? clearing! : acctByCode(r.revenue_account), taxRateId: null }] });
        o.postInvoice(d.id);
        if (opening) balanceToOpeningEquity(r.issue_date, r.amount.trim(), clearing!, equity!, true);
        return `${r.customer} ${r.amount}`;
      };
      case 'open_bills': return (r) => {
        const v = findOne('SELECT id FROM vendors WHERE lower(name) = lower(?)', need(r.vendor, 'The vendor'));
        if (!v) throw new Error(`Vendor "${r.vendor.trim()}" does not exist. Import vendors first.`);
        const opening = !(r.account ?? '').trim();
        const equity = opening ? ensureAccount('3900', 'Opening balance equity', 'equity') : null;
        const clearing = opening ? ensureAccount('6990', 'Opening balances clearing (costs)', 'expense') : null;
        const d = o.createBillDraft({ vendorId: v.id, billDate: r.bill_date, dueDate: r.due_date || undefined, vendorRef: r.vendor_ref ?? '', memo: 'Imported open balance',
          lines: [{ description: r.description?.trim() || 'Balance brought forward', quantity: '1', unitPrice: need(r.amount, 'The amount'), accountId: opening ? clearing! : acctByCode(r.account) }] });
        o.postBill(d.id);
        if (opening) balanceToOpeningEquity(r.bill_date, r.amount.trim(), clearing!, equity!, false);
        return `${r.vendor} ${r.amount}`;
      };
      case 'tax_rates': return (r) => {
        o.createTaxRate({ name: r.name, ratePercent: need(r.rate_percent, 'The rate_percent'), accountId: acctByCode(r.tax_account) });
        return `${r.name} ${r.rate_percent}%`;
      };
      case 'credit_memos': return (r) => {
        const c = findOne('SELECT id FROM customers WHERE lower(name) = lower(?)', need(r.customer, 'The customer'));
        if (!c) throw new Error(`Customer "${r.customer.trim()}" does not exist. Import customers first.`);
        const amount = need(r.amount, 'The amount');
        const related = (r.invoice ?? '').trim() ? docId('invoice', c.id as string, r.customer.trim(), r.invoice) : null;
        const opening = !(r.revenue_account ?? '').trim();
        const equity = opening ? ensureAccount('3900', 'Opening balance equity', 'equity') : null;
        const clearing = opening ? ensureAccount('4990', 'Opening balances clearing (sales)', 'revenue') : null;
        const d = o.createCreditMemoDraft({ customerId: c.id, date: r.date, relatedInvoiceId: related, memo: 'Imported credit memo',
          lines: [{ description: r.description?.trim() || 'Credit brought forward', quantity: '1', unitPrice: amount, revenueAccountId: opening ? clearing! : acctByCode(r.revenue_account), taxRateId: null }] });
        o.postCreditMemo(d.id);
        if (opening) balanceToOpeningEquity(r.date, amount, clearing!, equity!, false);
        return `${r.customer} ${amount}`;
      };
      case 'vendor_credits': return (r) => {
        const v = findOne('SELECT id FROM vendors WHERE lower(name) = lower(?)', need(r.vendor, 'The vendor'));
        if (!v) throw new Error(`Vendor "${r.vendor.trim()}" does not exist. Import vendors first.`);
        const amount = need(r.amount, 'The amount');
        const related = (r.bill ?? '').trim() ? docId('bill', v.id as string, r.vendor.trim(), r.bill) : null;
        const opening = !(r.account ?? '').trim();
        const equity = opening ? ensureAccount('3900', 'Opening balance equity', 'equity') : null;
        const clearing = opening ? ensureAccount('6990', 'Opening balances clearing (costs)', 'expense') : null;
        const d = o.createVendorCreditDraft({ vendorId: v.id, date: r.date, vendorRef: r.vendor_ref ?? '', relatedBillId: related, memo: 'Imported vendor credit',
          lines: [{ description: r.description?.trim() || 'Credit brought forward', quantity: '1', unitPrice: amount, accountId: opening ? clearing! : acctByCode(r.account) }] });
        o.postVendorCredit(d.id);
        if (opening) balanceToOpeningEquity(r.date, amount, clearing!, equity!, true);
        return `${r.vendor} ${amount}`;
      };
      default: throw refuse(404, 'not_found', `There is no import called "${kind}".`);
    }
  }

  /** A posted invoice or bill of one customer or vendor, named by its number as shown (INV-0001) or by the reference it carries. Never guessed: no match or several is a plain problem. */
  function docId(kind: 'invoice' | 'bill', partyId: string, partyName: string, text: string): string {
    const t = text.trim();
    const inv = kind === 'invoice';
    const rows = db.prepare(inv ? 'SELECT id, number, status, reference AS ref FROM invoices WHERE customer_id = ? AND number IS NOT NULL' : 'SELECT id, number, status, vendor_ref AS ref FROM bills WHERE vendor_id = ? AND number IS NOT NULL').all(partyId) as Row[];
    const prefix = String(ctx.getSettings()[inv ? 'invoicePrefix' : 'billPrefix']);
    const byNumber = rows.filter((x) => label(prefix, Number(x.number)).toLowerCase() === t.toLowerCase());
    const found = byNumber.length ? byNumber : rows.filter((x) => x.status === 'posted' && String(x.ref ?? '').trim().toLowerCase() === t.toLowerCase());
    if (found.length === 0) throw new Error(`No ${kind} "${t}" for ${partyName}. Use the ${kind} number (like ${label(prefix, 1)}) or the ${inv ? 'reference' : 'vendor reference'} it was given. It must already be posted.`);
    if (found.length > 1) throw new Error(`More than one ${kind} of ${partyName} has the reference "${t}". Use the ${kind} number instead.`);
    return found[0].id as string;
  }

  const METHODS = ['cash', 'check', 'card', 'transfer', 'other'];
  /** Rows of one payment (one row on its own, or several that share a payment value) made through the same function as the Record payment button. */
  function recordPaymentRows(kind: 'payments' | 'bill_payments', rows: Record<string, string>[]): string {
    const o = ctx.ops();
    const cust = kind === 'payments';
    const partyKey = cust ? 'customer' : 'vendor';
    const docKey = cust ? 'invoice' : 'bill';
    const same = (k: string) => new Set(rows.map((r) => (r[k] ?? '').trim().toLowerCase())).size === 1;
    if (!same(partyKey) || !same('date') || !same('account') || !same('method'))
      throw new Error(`All the rows of one payment must have the same ${partyKey}, date, account and method.`);
    const first = rows[0];
    const name = need(first[partyKey], cust ? 'The customer' : 'The vendor');
    const party = findOne(`SELECT id FROM ${cust ? 'customers' : 'vendors'} WHERE lower(name) = lower(?)`, name);
    if (!party) throw new Error(`${cust ? 'Customer' : 'Vendor'} "${name}" does not exist. Import ${cust ? 'customers' : 'vendors'} first.`);
    const acct = findOne('SELECT id FROM accounts WHERE code = ?', need(first.account, 'The account code'));
    if (!acct) throw new Error(`No account with code ${first.account.trim()}`);
    const method = (first.method ?? '').trim().toLowerCase() || 'other';
    if (!METHODS.includes(method)) throw new Error(`The method "${first.method.trim()}" is not one of ${METHODS.join(', ')}.`);
    let total = 0n;
    const allocations: Record<string, string>[] = [];
    for (const r of rows) {
      const amount = need(r.amount, 'The amount');
      try { total += parseAmount(amount); } catch (e) { throw new Error(`The amount "${amount}" is not a number`); }
      if ((r[docKey] ?? '').trim()) allocations.push({ [cust ? 'invoiceId' : 'billId']: docId(cust ? 'invoice' : 'bill', party.id as string, name, r[docKey]), amount });
    }
    const body = { [cust ? 'customerId' : 'vendorId']: party.id, date: first.date, method, accountId: acct.id, amount: toCanonical(total), allocations,
      reference: rows.map((r) => r.reference).find((x) => x) ?? '', memo: rows.map((r) => r.memo).find((x) => x) ?? '' };
    (cust ? o.recordPayment : o.recordBillPayment)(body);
    return `${name} ${toCanonical(total)}`;
  }

  type ImportResult = {
    kind: string; rows: number; created: number; committed: boolean; errors: { row: number; message: string }[]; preview: string[];
  };
  function runImport(kind: string, csvText: unknown, commit: boolean): ImportResult {
    const def = IMPORTS[kind];
    if (!def) throw refuse(404, 'not_found', `There is no import called "${kind}".`);
    requirePerm(def.perm);
    if (typeof csvText !== 'string' || csvText.trim() === '') throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'csv', message: 'The file is empty' }]);
    if (csvText.length > MAX_IMPORT_BYTES) throw refuse(422, 'file_too_large', 'The file is larger than 5 MB. Split it into smaller files.');
    const table = parseCsv(csvText);
    const head = table[0].map(norm);
    const allowed = new Set(def.columns.map((c) => c.name).concat(kind === 'journal_entries' ? ['memo', 'line_memo'] : []));
    const problems: { row: number; message: string }[] = [];
    for (const c of def.columns) if (c.required && !head.includes(c.name)) problems.push({ row: 1, message: `The file has no "${c.name}" column.` });
    for (const h of head) if (!allowed.has(h)) problems.push({ row: 1, message: `The column "${h}" is not recognised.` });
    if (new Set(head).size !== head.length) problems.push({ row: 1, message: 'Two columns have the same name.' });
    const body = table.slice(1);
    if (body.length === 0) problems.push({ row: 1, message: 'The file has a header but no rows.' });
    if (body.length > MAX_IMPORT_ROWS) problems.push({ row: 1, message: `The file has more than ${MAX_IMPORT_ROWS} rows. Split it into smaller files.` });
    if (problems.length) return { kind, rows: body.length, created: 0, committed: false, errors: problems, preview: [] };
    // The same file twice would post the same money twice. Customers, vendors and accounts already refuse a name or code that exists; entries,
    // open invoices and open bills have no such natural key, so the file as a whole is remembered (spacing and line endings do not matter).
    const remembered = ['journal_entries', 'open_invoices', 'open_bills', 'payments', 'bill_payments', 'credit_memos', 'vendor_credits'].includes(kind);
    const fingerprint = createHash('sha256').update(JSON.stringify([kind, table.map((r) => r.map((c) => c.trim()))])).digest('hex');
    if (remembered) {
      const before = db.prepare("SELECT at FROM change_log WHERE table_name = 'imports' AND record_id = ? ORDER BY id LIMIT 1").get(fingerprint) as Row | undefined;
      if (before) return { kind, rows: body.length, created: 0, committed: false, preview: [], errors: [{ row: 1, message: `This exact file was already imported on ${String(before.at).slice(0, 10)}. Importing it again would duplicate everything in it. If it really is a second copy of the same entries, change something in the file (a memo, for instance) so it is clearly not the same one.` }] };
    }
    const objects = body.map((cells) => { const o: Record<string, string> = {}; head.forEach((h, i) => { o[h] = (cells[i] ?? '').trim(); }); return o; });
    for (let i = 0; i < body.length; i++) if (body[i].length > head.length && body[i].slice(head.length).some((x) => x.trim())) problems.push({ row: i + 2, message: 'This row has more values than the header has columns.' });

    const errors: { row: number; message: string }[] = [...problems];
    const preview: string[] = [];
    let created = 0;
    try {
      tx(() => {
        if (kind === 'journal_entries') {
          const groups = new Map<string, { first: number; rows: Record<string, string>[] }>();
          objects.forEach((r, i) => { const g = groups.get(r.entry) ?? { first: i + 2, rows: [] }; g.rows.push(r); groups.set(r.entry, g); });
          for (const [key, g] of groups) {
            try {
              tx(() => {
                const dates = new Set(g.rows.map((r) => r.date));
                if (dates.size > 1) throw new Error(`Entry ${key} has more than one date`);
                const entry = {
                  date: g.rows[0].date, memo: g.rows.find((r) => r.memo)?.memo ?? '',
                  lines: g.rows.map((r) => {
                    const a = findOne('SELECT id FROM accounts WHERE code = ?', need(r.account, 'The account code'));
                    if (!a) throw new Error(`No account with code ${r.account}`);
                    return { accountId: a.id, debit: r.debit || '0', credit: r.credit || '0', memo: r.line_memo ?? '' };
                  }),
                };
                const check = ctx.ops().previewEntry(entry);
                if (!check.valid) throw new Error(check.issues.map((i) => i.message).join('; '));
                if (!check.balanced) throw new Error(`Debits and credits differ by ${check.difference}`);
                ctx.ops().createDraft(entry);
              });
              created++;
              if (preview.length < 5) preview.push(`Entry ${key}: ${g.rows.length} lines on ${g.rows[0].date}`);
            } catch (e) { errors.push({ row: g.first, message: `Entry ${key}: ${describe(e)}` }); }
          }
        } else if (kind === 'payments' || kind === 'bill_payments') {
          // rows that share a payment value are one payment; a row with none is its own payment
          const groups = new Map<string, { first: number; key: string | null; rows: Record<string, string>[] }>();
          objects.forEach((r, i) => {
            const k = r.payment ? `p:${r.payment.toLowerCase()}` : `row:${i}`;
            const g = groups.get(k) ?? { first: i + 2, key: r.payment || null, rows: [] };
            g.rows.push(r); groups.set(k, g);
          });
          for (const g of groups.values()) {
            try { const s = tx(() => recordPaymentRows(kind, g.rows)); created++; if (preview.length < 5) preview.push(s); }
            catch (e) { errors.push({ row: g.first, message: `${g.key ? `Payment ${g.key}: ` : ''}${describe(e)}` }); }
          }
        } else {
          const act = rowAction(kind);
          objects.forEach((r, i) => {
            try { const s = tx(() => act(r)); created++; if (preview.length < 5) preview.push(s); } catch (e) { errors.push({ row: i + 2, message: describe(e) }); }
          });
        }
        if (commit && errors.length === 0 && remembered) logImport(fingerprint, { kind, rows: objects.length, created }); // inside the same transaction as the import
        if (!commit || errors.length > 0) throw new Rollback();
      });
    } catch (e) { if (!(e instanceof Rollback)) throw e; }
    errors.sort((a, b) => a.row - b.row);
    return { kind, rows: objects.length, created, committed: commit && errors.length === 0, errors, preview };
  }

  const importInfo = () => Object.fromEntries(Object.entries(IMPORTS).map(([k, d]) => [k, { columns: d.columns, example: d.example, help: d.help }]));

  return {
    api: {
      exportNames, exportCsv, exportReportDoc, exportFull,
      importInfo, previewImport: (kind: string, csv: unknown) => runImport(kind, csv, false), runImport: (kind: string, csv: unknown) => runImport(kind, csv, true),
    },
  };
}
