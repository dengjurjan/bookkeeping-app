// Printing the check of a bill payment (KP-7).
//
// A posted bill payment made by check can be printed as a check (a PDF; the person prints it and signs it). The first print takes the next number
// of the account the payment was paid from and records it; the database holds the counter to its rules (check-schema.ts): numbers run in order,
// never repeat, and a voided payment keeps its check number as voided. A second print of the same check needs a confirmation, and every print, the
// first and each after it, is written to the change log. Nothing here ever prints a bank account number.
import { randomUUID } from 'node:crypto';
import type { ZodType } from 'zod';
import type { Db } from './db.ts';
import { ApiError } from './errors.ts';
import { printCheckInput } from '../../shared/src/index.ts';
import { amountInWords } from './check-words.ts';
import { CHECK_MAX_NUMBER } from './check-schema.ts';
import type { CheckPdfData } from './pdf.ts';
import { parseAmount, toCanonical } from '../../shared/src/index.ts';

type Row = Record<string, any>;
export type ChecksCtx = {
  db: Db;
  tx: <T>(fn: () => T) => T;
  validate: <T>(schema: ZodType<T>, input: unknown) => T;
  log: (table: string, recordId: string, action: string, detail: unknown) => void;
  actor: () => string;
  requirePerm: (p: 'read' | 'sales.write') => void;
  now: () => string;
  getSettings: () => any;
  getBillPayment: (id: string) => any;
};

const refuse = (status: number, code: string, message: string) => new ApiError(status, code, message);

export function createChecks(ctx: ChecksCtx) {
  const { db, tx, validate, log, actor, requirePerm, now, getSettings, getBillPayment } = ctx;

  const checkOf = (paymentId: string) => db.prepare('SELECT id, account_id, number, status, issued_at FROM printed_checks WHERE payment_id = ?').get(paymentId) as Row | undefined;
  const counterOf = (accountId: string) => db.prepare('SELECT next_number FROM check_counters WHERE account_id = ?').get(accountId) as Row | undefined;
  const timesPrinted = (checkId: string) => Number((db.prepare("SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'printed_checks' AND record_id = ? AND action = 'print'").get(checkId) as Row).n);

  /** Why this payment cannot have a check printed, in plain words, or null when it can. A voided payment's own check is spoken of separately. */
  function problemOf(p: any, check: Row | undefined): string | null {
    if (p.status === 'voided') return check ? `This payment was voided, so check number ${check.number} is void. Do not use it.` : 'This payment was voided, so no check can be printed for it.';
    if (p.status !== 'posted') return 'Only a posted payment can be printed as a check.';
    if (p.method !== 'check') return `This payment was recorded as "${p.method}", not as a check, so a printed check could pay the vendor twice. Record a new payment made by check instead.`;
    try { amountInWords(p.amount); } catch (e) { return (e as ApiError).message; }
    const a = db.prepare("SELECT code, name, type, archived, cash_flow FROM accounts WHERE id = ?").get(p.accountId) as Row;
    if (a.type !== 'asset' || a.cash_flow !== 'cash' || a.archived === 1)
      return `${a.code} ${a.name} is not an active bank or cash account. Open Accounts and set its cash flow to cash to print checks on it.`;
    return null;
  }

  /** What the Print check dialog shows: who is paid, how much, in words, the number the check has or would get, and whether it can be printed. */
  function info(paymentId: string) {
    requirePerm('read');
    const p = getBillPayment(paymentId);
    const check = checkOf(paymentId);
    const problem = problemOf(p, check);
    const counter = counterOf(p.accountId);
    let words: string | null = null;
    try { words = amountInWords(p.amount); } catch { /* the problem says why */ }
    const used = !!counter && counter.next_number > CHECK_MAX_NUMBER;
    return {
      paymentId, label: p.label as string, payee: p.vendorName as string, date: p.date as string, amount: p.amount as string, amountInWords: words,
      accountId: p.accountId as string, accountName: p.accountName as string,
      check: check ? { number: Number(check.number), status: check.status as 'issued' | 'voided', issuedAt: check.issued_at as string, timesPrinted: timesPrinted(check.id) } : null,
      /** the number the next check on this account will have; null until the account has printed its first check */
      nextNumber: counter ? Number(counter.next_number) : null,
      canPrint: problem === null && !(used && !check) && check?.status !== 'voided',
      problem: problem ?? (used && !check ? 'The check numbers of this account are used up (the last is 99,999,999).' : null),
    };
  }

  /**
   * Takes the check's number (first print) and records the print. Returns what the PDF is made from. The same payment always gets the same number;
   * a second print needs `reprint: true`. A number is never given twice: the counter only moves up, in the database as well as here.
   */
  function print(paymentId: string, input: unknown) {
    requirePerm('sales.write');
    const v = validate(printCheckInput, input ?? {});
    const p = getBillPayment(paymentId);
    const existing = checkOf(paymentId);
    const problem = problemOf(p, existing);
    if (problem) throw refuse(existing?.status === 'voided' || p.status === 'voided' ? 409 : 422, p.status === 'voided' ? 'check_voided' : 'check_not_printable', problem);
    const out = tx(() => {
      let checkId: string; let number: number; let first = false;
      if (existing) {
        if (!v.reprint)
          throw refuse(409, 'check_already_printed', `Check number ${existing.number} was already printed (${timesPrinted(existing.id)} time${timesPrinted(existing.id) === 1 ? '' : 's'}). Printing it again makes another paper check with the same number. Only do that if the first is lost or spoiled, and destroy the first.`);
        checkId = existing.id; number = Number(existing.number);
      } else {
        first = true;
        const counter = counterOf(p.accountId);
        if (!counter) {
          if (v.nextNumber === undefined) throw refuse(422, 'check_number_needed', `Enter the number of the first check in your stock for ${p.accountName}. Check numbers then count up from there.`);
          db.prepare('INSERT INTO check_counters(account_id, next_number, created_by, created_at, updated_at) VALUES (?,?,?,?,?)').run(p.accountId, v.nextNumber, actor(), now(), now());
          log('check_counters', p.accountId, 'start', { accountId: p.accountId, nextNumber: v.nextNumber });
        } else {
          const next = Number(counter.next_number);
          if (v.nextNumber !== undefined && v.nextNumber < next)
            throw refuse(422, 'check_number_used', `Check numbers only go up: number ${v.nextNumber} is already used or passed on this account. The next check is number ${next}. Choose ${next} or higher.`);
          if (next > CHECK_MAX_NUMBER) throw refuse(422, 'check_numbers_used_up', 'The check numbers of this account are used up (the last is 99,999,999).');
          if (v.nextNumber !== undefined && v.nextNumber > next) {
            db.prepare('UPDATE check_counters SET next_number = ?, updated_at = ? WHERE account_id = ?').run(v.nextNumber, now(), p.accountId);
            log('check_counters', p.accountId, 'set_next_number', { accountId: p.accountId, from: next, to: v.nextNumber });
          }
        }
        number = Number((counterOf(p.accountId) as Row).next_number);
        checkId = randomUUID();
        db.prepare("INSERT INTO printed_checks(id, account_id, number, payment_id, status, issued_by, issued_at) VALUES (?,?,?,?, 'issued', ?, ?)").run(checkId, p.accountId, number, paymentId, actor(), now());
      }
      log('printed_checks', checkId, 'print', { number, paymentId, payment: p.label, amount: p.amount, payee: p.vendorName, accountId: p.accountId, first, reprint: !first });
      return { number };
    });
    return { number: out.number, data: pdfData(p, out.number) };
  }

  /** Everything the check PDF shows. The payee's address is the vendor's, if any; nothing about the bank account is printed. */
  function pdfData(p: any, number: number): CheckPdfData {
    const st = getSettings();
    const vendor = db.prepare('SELECT address FROM vendors WHERE id = ?').get(p.vendorId) as Row;
    // the account's name only: its code is the books' own number and could be mistaken for a bank account number
    const account = db.prepare('SELECT name FROM accounts WHERE id = ?').get(p.accountId) as Row;
    const bills = (db.prepare("SELECT a.bill_id, CAST(a.amount AS TEXT) AS amount, b.number, b.vendor_ref, b.bill_date FROM bill_applications a JOIN bills b ON b.id = a.bill_id WHERE a.source_id = ? AND a.kind = 'payment' AND a.status = 'active' ORDER BY b.bill_date, b.number").all(p.id) as Row[])
      .map((b) => ({ label: p.applications.find((x: any) => x.billId === b.bill_id)?.billLabel ?? `Bill ${b.number}`, vendorRef: b.vendor_ref as string, billDate: b.bill_date as string, amount: toCanonical(BigInt(b.amount)) }));
    const applied = bills.reduce((s, b) => s + parseAmount(b.amount), 0n);
    const left = parseAmount(p.amount) - applied;
    return {
      company: { name: st.name, currency: st.currency },
      check: {
        number, date: p.date, payee: p.vendorName, payeeAddress: String(vendor?.address ?? ''), amount: p.amount, amountInWords: amountInWords(p.amount),
        memo: String(p.memo ?? ''), paymentLabel: p.label, accountName: String(account.name), bills, prepayment: left > 0n ? toCanonical(left) : null,
      },
      format: { amountDecimals: st.amountDecimals, unitDecimals: st.unitDecimals, numberFormat: st.numberFormat, dateFormat: st.dateFormat },
    };
  }

  function addChecks(add: (id: string, name: string, ok: boolean, detail: string) => void) {
    const wrong = db.prepare(`SELECT (SELECT COUNT(*) FROM printed_checks c JOIN bill_payments p ON p.id = c.payment_id WHERE (c.status = 'issued' AND p.status <> 'posted') OR (c.status = 'voided' AND p.status <> 'voided')) AS state,
      (SELECT COUNT(*) FROM printed_checks c JOIN check_counters k ON k.account_id = c.account_id WHERE c.number >= k.next_number) AS ahead,
      (SELECT COUNT(*) FROM printed_checks c JOIN bill_payments p ON p.id = c.payment_id WHERE p.account_id <> c.account_id) AS account`).get() as Row;
    const n = Number(wrong.state) + Number(wrong.ahead) + Number(wrong.account);
    add('printed_checks', 'Every printed check belongs to its payment, and no check number is ahead of its counter', n === 0,
      n === 0 ? 'Check numbers and their payments agree' : `${wrong.state} check(s) disagree with their payment's status, ${wrong.ahead} number(s) are at or past the counter, ${wrong.account} are on another account than the payment`);
  }

  return { api: { billPaymentCheck: info }, print, addChecks };
}
