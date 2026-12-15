// Migration 37: rules the engine already enforced are now refused by the database itself, so a raw write cannot get round them (PLAN.md section 12).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';

const refused = (fn: () => unknown) => { try { fn(); return null; } catch (e: any) { return String(e.message); } };

function world() {
  const db = openDb(':memory:');
  const svc = createService(db);
  const acct = (code: string) => svc.listAccounts().find((a) => a.code === code)!.id;
  const post = () => svc.postEntry(svc.createDraft({ date: '2026-06-01', memo: 'x', lines: [{ accountId: acct('1000'), debit: '10.00', credit: '0' }, { accountId: acct('4000'), debit: '0', credit: '10.00' }] }).id);
  return { db, svc, post };
}

test('an entry is reversed once in the database, and a reversal is never reversed, whatever the engine does', () => {
  const { db, svc, post } = world();
  const e = post();
  const r = svc.reverseEntry(e.id);
  const orig = (db.prepare('SELECT id FROM journal_entries WHERE id = ?').get(e.id) as any).id;
  const raw = (reversalOf: string) => db.prepare(`INSERT INTO journal_entries(id, date, memo, status, reversal_of, source, created_by, device_id, created_at) VALUES ('x' || hex(randomblob(4)), '2026-06-02', 'raw', 'draft', ?, 'reversal', 'user-owner', 'd', '2026-06-30')`).run(reversalOf);
  assert.match(refused(() => raw(orig)) ?? '', /reversed once/);
  const reversalId = (db.prepare('SELECT id FROM journal_entries WHERE reversal_of = ?').get(orig) as any).id;
  assert.match(refused(() => raw(reversalId)) ?? '', /cannot itself be reversed/);
  assert.ok(r, 'the engine path still works');
  // The same rules by UPDATE.
  const other = post();
  const draft = (db.prepare(`INSERT INTO journal_entries(id, date, memo, status, source, created_by, device_id, created_at) VALUES ('dd1', '2026-06-03', 'd', 'draft', 'manual', 'user-owner', 'd', '2026-06-30') RETURNING id`).get() as any).id;
  assert.match(refused(() => db.prepare('UPDATE journal_entries SET reversal_of = ? WHERE id = ?').run(orig, draft)) ?? '', /reversed once/);
  assert.match(refused(() => db.prepare('UPDATE journal_entries SET reversal_of = ? WHERE id = ?').run(reversalId, draft)) ?? '', /cannot itself be reversed/);
  assert.ok(other);
  const health = svc.checkBooks();
  assert.equal(health.checks.find((c: any) => c.id === 'reversals_once')?.ok, true);
});

test('a journal line cannot be updated to an amount over the ceiling or a memo that is too long', () => {
  const { db, post } = world();
  const e = post();
  const line = (db.prepare('SELECT id FROM journal_lines WHERE entry_id = ? LIMIT 1').get(e.id) as any).id;
  // Posted lines are immutable anyway; a draft line is where the update trigger matters.
  const draft = (db.prepare(`INSERT INTO journal_entries(id, date, memo, status, source, created_by, device_id, created_at) VALUES ('dd2', '2026-06-04', 'd', 'draft', 'manual', 'user-owner', 'd', '2026-06-30') RETURNING id`).get() as any).id;
  const acct = (db.prepare('SELECT account_id AS a FROM journal_lines WHERE id = ?').get(line) as any).a;
  db.prepare("INSERT INTO journal_lines(id, entry_id, line_no, account_id, debit, credit, memo) VALUES ('dl1', ?, 1, ?, 1000000, 0, '')").run(draft, acct);
  assert.match(refused(() => db.prepare("UPDATE journal_lines SET debit = 2000000000000000000 WHERE id = 'dl1'").run()) ?? '', /too large/);
  assert.match(refused(() => db.prepare('UPDATE journal_lines SET memo = ? WHERE id = ?').run('x'.repeat(201), 'dl1')) ?? '', /too long/);
  assert.equal(refused(() => db.prepare("UPDATE journal_lines SET memo = 'fine' WHERE id = 'dl1'").run()), null);
});

test('reopening a closed period needs a reason in the database, and the fiscal start month locks once a year is closed', () => {
  const { db } = world();
  db.prepare("INSERT INTO periods(key, status, closed_at, closed_by) VALUES ('2025-01', 'closed', '2026-01-01', 'user-owner') ON CONFLICT(key) DO UPDATE SET status = 'closed'").run();
  assert.match(refused(() => db.prepare("UPDATE periods SET status = 'open' WHERE key = '2025-01'").run()) ?? '', /needs a reason/);
  assert.match(refused(() => db.prepare("UPDATE periods SET status = 'open', reopen_reason = '  ' WHERE key = '2025-01'").run()) ?? '', /needs a reason/);
  assert.equal(refused(() => db.prepare("UPDATE periods SET status = 'open', reopen_reason = 'A late invoice' WHERE key = '2025-01'").run()), null);
  const month = (db.prepare('SELECT fiscal_year_start_month AS m FROM company_settings').get() as any).m;
  assert.equal(refused(() => db.prepare('UPDATE company_settings SET fiscal_year_start_month = ?').run(month === 7 ? 8 : 7)), null, 'free to change while no year is closed');
  db.prepare("UPDATE company_settings SET fiscal_year_start_month = 1").run();
  for (let m = 1; m <= 12; m++) db.prepare("INSERT INTO periods(key, status, closed_at, closed_by) VALUES (?, 'closed', '2026-01-01', 'user-owner') ON CONFLICT(key) DO UPDATE SET status = 'closed'").run(`2025-${String(m).padStart(2, '0')}`);
  db.exec("INSERT INTO fiscal_years(start_year, start_date, end_date, closed_at, closed_by, closing_entry_id, net_income) VALUES (2025, '2025-01-01', '2025-12-31', '2026-01-01', 'user-owner', NULL, 0)");
  assert.match(refused(() => db.prepare('UPDATE company_settings SET fiscal_year_start_month = 4').run()) ?? '', /cannot change once a fiscal year has been closed/);
});
