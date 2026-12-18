// KP-1b, second part (docs/PLAN-ADDENDUM.md B3): an entry made for a document (invoice, bill, payment...) must end up with its document.
// SQLite cannot check at the end of a transaction, so the database holds the rule at the moments it can: a ticket is made only for a draft entry of a
// document, the source of an entry never changes, and no further document entry (and no closed period) is allowed while the last one has no document.
// The engine says the same in plain words before the database has to. Direct-SQL attacks for every source.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3-multiple-ciphers';
import { openDb, MIGRATIONS } from '../src/db.ts';
import { DOCUMENT_ENTRY_RULES_MIGRATION } from '../src/document-entry-schema.ts';
import { createService } from '../src/service.ts';

const SOURCES = ['invoice', 'payment', 'credit_memo', 'deposit_application', 'refund', 'write_off', 'bill', 'bill_payment', 'vendor_credit', 'prepayment_application', 'vendor_refund', 'bill_write_off', 'control_clearing'];
const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };

function books(today = '2026-06-30') {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => today });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  let n = 0;
  /** What someone with the file could write: a draft entry that claims a source, balanced, with its ticket if asked. */
  const forge = (source: string, o: { ticket?: boolean; post?: boolean; date?: string } = {}) => {
    const id = `forged-${++n}`;
    db.prepare("INSERT INTO journal_entries(id, date, memo, status, source, created_by, device_id, created_at) VALUES (?, ?, 'x', 'draft', ?, 'user-owner', 'd', '2026-02-10T00:00:00.000Z')").run(id, o.date ?? '2026-02-10', source);
    db.prepare("INSERT INTO journal_lines(id, entry_id, line_no, account_id, debit, credit, memo) VALUES (?, ?, 1, ?, 5, 0, '')").run(`${id}a`, id, acct('1000'));
    db.prepare("INSERT INTO journal_lines(id, entry_id, line_no, account_id, debit, credit, memo) VALUES (?, ?, 2, ?, 0, 5, '')").run(`${id}b`, id, acct('3000'));
    if (o.ticket) db.prepare("INSERT INTO document_entry_tickets(entry_id, created_at) VALUES (?, 'x')").run(id);
    if (o.post) db.prepare("UPDATE journal_entries SET status = 'posted', number = ?, posted_at = 'x', posted_by = 'user-owner' WHERE id = ?").run((db.prepare('SELECT COALESCE(MAX(number), 0) + 1 AS n FROM journal_entries').get() as { n: number }).n, id);
    return id;
  };
  return { db, svc, acct, forge };
}

for (const source of SOURCES) {
  test(`${source}: a posted entry claiming this source with no document stops the next document entry, the next close and the engine`, () => {
    const { db, svc, forge } = books();
    assert.throws(() => forge(source, { post: true, date: '2026-04-10' }), /posted with that document/, 'no ticket, no posting (migration 39)');
    forge(source, { ticket: true, post: true }); // the attacker also writes the ticket: the database cannot see the missing document yet...
    // ...but nothing more is made for a document, and no month closes, until it is dealt with
    assert.throws(() => forge('invoice', { ticket: true, date: '2026-04-10' }), /earlier entry made for a document has no document/);
    assert.throws(() => db.prepare("INSERT INTO periods(key, status, closed_at, closed_by) VALUES ('2026-02', 'closed', 'x', 'user-owner')").run(), /has no document/);
    assert.equal(code(() => svc.closePeriod('2026-02')), 'document_entry_incomplete');
    const customer = svc.createCustomer({ name: 'Acme', termsDays: 30 });
    const accountId = svc.listAccounts().find((a) => a.code === '4000')!.id;
    const inv = svc.createInvoiceDraft({ customerId: customer.id, issueDate: '2026-06-01', lines: [{ description: 'Work', quantity: '1', unitPrice: '10', revenueAccountId: accountId, taxRateId: null }] });
    assert.equal(code(() => svc.postInvoice(inv.id)), 'document_entry_incomplete', 'the engine says it in plain words before the database has to');
    // the health check still names it
    assert.equal(svc.checkBooks().ok, false);
  });
}

test('a ticket is made only for a draft entry of a document, and an entry never changes its source', () => {
  const { db, forge, svc, acct } = books();
  const manual = svc.postEntry(svc.createDraft({ date: '2026-02-10', memo: 'm', lines: [{ accountId: acct('1000'), debit: '5', credit: '0' }, { accountId: acct('3000'), debit: '0', credit: '5' }] }).id) as any;
  assert.throws(() => db.prepare("INSERT INTO document_entry_tickets(entry_id, created_at) VALUES (?, 'x')").run(manual.id), /only for a draft entry of a document/, 'not for a manual entry');
  const draftManual = svc.createDraft({ date: '2026-02-11', memo: 'm', lines: [{ accountId: acct('1000'), debit: '5', credit: '0' }, { accountId: acct('3000'), debit: '0', credit: '5' }] }) as any;
  assert.throws(() => db.prepare("INSERT INTO document_entry_tickets(entry_id, created_at) VALUES (?, 'x')").run(draftManual.id), /only for a draft entry of a document/);
  const posted = forge('invoice', { ticket: true, post: true });
  assert.throws(() => db.prepare("INSERT INTO document_entry_tickets(entry_id, created_at) VALUES (?, 'x')").run(posted), /only for a draft entry of a document|earlier entry made for a document|UNIQUE/);
  // a draft cannot take a document source afterwards, nor a document entry give its source up
  assert.throws(() => db.prepare("UPDATE journal_entries SET source = 'bill' WHERE id = ?").run(draftManual.id), /cannot change/);
  const d = forge('invoice');
  assert.throws(() => db.prepare("UPDATE journal_entries SET source = 'manual' WHERE id = ?").run(d), /cannot change/);
});

test('with the document made in the same step everything works, and one document entry after another is fine', () => {
  const { svc } = books('2026-07-15');
  const customer = svc.createCustomer({ name: 'Acme', termsDays: 30 });
  const accountId = svc.listAccounts().find((a) => a.code === '4000')!.id;
  for (let i = 0; i < 3; i++) {
    const inv = svc.createInvoiceDraft({ customerId: customer.id, issueDate: '2026-06-01', lines: [{ description: 'Work', quantity: '1', unitPrice: '10', revenueAccountId: accountId, taxRateId: null }] });
    svc.postInvoice(inv.id);
  }
  assert.equal(svc.checkBooks().ok, true);
  assert.equal(code(() => svc.closePeriod('2026-06')), 'no error', 'a month with complete document entries closes');
});

test('a file from before this rule opens and works: tickets made earlier are not held to it', () => {
  const raw = new Database(':memory:');
  raw.pragma('foreign_keys = OFF'); // the starting users are made by the program, not by a migration
  const before = MIGRATIONS.indexOf(DOCUMENT_ENTRY_RULES_MIGRATION); // this rule's own migration; later ones are not part of this story
  for (let i = 0; i < before; i++) raw.exec(MIGRATIONS[i]);
  raw.exec("INSERT INTO journal_entries(id, date, memo, status, source, created_by, device_id, created_at) VALUES ('old', '2026-01-10', 'x', 'draft', 'invoice', 'user-owner', 'd', '2026-01-10T00:00:00.000Z')");
  raw.exec("INSERT INTO document_entry_tickets(entry_id, created_at) VALUES ('old', 'x')"); // an earlier ticket whose entry has no document
  raw.exec(MIGRATIONS[before]);
  raw.exec("INSERT INTO journal_entries(id, date, memo, status, source, created_by, device_id, created_at) VALUES ('new', '2026-02-10', 'x', 'draft', 'bill', 'user-owner', 'd', '2026-02-10T00:00:00.000Z')");
  raw.exec("INSERT INTO document_entry_tickets(entry_id, created_at) VALUES ('new', 'x')"); // allowed: the old orphan is before the line drawn by the migration
  assert.throws(() => raw.exec("INSERT INTO journal_entries(id, date, memo, status, source, created_by, device_id, created_at) VALUES ('n2', '2026-02-10', 'x', 'draft', 'bill', 'user-owner', 'd', 'x'); INSERT INTO document_entry_tickets(entry_id, created_at) VALUES ('n2', 'x')"), /earlier entry made for a document has no document/);
  assert.throws(() => raw.exec('UPDATE document_ticket_floor SET last_old = 99'), /kept as it was/);
  assert.throws(() => raw.exec('DELETE FROM document_ticket_floor'), /kept as it was/);
});
