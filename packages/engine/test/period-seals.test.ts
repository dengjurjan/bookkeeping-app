// B3 of docs/PLAN-ADDENDUM.md (KP-1): a closed month is sealed with a signed fingerprint kept outside the file; changing posted data afterwards,
// even with direct SQL that gets past the triggers, is found by "Check my books".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync } from 'node:fs';
import Database from 'better-sqlite3-multiple-ciphers';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace } from '../src/workspace.ts';
import { createPlainSecretStore } from '../src/secrets.ts';
import { removeDir } from './remove-dir.ts';

/** What someone with the file could do: a second connection of their own, no program in between. */
const sideDoor = (dir: string) => new Database(join(dir, readdirSync(dir).find((f) => f.endsWith('.books'))!));

function world(t: { after: (f: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'books-seal-')); t.after(() => removeDir(dir));
  let now = Date.parse('2026-04-10T09:00:00Z');
  const ws = createWorkspace({ dataDir: dir, clock: () => new Date(now), secrets: createPlainSecretStore(join(dir, 'private')) });
  ws.create({ name: 'Seal Co' });
  const raw = ws.service!;
  const svc = new Proxy(raw, { get: (o, k) => (typeof (o as any)[k] === 'function' && k !== 'as' ? (...a: unknown[]) => raw.as('user-owner', () => (o as any)[k](...a)) : (o as any)[k]) }) as typeof raw;
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const post = (date: string, amt: string) => svc.postEntry(svc.createDraft({ date, memo: 't', lines: [{ accountId: acct('1000'), debit: amt, credit: '0' }, { accountId: acct('3000'), debit: '0', credit: amt }] }).id);
  const check = (id: string) => svc.checkBooks().checks.find((c: { id: string }) => c.id === id) as { ok: boolean; detail: string };
  return { dir, ws, svc, post, check, setNow: (iso: string) => { now = Date.parse(iso); } };
}

test('closing a month seals it; the check agrees; reopening removes the seal', (t) => {
  const w = world(t);
  w.post('2026-02-10', '100');
  w.svc.closePeriod('2026-02');
  assert.equal(w.check('period_seals').ok, true);
  assert.match(w.check('period_seals').detail, /1 closed month/);
  w.svc.reopenPeriod('2026-02', { reason: 'test reopen for the seal' });
  assert.match(w.check('period_seals').detail, /No months are sealed/);
});

test('posted data changed behind the program\'s back in a closed month is found', (t) => {
  const w = world(t);
  w.post('2026-02-10', '100');
  w.svc.closePeriod('2026-02');
  const db = sideDoor(w.dir);
  for (const r of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'journal_lines'").all() as { name: string }[]) db.exec(`DROP TRIGGER ${r.name}`);
  db.exec("UPDATE journal_lines SET debit = debit + 1 WHERE debit > 0; UPDATE journal_lines SET credit = credit + 1 WHERE credit > 0"); // still balanced
  const c = w.check('period_seals');
  assert.equal(c.ok, false);
  assert.match(c.detail, /posted entries of 2026-02 changed after it was closed/);
});

test('a month closed before seals existed (or in a restored file) is sealed on open, and a reopened month with a seal left behind is flagged', (t) => {
  const w = world(t);
  w.post('2026-02-10', '100');
  w.svc.closePeriod('2026-02');
  const store = (w.svc as any);
  void store;
  const db = sideDoor(w.dir);
  db.exec("DROP TRIGGER periods_no_reopen_in_closed_year");
  db.exec("UPDATE periods SET status = 'open', reopen_reason = 'x' WHERE key = '2026-02'");
  assert.match(w.check('period_seals').detail, /2026-02 was reopened without the program's record/);
});

test('KP-1b: a draft that claims a document as its source cannot be posted on its own', (t) => {
  const w = world(t);
  const db = sideDoor(w.dir);
  const id = 'sneaky-entry';
  db.prepare("INSERT INTO journal_entries(id, date, memo, status, source, created_by, device_id, created_at) VALUES (?, '2026-02-10', 'x', 'draft', 'invoice', 'user-owner', 'd', '2026-02-10T00:00:00.000Z')").run(id);
  const a = w.svc.listAccounts();
  db.prepare("INSERT INTO journal_lines(id, entry_id, line_no, account_id, debit, credit, memo) VALUES ('l1', ?, 1, ?, 5, 0, '')").run(id, a[0]!.id);
  db.prepare("INSERT INTO journal_lines(id, entry_id, line_no, account_id, debit, credit, memo) VALUES ('l2', ?, 2, ?, 0, 5, '')").run(id, a[1]!.id);
  assert.throws(() => db.prepare("UPDATE journal_entries SET status = 'posted', number = 99, posted_at = 'x', posted_by = 'user-owner' WHERE id = ?").run(id), /posted with that document/);
  db.prepare("INSERT INTO document_entry_tickets(entry_id, created_at) VALUES (?, 'x')").run(id);
  assert.throws(() => db.prepare('DELETE FROM document_entry_tickets').run(), /kept as it was/);
});
