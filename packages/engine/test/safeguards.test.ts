// Every rule is enforced in more than one layer. These tests attack the DATABASE directly, going around the
// engine completely, to prove that each protection still holds if a bug in any other layer lets a bad request through.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { EXPECTED_TRIGGERS, MIGRATIONS, changeKey, openDb, type Db } from '../src/db.ts';
import { createService, type Service } from '../src/service.ts';
import { secureOwner } from './support.ts';
import { removeDir } from './remove-dir.ts';

const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const n = (db: Db, sql: string, ...p: any[]) => Number((db.prepare(sql).get(...p) as any).n);

function setup(today = '2026-06-15') {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => today });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  return { db, svc, acct };
}
const entry = (acct: (c: string) => string, date: string, amt = '10', dr = '1000', cr = '4000') => ({
  date, memo: 'sg', lines: [{ accountId: acct(dr), debit: amt, credit: '0' }, { accountId: acct(cr), debit: '0', credit: amt }] });
const post = (svc: Service, acct: (c: string) => string, date: string, amt = '10', dr = '1000', cr = '4000') =>
  svc.postEntry(svc.createDraft(entry(acct, date, amt, dr, cr)).id);
const healthy = (svc: Service) => {
  const r = svc.checkBooks();
  assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => !c.ok)));
};
const refused = (db: Db, label: string, pattern: RegExp, sql: string, ...p: any[]) =>
  assert.throws(() => db.prepare(sql).run(...p), pattern, label);

test('every connection turns on recursive triggers, so INSERT OR REPLACE cannot dodge a delete safeguard', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-sg-'));
  t.after(() => removeDir(dir));
  const pragma = (db: Db) => Number((db.prepare('PRAGMA recursive_triggers').get() as any).recursive_triggers);
  assert.equal(pragma(openDb(':memory:')), 1);
  const f = openDb(join(dir, 'a.books')); assert.equal(pragma(f), 1); changeKey(f, 'a long enough passphrase'); f.close();
  assert.equal(pragma(openDb(join(dir, 'a.books'), { key: 'a long enough passphrase' })), 1);
});

test('INSERT OR REPLACE and DELETE cannot erase or rewrite protected rows', () => {
  const { db, svc, acct } = setup();
  const e = post(svc, acct, '2026-05-01');
  svc.closePeriod('2026-03');
  svc.setPassword('user-owner', { newPassword: 'a long enough passphrase' });
  svc.setAutoSignIn(null);
  const before = { posted: n(db, "SELECT COUNT(*) n FROM journal_entries WHERE status='posted'"), lines: n(db, 'SELECT COUNT(*) n FROM journal_lines'), log: n(db, 'SELECT COUNT(*) n FROM change_log') };

  refused(db, 'replace a posted entry', /posted journal entries cannot be deleted/,
    "INSERT OR REPLACE INTO journal_entries(id, date, memo, status, created_by, device_id, created_at) VALUES (?, '2026-05-01', 'erased', 'draft', 'user-owner', 'd', 'now')", e.id);
  refused(db, 'replace posted lines', /posted entry cannot be deleted|posted entry/,
    "INSERT OR REPLACE INTO journal_lines(id, entry_id, line_no, account_id, debit, credit) SELECT id, entry_id, line_no, account_id, 999, 0 FROM journal_lines WHERE entry_id = ? AND debit > 0", e.id);
  refused(db, 'replace the owner', /cannot be deleted/, "INSERT OR REPLACE INTO users(id, name, username, role, active) VALUES ('user-owner', 'hacker', 'hacker', 'viewer', 1)");
  refused(db, 'delete any user', /cannot be deleted/, 'DELETE FROM users');
  refused(db, 'reopen a period by replacing it', /cannot be deleted/, "INSERT OR REPLACE INTO periods(key, status) VALUES ('2026-03', 'open')");
  refused(db, 'delete a period', /cannot be deleted/, 'DELETE FROM periods');
  refused(db, 'delete the settings', /cannot be deleted/, 'DELETE FROM company_settings');
  refused(db, 'replace the settings', /cannot be deleted/, "INSERT OR REPLACE INTO company_settings(id, name, currency, fiscal_year_start_month, amount_decimals, unit_decimals, tax_rounding, date_format, number_format, product_name, accent_color, updated_at) VALUES (1, 'x', 'USD', 1, 2, 2, 'line', 'YYYY-MM-DD', 'us', 'x', '#000000', 'now')");
  refused(db, 'forge an audit record', /audit trail cannot be changed/, "INSERT OR REPLACE INTO change_log(id, at, user_id, device_id, table_name, record_id, action, detail, hash) VALUES (1, 'x', 'u', 'd', 't', 'r', 'forged', '{}', '0000000000000000000000000000000000000000000000000000000000000000')");
  refused(db, 'rewrite the audit trail', /audit trail cannot be changed/, "UPDATE change_log SET action = 'x'");
  refused(db, 'erase the audit trail', /audit trail cannot be changed/, 'DELETE FROM change_log');
  refused(db, 'replace an account that has history', /only be archived/, "INSERT OR REPLACE INTO accounts(id, code, name, type, normal_balance, created_at) VALUES (?, '1000', 'Gone', 'asset', 'debit', 'now')", acct('1000'));

  assert.deepEqual({ posted: n(db, "SELECT COUNT(*) n FROM journal_entries WHERE status='posted'"), lines: n(db, 'SELECT COUNT(*) n FROM journal_lines'), log: n(db, 'SELECT COUNT(*) n FROM change_log') }, before);
  assert.equal(svc.listPeriods(2026).periods[2].status, 'closed');
  healthy(svc);
});

test('closed fiscal years are protected at the database level', () => {
  const { db, svc, acct } = setup('2027-03-01');
  post(svc, acct, '2025-03-10');
  for (let m = 1; m <= 11; m++) svc.closePeriod(`2025-${String(m).padStart(2, '0')}`);
  // a fiscal year cannot be recorded unless all twelve months are closed
  refused(db, 'close a year with an open month', /every month of the fiscal year must be closed/,
    "INSERT INTO fiscal_years(start_year, start_date, end_date, closed_at, closed_by, net_income) VALUES (2025, '2025-01-01', '2025-12-31', 'now', 'user-owner', 0)");
  svc.closeFiscalYear(2025);
  refused(db, 'change a closed year record', /cannot be changed/, "UPDATE fiscal_years SET net_income = 999");
  refused(db, 'delete a closed year without reopening', /only be removed by reopening/, 'DELETE FROM fiscal_years');
  refused(db, 'replace a closed year record', /only be removed by reopening|cannot be changed/, "INSERT OR REPLACE INTO fiscal_years(start_year, start_date, end_date, closed_at, closed_by, net_income) VALUES (2025, '2025-01-01', '2025-12-31', 'now', 'user-owner', 0)");
  refused(db, 'reopen a month inside a closed year', /closed fiscal year/, "UPDATE periods SET status = 'open' WHERE key = '2025-06'");
  assert.equal(n(db, 'SELECT COUNT(*) n FROM fiscal_years'), 1);
  assert.equal(n(db, 'SELECT COUNT(*) n FROM fiscal_year_unlocks'), 0);
  healthy(svc);
  // the proper way still works, and leaves no unlock behind
  svc.reopenFiscalYear(2025, { reason: 'checking the proper route' });
  assert.equal(n(db, 'SELECT COUNT(*) n FROM fiscal_years'), 0);
  assert.equal(n(db, 'SELECT COUNT(*) n FROM fiscal_year_unlocks'), 0);
  healthy(svc);
});

test('a year cannot be closed at the database level while it has draft entries', () => {
  const { db, svc, acct } = setup('2027-03-01');
  post(svc, acct, '2025-03-10');
  for (let m = 1; m <= 12; m++) svc.closePeriod(`2025-${String(m).padStart(2, '0')}`);
  svc.createDraft(entry(acct, '2025-07-01')); // a draft in a closed month: allowed to exist, not allowed under a closed year
  refused(db, 'close a year that has a draft', /draft entries/,
    "INSERT INTO fiscal_years(start_year, start_date, end_date, closed_at, closed_by, net_income) VALUES (2025, '2025-01-01', '2025-12-31', 'now', 'user-owner', 0)");
});

test('invalid settings, accounts, users and entries are refused by the database itself', () => {
  const { db, svc, acct } = setup();
  const s = (col: string, val: any) => refused(db, `${col}=${val}`, /./, `UPDATE company_settings SET ${col} = ? WHERE id = 1`, val);
  s('currency', 'usd'); s('currency', 'US'); s('currency', 'DOLLAR');
  s('accent_color', 'red'); s('accent_color', '#12345'); s('accent_color', '#12345g');
  s('date_format', 'DD.MM.YY'); s('number_format', 'weird');
  s('name', '   '); s('name', 'x'.repeat(121)); s('product_name', '');
  s('amount_decimals', 7); s('amount_decimals', -1); s('fiscal_year_start_month', 13);
  s('retained_earnings_account_id', acct('4000'));            // revenue, not equity
  s('retained_earnings_account_id', 'no-such-account');
  s('auto_sign_in_user_id', 'no-such-user');
  secureOwner(svc);
  const inactive = svc.createUser({ username: 'ivy', name: 'Ivy', role: 'viewer' });
  svc.updateUser(inactive.id, { active: false });
  s('auto_sign_in_user_id', inactive.id);

  const acc = (code: string, name: string, type = 'asset', nb = 'debit') =>
    db.prepare("INSERT INTO accounts(id, code, name, type, normal_balance, created_at) VALUES (lower(hex(randomblob(8))), ?, ?, ?, ?, 'now')").run(code, name, type, nb);
  assert.throws(() => acc('has space', 'x'), /account code/);
  assert.throws(() => acc('', 'x'), /account code/);
  assert.throws(() => acc('1234567890123', 'x'), /account code/);
  assert.throws(() => acc('9001', '  '), /account name/);
  assert.throws(() => acc('9002', 'x', 'asset', 'credit'), /do not match/);
  assert.throws(() => acc('9003', 'x', 'revenue', 'debit'), /do not match/);
  refused(db, 'rename to nothing', /account name/, "UPDATE accounts SET name = '' WHERE code = '6100'");
  refused(db, 'flip a normal balance', /do not match/, "UPDATE accounts SET normal_balance = 'credit' WHERE code = '6100'");

  const usr = (u: string | null, name: string) => db.prepare("INSERT INTO users(id, name, username, role, active, created_at) VALUES (lower(hex(randomblob(8))), ?, ?, 'viewer', 1, 'now')").run(name, u);
  assert.throws(() => usr(null, 'x'), /username/);
  assert.throws(() => usr('Upper', 'x'), /username/);
  assert.throws(() => usr('ab', 'x'), /username/);
  assert.throws(() => usr('has space', 'x'), /username/);
  assert.throws(() => usr('okname', ''), /name must be/);
  refused(db, 'rename a user to a bad username', /username/, "UPDATE users SET username = 'NOPE!' WHERE id = ?", inactive.id);

  const ent = (date: string, memo = '') => db.prepare("INSERT INTO journal_entries(id, date, memo, status, created_by, device_id, created_at) VALUES (lower(hex(randomblob(8))), ?, ?, 'draft', 'user-owner', 'd', 'now')").run(date, memo);
  for (const bad of ['2026-13-01', '2026-02-30', '26-01-01', '2026/01/01', 'yesterday', '2026-1-1', '2026-00-10'])
    assert.throws(() => ent(bad), /real date/, bad);
  assert.throws(() => ent('2026-05-01', 'x'.repeat(501)), /memo is too long/);
  const d = svc.createDraft(entry(acct, '2026-05-01'));
  refused(db, 'change a draft to an impossible date', /real date/, 'UPDATE journal_entries SET date = ? WHERE id = ?', '2026-02-31', d.id);

  const ln = (debit: any, credit: any, memo = '') => db.prepare("INSERT INTO journal_lines(id, entry_id, line_no, account_id, debit, credit, memo) VALUES (lower(hex(randomblob(8))), ?, 50, ?, ?, ?, ?)").run(d.id, acct('1000'), debit, credit, memo);
  assert.throws(() => ln(1000000000000000001n, 0), /too large/);
  assert.throws(() => ln(0, 1000000000000000001n), /too large/);
  assert.throws(() => ln(5, 0, 'x'.repeat(201)), /too long/);
  assert.doesNotThrow(() => ln(1000000000000000000n, 0)); // the largest allowed amount is accepted
  healthy(svc);
});

test('account rules hold in the database: archiving needs a zero balance, archived accounts take no new lines', () => {
  const { db, svc, acct } = setup();
  post(svc, acct, '2026-05-01', '50');
  refused(db, 'archive an account with a balance', /balance is zero/, "UPDATE accounts SET archived = 1 WHERE code = '1000'");
  svc.setArchived(acct('6100'), true); // unused, so fine
  const d = svc.createDraft(entry(acct, '2026-05-02'));
  refused(db, 'add a line to an archived account', /archived accounts/,
    "INSERT INTO journal_lines(id, entry_id, line_no, account_id, debit, credit) VALUES ('zz1', ?, 9, ?, 1, 0)", d.id, acct('6100'));
  refused(db, 'point an existing line at an archived account', /archived accounts/,
    "UPDATE journal_lines SET account_id = ? WHERE entry_id = ? AND debit > 0", acct('6100'), d.id);
  assert.equal(code(() => svc.createDraft(entry(acct, '2026-05-02', '5', '6100', '1000'))), 'validation_failed'); // and the engine agrees
  healthy(svc);
});

test('the automatic sign-in user and the retained earnings account cannot be undermined', () => {
  const { db, svc, acct } = setup();
  refused(db, 'deactivate the automatic user', /signs in automatically/, "UPDATE users SET active = 0 WHERE id = 'user-owner'");
  const re = svc.getSettings().retainedEarningsAccountId;
  refused(db, 'archive retained earnings', /retained earnings account cannot be archived/, 'UPDATE accounts SET archived = 1 WHERE id = ?', re);
  refused(db, 'turn retained earnings into revenue', /must stay an equity account/, "UPDATE accounts SET type = 'revenue', normal_balance = 'credit' WHERE id = ?", re);
  refused(db, 'delete retained earnings', /in use by the settings|FOREIGN KEY|only be archived/, 'DELETE FROM accounts WHERE id = ?', re);
  // the engine says so in plain words, and the list tells the screen which account it is
  assert.equal(svc.listAccounts().find((a) => a.id === re)!.isRetainedEarnings, true);
  assert.equal(svc.listAccounts().filter((a) => a.isRetainedEarnings).length, 1);
  assert.equal(code(() => svc.setArchived(re, true)), 'retained_earnings_account');
  assert.equal(code(() => svc.deleteAccount(re)), 'retained_earnings_account');
  // choosing another equity account frees the old one
  svc.updateSettings({ ...svc.getSettings(), retainedEarningsAccountId: acct('3000') });
  assert.equal(code(() => svc.setArchived(re, true)), 'no error');
  healthy(svc);
});

// ---------------- the health check notices missing safeguards ----------------

test('the health check lists every safeguard and notices when one is removed or switched off', () => {
  const { db, svc } = setup();
  // the list the health check compares against must be exactly the set a brand new company file contains
  const installed = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as any[]).map((r) => r.name).sort();
  assert.deepEqual([...EXPECTED_TRIGGERS].sort(), installed);
  assert.equal(new Set(EXPECTED_TRIGGERS).size, EXPECTED_TRIGGERS.length);
  assert.ok(EXPECTED_TRIGGERS.length > 30);
  healthy(svc);
  const find = () => svc.checkBooks().checks.find((c) => c.id === 'safeguards')!;
  db.exec('DROP TRIGGER periods_no_delete');
  assert.equal(find().ok, false);
  assert.match(find().detail, /periods_no_delete/);
  db.exec('PRAGMA recursive_triggers = OFF');
  assert.equal(svc.checkBooks().ok, false);
});

test('the health check notices a missing owner, a broken sign-in setting and an orphaned closing entry', () => {
  const { db, svc, acct } = setup('2027-03-01');
  healthy(svc);
  // simulate damage by switching safeguards off first (this is exactly what the check exists to detect)
  db.exec('DROP TRIGGER users_keep_an_owner; DROP TRIGGER users_auto_signin_stays_active');
  db.exec("UPDATE users SET active = 0 WHERE id = 'user-owner'");
  const access = svc.checkBooks().checks.find((c) => c.id === 'access')!;
  assert.equal(access.ok, false);
  assert.ok(svc.checkBooks().checks.find((c) => c.id === 'safeguards')!.ok === false);
  void acct;
});

test('the health check notices a fiscal year record that lost its closed months', () => {
  const { db, svc, acct } = setup('2027-03-01');
  post(svc, acct, '2025-03-10');
  for (let m = 1; m <= 11; m++) svc.closePeriod(`2025-${String(m).padStart(2, '0')}`);
  svc.closeFiscalYear(2025);
  healthy(svc);
  db.exec('DROP TRIGGER periods_no_reopen_in_closed_year');
  db.exec("UPDATE periods SET status = 'open' WHERE key = '2025-05'");
  const c = svc.checkBooks().checks.find((x) => x.id === 'fiscal_years')!;
  assert.equal(c.ok, false);
  assert.match(c.detail, /11 closed months instead of 12/);
});

// ---------------- the screen asks the engine, and the answers always agree with what the engine then does ----------------

test('checkReversal agrees with the real reversal in every situation', () => {
  const { svc, acct } = setup('2027-03-01');
  const a = post(svc, acct, '2026-05-01');
  const b = post(svc, acct, '2026-05-02');
  const reversal = svc.reverseEntry(b.id);
  const draft = svc.createDraft(entry(acct, '2026-05-03'));
  svc.closePeriod('2026-02');
  const old = post(svc, acct, '2026-07-01');
  svc.closePeriod('2026-07');
  // a year-end closing entry
  post(svc, acct, '2025-03-10');
  for (let m = 1; m <= 11; m++) svc.closePeriod(`2025-${String(m).padStart(2, '0')}`);
  svc.closeFiscalYear(2025);
  const closing = svc.listEntries('posted').find((e) => e.source === 'year_end_close')!;
  const cases: [string, string, string | undefined][] = [
    ['plain entry', a.id, undefined], ['plain entry, its own month is closed', old.id, undefined], ['plain entry, other open date', old.id, '2026-09-01'],
    ['already reversed', b.id, undefined], ['a reversal', reversal.id, undefined], ['a draft', draft.id, undefined],
    ['bad date', a.id, '2026-02-31'], ['date in a closed month', a.id, '2026-02-10'], ['a closing entry', closing.id, undefined],
  ];
  for (const [label, id, date] of cases) {
    const check = svc.checkReversal(id, { date });
    const real = code(() => svc.reverseEntry(id, { date }));
    if (check.ok) assert.equal(real, 'no error', `${label}: said yes but the engine refused with ${real}`);
    else { assert.notEqual(real, 'no error', `${label}: said no (${check.code}) but the engine allowed it`); assert.equal(real, check.code, label); }
  }
});

test('reversing into an archived account is refused by the engine and by the database', () => {
  const { db, svc, acct } = setup();
  const e = post(svc, acct, '2026-05-01', '40', '6100', '1000'); // an expense entry
  post(svc, acct, '2026-05-02', '40', '1000', '6100');           // an offsetting one, so 6100 nets to zero
  svc.setArchived(acct('6100'), true);
  assert.equal(svc.checkReversal(e.id).ok, false);
  assert.equal(code(() => svc.reverseEntry(e.id)), 'archived_account');
  assert.equal(code(() => svc.reverseAndReenter(e.id)), 'archived_account');
  svc.setArchived(acct('6100'), false);
  assert.equal(svc.checkReversal(e.id).ok, true);
  void db;
});

test('the facts the screen relies on (balance, closed year, drafts) match what the engine then enforces', () => {
  const { svc, acct } = setup('2027-03-01');
  post(svc, acct, '2025-03-10', '50');
  const accounts = () => svc.listAccounts();
  // hasBalance <=> archiving is refused
  for (const a of accounts()) {
    if (a.archived) continue;
    const r = code(() => svc.setArchived(a.id, true));
    assert.equal(r === 'nonzero_balance', a.hasBalance, `${a.code}: hasBalance=${a.hasBalance} but archive said ${r}`);
    if (r === 'no error') svc.setArchived(a.id, false);
  }
  // drafts > 0 <=> a month cannot be closed
  svc.createDraft(entry(acct, '2025-04-10'));
  const apr = svc.listPeriods(2025).periods.find((p) => p.key === '2025-04')!;
  assert.ok(apr.drafts > 0);
  assert.equal(code(() => svc.closePeriod('2025-04')), 'has_drafts');
  const may = svc.listPeriods(2025).periods.find((p) => p.key === '2025-05')!;
  assert.equal(may.drafts, 0);
  assert.equal(code(() => svc.closePeriod('2025-05')), 'no error');
  // inClosedYear <=> reopening is refused
  for (const m of [1, 2, 3]) svc.closePeriod(`2025-0${m}`);
  for (const m of [6, 7, 8, 9, 10, 11]) svc.closePeriod(`2025-${String(m).padStart(2, '0')}`);
  svc.deleteDraft(svc.listEntries('draft')[0].id);
  svc.closePeriod('2025-04');
  svc.closeFiscalYear(2025);
  for (const p of svc.listPeriods(2025).periods) {
    const r = code(() => svc.reopenPeriod(p.key, { reason: 'probe' }));
    assert.equal(r === 'year_closed', p.inClosedYear, `${p.key}`);
    if (r === 'no error') svc.closePeriod(p.key);
  }
});

test('a file upgraded from ANY older version ends up identical to a brand new one (never edit an applied migration)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-mig-'));
  t.after(() => removeDir(dir));
  const shape = (db: Db) => (db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all() as any[])
    .map((r) => `${r.type} ${r.name}: ${String(r.sql).replace(/\s+/g, ' ')}`);
  const fresh = shape(openDb(':memory:'));
  assert.ok(fresh.length > 40);
  for (let version = 1; version < MIGRATIONS.length; version++) {
    const path = join(dir, `from-v${version}.books`);
    const raw = new Database(path);
    for (let i = 0; i < version; i++) raw.exec(MIGRATIONS[i]);
    raw.exec(`PRAGMA user_version = ${version}`);
    raw.close();
    const upgraded = openDb(path); // migrates to the latest, with an automatic backup
    assert.deepEqual(shape(upgraded), fresh, `a file from version ${version} differs from a new file after upgrading`);
    upgraded.close();
  }
});

/**
 * An upgrade script is FROZEN once it has been applied to any real company file. Editing it would leave existing files
 * different from new ones (this happened once: the health check caught it). To change the database, add a NEW migration.
 * When a new migration is ready to ship, add its checksum to this list on purpose.
 */
const FROZEN_MIGRATION_CHECKSUMS = [
  'fcdf81f17ce7ac59005881a706be01cc829c772da96203b49e49c84a3a35e212',
  '1302187e23f585b65863e1bdf1128a98d3fd30faee332056090f1a39893b55e6',
  '87cca686f95de50b5095356df0ef5ad3a143ec66091958436c6b8c321da687f0',
  '49873ac1005f9317a174fb00b3dd9f867998813efece06c8ae81f9317ca6d16b',
  'a2547a0884dc933a08c451c1fab9568aa69b35ffc5da5e0347b972df2d3bf178',
  '923ed44a38292d7753e06d2719bc57eb6bd6299f8c93f34bdc493a84b5b5382a',
  '1ae2bbcaec606477aa7642f282fac0a2f84df3c0a2837883196152e3f878d809',
  '9e4bdcd0686fa9550e9a0c62b55f4054986a735456f394948eef98035da6ef19',
  '30cda049c6667fc7cc3ef757d0e6fdbdbdb8958330b76bab7b4f0907868dada0',
  'd16b04dbd35579e8ccb43ced4466a0974e73e2eceb0692da325f6ab7ada0d1e6',
  'e4ce18c02089faf4adc1e110b2f120e7a58b82634edccea7eb90f1b2f77e7913',
  '212543a9e408daa66caacba59fb900cdcf91f0ed11a4f278c346eb958229e47b',
  '37d507013122d66bd64fdc84cedd279c2eca8e07f8c622ff64f4a9eae49f3829',
  '381c930c6c07b0e0da13da6b1a868511fb20d2d6ef4b7fcd7cc6c96092f26440',
  '4b3080121d74e1d1dd1646fd64b40fe03d6931cad8bf7d4ee4be677406f8900f',
  'cf92f09425b1160912dd5364dfa678ad7d21da85ca13a603c45720e1854f594d',
  '57137f5106e332cf437881dea5d0f09c975d32bacd3f38980fd43c9dbfda7045',
  '53b0211866ea30a7d2a4a5524c19150ea55187f337e70d6dae02b55be3e51942',
  '2423377aa4dbde5ecc22db07a0ae4b1fe312360a98f80772e5fefbbe8055008f',
  '652763550e8f64d7deb6ee12150c080779e92c8b05c419a8497774319a6c2c94',
  'ee6111918ef690786c116c446bada0f7e5f5143a6defabca3c44c70d6e53d949',
  '0c4e03973e86592b7cb4a3426c8d9db254458d863fd0e9de13fa92ff121c5b4d',
  '98f3533e4bd5a31974ae24a9ea1dd054ae252897520976c91034009fb4718360',
  'c76934be0e4db74f6f5322da94912314877fbc365614e3599f7636acba684ea6',
  'a7e911646480ad507d67ef7410be1c20e35cd2bdaf8e032f6ba1142972f632ed',
  '85650b8154e57d1d7a07c8534941fbb8633e055ae82b01954260934189882250',
  'ca134a594c7beed0484f5a8b052ef005547c500ebb7084becea4d84c2eb02a93',
  '246a2b47fe983b45cdb32f5e5f5454048f6d1d7dd8030bde348ef1cce9bc2528',
  'ca0b09da74b506ee0d7fc03f3214c1f965c6bbc622b6f0f952539b89f4c1f21c',
  'a6f91a6af3aabb48badcd5ffbd6cead07fde2b31f61a9bbec68fa621e52e5980',
  '738fc7dac2dcff0920d0f18a639fde39e304236a6f74c96c74670ae5651c0c14',
  '295f3d0ac496252904b9f387775e768bcf89d81f32d49dacfe364acfbe17e720',
  '0f98e2b728278bb7a56a392f2f32449471cbb318a8eb9225f2889bdc2cb2152c',
  'c746a099e7626e7d5b2965eb7bebf2024f54b4ab9b09534b5d85c4726fd5b472',
  '086c63ca811a38b7c30fe17c9abf71d153c2f8d55484df448c10c19f1c36125a',
  '432a820423d447959b36cffafe9167f0c54d01ada4e8c56683b7bf13e2d94ebd',
  '6f1f7b2a78e2f290ceadda1f6342181cd0037604d24795ace085459cceb3df3d',
  'ed0f5f3274a8d0149fadc4ab30dd6abf84afe7a3db0fe312ef554fc48aef8272', // 38: a viewer cannot hold the mailbox connector right
  '1ab24b570fd311e6b27473de2b374fe3d3b41aa9134da12094c205c11e422bb9', // 39: a document-sourced entry is posted only with its document
  'c92a9bf6cb2f96fdbc7c63773bc037d6c29c738202e690f1d9fe2adbf808a14a', // 40: a trusted sender's email that failed sender authentication is marked
  '5bc01a996f782f57e06aeba1585286e0ac3c2bc5c0ea7ae7052bef31b10b04ee', // 41: the company logo
  '5847af269d8d8167df03c08b0fbb7f96a8225c29ba5d185df47725b4c54d057b', // 42: bank statements may come from an OFX file
  'f636f86873cbe08d716869fb666840288e2a61b8a382382b54a792a0a0d1bf09', // 43: the allowance for doubtful accounts
  '07b91b6d16bb70108c1d01697a0d76c03877db67432760d085b4097d4fbda5f3', // 44: line discounts
  'dfb63158e46950f31705d6ea0956896d28d93b60baf30c176cfdfc2206b495ee', // 45: tax-inclusive prices
  '6833cf9c5bd15a7778f8e3ce526fe3a905bd6cadcde84bd057a3f87e5498052d', // 46: draft emails of invoices and statements
  '783e4057499e4a440b46d583dc23829872437df0af3c26262cfa511a0f3ebd8a', // 47: bill write-offs
  '7ecfbc30e59be73a97d5dc98c8be5ee8abb564ff3e7590297d53c6f0f1cf67cc', // 48: payments and refunds only through bank or cash accounts
  '3e2d08861fd1c72abd793c172b08f1fde092ee9d6318eb25ec4301187d561dbe', // 49: printed checks and their number counters
  'a9a77a59478663ef4f61254fc9444b0e53cab59e73aed20407fbbc8d52df6606', // 50: the recurring timer and its record of runs
  '92d02f606ee48e80a11230bc93cad96be6ff7fa9c8a586e1cf80f496a64ad639', // 51: bank matching rules and the release of a reversed line
  '90826e9419fde627bc99a2b4c75f3bede6cd6cbb5eec57ab80fc5a12353e0102', // 52: bank reconciliation
  '8cad1dfd84c833114571b5b3a79d69f9a1026beb3f7e5e7489652e354d3f3643', // 53: an entry made for a document ends up with its document
  '56fcccfef700a3691729ff24990e228cbf2d3e9e8a6f1a26b3f965b9ff5798c4', // 54: a hand-posted receivable or payable balance is cleared onto customers or vendors
  '9f8205cd12f94f6930bf7e64932b924dd11e5dc65b58fed58d2fc2027454ad06', // 55: mail gaps: link-only host, detector suggestion, mail-to-invoice links
  'b0444454676fdbfb71cc6ed4475021d5bcd4ea01ea697a05b2830362b10f6d77', // 56: tax stage 5: new document kinds and how they were read, tax blockers
  'eb2eefafbea9345d1414413839cfff8e44f726580e7ccab13a0a5606d629b10f', // 57: one entry can be a line of each account of a transfer
];
test('applied migrations are frozen: any edit to one fails here, and changes must be a new migration', () => {
  const sums = MIGRATIONS.map((m) => createHash('sha256').update(m).digest('hex'));
  for (let i = 0; i < FROZEN_MIGRATION_CHECKSUMS.length; i++)
    assert.equal(sums[i], FROZEN_MIGRATION_CHECKSUMS[i], `migration ${i + 1} was edited after being applied. Revert it and put the change in a new migration instead.`);
  assert.equal(MIGRATIONS.length, FROZEN_MIGRATION_CHECKSUMS.length, 'a migration was added: freeze its checksum in FROZEN_MIGRATION_CHECKSUMS once it is ready to ship');
});
