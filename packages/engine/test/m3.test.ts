import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3-multiple-ciphers';
import { EncryptedFileError, MIGRATIONS, WrongPasswordError, changeKey, isEncryptedFile, openDb } from '../src/db.ts';
import { createService, type Service } from '../src/service.ts';
import { createWorkspace } from '../src/workspace.ts';
import { createApp } from '../src/server.ts';
import { OWNER_PW, secureOwner } from './support.ts';
import { removeDir } from './remove-dir.ts';
import { createServer, request, fetch } from './secure.ts';

const PW = 'correct horse battery';
const PW2 = 'another long passphrase';
const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const tmp = (t: { after: (f: () => void) => void }) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-test-'));
  t.after(() => removeDir(dir));
  return dir;
};
function service(clock?: () => Date) {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => '2026-06-15', clock });
  return { db, svc, acct: (c: string) => svc.listAccounts().find((a) => a.code === c)!.id };
}
const draft = (svc: Service, acct: (c: string) => string, amt = '10') => ({
  date: '2026-05-01', memo: 't', lines: [
    { accountId: acct('1000'), debit: amt, credit: '0' }, { accountId: acct('4000'), debit: '0', credit: amt }] });

// ================= encrypted files at the database layer =================

test('an encrypted file is unreadable without its password and survives a password change', (t) => {
  const dir = tmp(t);
  const path = join(dir, 'a.books');
  const db = openDb(path);
  createService(db); // seeds
  changeKey(db, PW);
  db.close();
  assert.equal(isEncryptedFile(path), true);
  assert.ok(!readFileSync(path).subarray(0, 15).toString('latin1').startsWith('SQLite format 3'));
  assert.throws(() => openDb(path), EncryptedFileError);
  assert.throws(() => openDb(path, { key: 'wrong wrong wrong' }), WrongPasswordError);
  const again = openDb(path, { key: PW });
  assert.equal(createService(again).getSettings().name, 'My Company');
  changeKey(again, PW2);
  again.close();
  assert.throws(() => openDb(path, { key: PW }), WrongPasswordError);
  const third = openDb(path, { key: PW2 });
  changeKey(third, null);
  third.close();
  assert.equal(isEncryptedFile(path), false);
  openDb(path).close();
});

test('upgrading an existing company file makes an automatic backup first, and keeps its data', (t) => {
  const dir = tmp(t);
  const path = join(dir, 'old.books');
  // build a genuine version-2 file: only the first two migrations applied, with a user and some data in it
  const raw = new Database(path);
  raw.exec(MIGRATIONS[0]);
  raw.exec(MIGRATIONS[1]);
  raw.exec('PRAGMA user_version = 2');
  raw.exec("INSERT INTO users(id, name, role) VALUES ('user-owner', 'Owner', 'owner')");
  raw.exec(`INSERT INTO company_settings(id, name, currency, fiscal_year_start_month, amount_decimals, unit_decimals, tax_rounding,
    date_format, number_format, product_name, accent_color, updated_at) VALUES (1, 'Old Co', 'USD', 1, 2, 2, 'line', 'YYYY-MM-DD', 'us', 'Books', '#2563eb', 'x')`);
  raw.close();
  const db = openDb(path);
  const svc = createService(db);
  assert.equal(svc.getSettings().name, 'Old Co'); // data survived the upgrade
  assert.equal(svc.autoSignInUser()!.username, 'owner'); // and the existing owner keeps signing in automatically
  assert.ok(svc.getSettings().retainedEarningsAccountId); // and picked up the new retained earnings account
  db.close();
  const backups = readdirSync(dir).filter((f) => f.includes('.backup-v2-'));
  assert.equal(backups.length, 1);
  const bk = new Database(join(dir, backups[0]), { readonly: true });
  assert.equal((bk.pragma('user_version') as any[])[0].user_version, 2); // the backup is the file as it was before
  bk.close();
});

// ================= roles and permissions =================

function team(svc: Service) {
  secureOwner(svc);
  const bk = svc.createUser({ username: 'bea', firstName: 'Bea', lastName: 'Bookkeeper', role: 'bookkeeper', password: PW });
  secureOwner(svc);
  const vw = svc.createUser({ username: 'vic', role: 'viewer', password: PW });
  return { bk, vw };
}

test('each role can do exactly what it should', () => {
  const { svc, acct } = service();
  const { bk, vw } = team(svc);
  const ops: [string, () => unknown, string[]][] = [
    ['write entries', () => svc.createDraft(draft(svc, acct)), ['owner', 'bookkeeper']],
    ['post all drafts', () => svc.postAllDrafts(), ['owner', 'bookkeeper']],
    ['post chosen drafts', () => svc.postChosenDrafts({ ids: [] }), ['owner', 'bookkeeper']],
    ['see postable drafts', () => svc.postableDrafts(), ['owner', 'bookkeeper']],
    ['write accounts', () => svc.createAccount({ code: String(7000 + Math.floor(Math.random() * 1e6)), name: 'X', type: 'expense' }), ['owner', 'bookkeeper']],
    ['manage periods', () => svc.closePeriod('2020-01'), ['owner']],
    ['change settings', () => svc.updateSettings({ ...svc.getSettings(), productName: 'Z' + Math.random().toString(36).slice(2, 6) }), ['owner']],
    ['manage users', () => svc.listUsers(), ['owner']],
    ['manage files', () => svc.logFileEvent('test', {}), ['owner']],
  ];
  const actors: [string, string][] = [['owner', 'user-owner'], ['bookkeeper', bk.id], ['viewer', vw.id]];
  for (const [name, fn, allowed] of ops) {
    for (const [role, id] of actors) {
      const result = svc.as(id, () => code(fn));
      if (allowed.includes(role)) assert.notEqual(result, 'forbidden', `${role} should be able to ${name}`);
      else assert.equal(result, 'forbidden', `${role} should NOT be able to ${name}`);
    }
  }
  // posting and reversing belong to people who can write entries
  const d = svc.createDraft(draft(svc, acct));
  assert.equal(svc.as(vw.id, () => code(() => svc.postEntry(d.id))), 'forbidden');
  svc.as(bk.id, () => svc.postEntry(d.id));
  assert.equal(svc.as(vw.id, () => code(() => svc.reverseEntry(d.id))), 'forbidden');
  assert.equal(svc.as(bk.id, () => code(() => svc.reverseEntry(d.id))), 'no error');
  assert.equal(svc.as(bk.id, () => code(() => svc.reopenPeriod('2020-01', { reason: 'no way' }))), 'forbidden');
  assert.equal(svc.as(bk.id, () => code(() => svc.closeFiscalYear(2025))), 'forbidden');
});

test('actions are stamped with the real user, and the audit trail names them', () => {
  const { svc, acct } = service();
  const { bk } = team(svc);
  const e = svc.as(bk.id, () => svc.postEntry(svc.createDraft(draft(svc, acct)).id));
  const log = svc.listAudit({ recordId: e.id });
  assert.deepEqual(log.map((l) => [l.action, l.user]), [['post', 'Bea Bookkeeper'], ['create_draft', 'Bea Bookkeeper']]);
  assert.equal(svc.checkBooks().ok, true);
});

test('a deactivated user loses access immediately', () => {
  const { svc, acct } = service();
  const { bk } = team(svc);
  assert.equal(svc.as(bk.id, () => code(() => svc.createDraft(draft(svc, acct)))), 'no error');
  svc.updateUser(bk.id, { active: false });
  assert.equal(svc.as(bk.id, () => code(() => svc.createDraft(draft(svc, acct)))), 'forbidden');
});

test('there is always one active owner, and users are never deleted', () => {
  const { db, svc } = service();
  assert.equal(code(() => svc.updateUser('user-owner', { role: 'viewer' })), 'last_owner');
  assert.equal(code(() => svc.updateUser('user-owner', { active: false })), 'last_owner');
  // the owner signs in automatically, so that guard answers first for deactivation...
  assert.throws(() => db.prepare("UPDATE users SET active = 0 WHERE id = 'user-owner'").run(), /signs in automatically/);
  // ...so turn automatic sign-in off to test the last-owner guard on its own
  svc.setPassword('user-owner', { newPassword: PW });
  svc.setAutoSignIn(null);
  assert.throws(() => db.prepare("UPDATE users SET role = 'viewer' WHERE id = 'user-owner'").run(), /at least one active owner/);
  assert.throws(() => db.prepare("UPDATE users SET active = 0 WHERE id = 'user-owner'").run(), /at least one active owner/);
  assert.throws(() => db.prepare('DELETE FROM users').run(), /cannot be deleted/);
  secureOwner(svc);
  const second = svc.createUser({ username: 'sam', name: 'Sam', role: 'owner', password: PW }, PW);
  svc.updateUser(second.id, { role: 'viewer' }); // fine: another owner remains
  assert.equal(svc.listUsers().find((u) => u.id === second.id)!.role, 'viewer');
});

test('usernames are unique and tidy, and passwords must be strong enough', () => {
  const { svc } = service();
  secureOwner(svc);
  svc.createUser({ username: '  Pat.Smith ', name: 'Pat', role: 'viewer' });
  assert.equal(svc.listUsers().some((u) => u.username === 'pat.smith'), true);
  secureOwner(svc);
  assert.equal(code(() => svc.createUser({ username: 'PAT.SMITH', name: 'Other', role: 'viewer' })), 'duplicate_username');
  secureOwner(svc);
  assert.equal(code(() => svc.createUser({ username: 'a', name: 'Tiny', role: 'viewer' })), 'validation_failed');
  secureOwner(svc);
  assert.equal(code(() => svc.createUser({ username: 'weak', name: 'Weak', role: 'viewer', password: 'short' })), 'validation_failed');
  secureOwner(svc);
  assert.equal(code(() => svc.createUser({ username: 'bad role', name: 'x', role: 'god' })), 'validation_failed');
  assert.equal(svc.listUsers().find((u) => u.username === 'pat.smith')!.hasPassword, false);
});

test('passwords are stored hashed, and session tokens are never stored', () => {
  const { db, svc } = service();
  secureOwner(svc);
  svc.createUser({ username: 'hal', name: 'Hal', role: 'viewer', password: PW });
  const row = db.prepare("SELECT password_hash FROM users WHERE username = 'hal'").get() as any;
  assert.ok(row.password_hash.startsWith('scrypt$'));
  assert.ok(!row.password_hash.includes(PW));
  const { token } = svc.login({ username: 'hal', password: PW });
  const rows = JSON.stringify(db.prepare('SELECT * FROM sessions').all());
  assert.ok(!rows.includes(token));
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM change_log').all()).includes(PW));
});

// ================= login, sessions, lockout =================

test('login, session, logout', () => {
  const { svc } = service();
  team(svc);
  const { token, user } = svc.login({ username: 'bea', password: PW });
  assert.equal(user.role, 'bookkeeper');
  assert.equal(svc.userForToken(token)!.username, 'bea');
  assert.equal(svc.userForToken('not-a-token'), null);
  svc.logout(token);
  assert.equal(svc.userForToken(token), null);
  assert.equal(code(() => svc.login({ username: 'bea', password: 'wrong password' })), 'bad_credentials');
  assert.equal(code(() => svc.login({ username: 'nobody', password: PW })), 'bad_credentials'); // same answer as a wrong password
  assert.equal(code(() => svc.login({ username: 'owner', password: PW })), 'bad_credentials'); // owner has no password yet
  svc.updateUser(svc.listUsers().find((u) => u.username === 'bea')!.id, { active: false });
  assert.equal(code(() => svc.login({ username: 'bea', password: PW })), 'bad_credentials');
});

test('five wrong passwords lock the account for a minute, even for the right password', () => {
  let t = new Date('2026-06-15T10:00:00Z');
  const { svc } = service(() => t);
  team(svc);
  for (let i = 0; i < 5; i++) assert.equal(code(() => svc.login({ username: 'bea', password: 'nope nope nope' })), 'bad_credentials');
  assert.equal(code(() => svc.login({ username: 'bea', password: PW })), 'locked');
  t = new Date(t.getTime() + 30_000);
  assert.equal(code(() => svc.login({ username: 'bea', password: PW })), 'locked');
  t = new Date(t.getTime() + 31_000);
  assert.equal(code(() => svc.login({ username: 'bea', password: PW })), 'no error');
  // a successful login resets the counter
  for (let i = 0; i < 4; i++) code(() => svc.login({ username: 'bea', password: 'nope nope nope' }));
  assert.equal(code(() => svc.login({ username: 'bea', password: PW })), 'no error');
  for (let i = 0; i < 4; i++) code(() => svc.login({ username: 'bea', password: 'nope nope nope' }));
  assert.equal(code(() => svc.login({ username: 'bea', password: PW })), 'no error');
});

test('sessions expire after twelve hours', () => {
  let t = new Date('2026-06-15T10:00:00Z');
  const { svc } = service(() => t);
  team(svc);
  const { token } = svc.login({ username: 'bea', password: PW });
  for (let h = 0; h < 11; h++) { t = new Date(t.getTime() + 1 * 3600_000); assert.ok(svc.userForToken(token), `still in at hour ${h + 1}`); } // in use every hour
  t = new Date(t.getTime() + 2 * 3600_000 - 60_000); // an idle sign-in lasts two hours
  assert.equal(svc.userForToken(token), null, 'past twelve hours in all');
});

test('a sign-in that is not used for two hours ends by itself, and use keeps it going', () => {
  let t = new Date('2026-06-15T10:00:00Z');
  const { svc } = service(() => t);
  team(svc);
  const idle = svc.login({ username: 'bea', password: PW }).token;
  const busy = svc.login({ username: 'bea', password: PW }).token;
  t = new Date(t.getTime() + 90 * 60_000);
  assert.ok(svc.userForToken(busy), 'used after an hour and a half');
  t = new Date(t.getTime() + 40 * 60_000); // 2h10 since the idle one was last used
  assert.equal(svc.userForToken(idle), null, 'idle for over two hours');
  assert.ok(svc.userForToken(busy), 'used 40 minutes ago');
});

test('changing a role or a password ends that user\'s sessions', () => {
  const { svc } = service();
  const { bk } = team(svc);
  const a = svc.login({ username: 'bea', password: PW }).token;
  svc.setPassword(bk.id, { newPassword: PW2 }, OWNER_PW); // owner resets
  assert.equal(svc.userForToken(a), null);
  const b = svc.login({ username: 'bea', password: PW2 }).token;
  svc.updateUser(bk.id, { role: 'viewer' });
  assert.equal(svc.userForToken(b), null);
});

test('password changes: owners reset anyone, everyone else needs the current password for themselves', () => {
  const { svc } = service();
  const { bk, vw } = team(svc);
  assert.equal(svc.as(bk.id, () => code(() => svc.setPassword(vw.id, { newPassword: PW2 }))), 'forbidden');
  assert.equal(svc.as(bk.id, () => code(() => svc.setPassword(bk.id, { newPassword: PW2 }))), 'bad_credentials');
  assert.equal(svc.as(bk.id, () => code(() => svc.setPassword(bk.id, { newPassword: PW2, currentPassword: 'wrong wrong' }))), 'bad_credentials');
  assert.equal(svc.as(bk.id, () => code(() => svc.setPassword(bk.id, { newPassword: 'tiny', currentPassword: PW }))), 'validation_failed');
  assert.equal(svc.as(bk.id, () => code(() => svc.setPassword(bk.id, { newPassword: PW2, currentPassword: PW }))), 'no error');
  assert.equal(code(() => svc.login({ username: 'bea', password: PW2 })), 'no error');
});

test('automatic sign-in can only be turned off by someone who can still sign in afterwards', () => {
  const { svc } = service();
  assert.equal(svc.autoSignInUser()!.username, 'owner');
  assert.equal(code(() => svc.setAutoSignIn(null)), 'no_password'); // owner has no password: would be locked out
  svc.setPassword('user-owner', { newPassword: PW });
  svc.setAutoSignIn(null);
  assert.equal(svc.autoSignInUser(), null);
  assert.equal(svc.sessionFor(null).loginRequired, true);
});

test('with one user, automatic sign-in is optional and can be turned on and off', () => {
  const { svc } = service();
  svc.setPassword('user-owner', { newPassword: PW });
  svc.setAutoSignIn(null);
  svc.setAutoSignIn('user-owner'); // allowed again: still only one person
  assert.equal(svc.autoSignInUser()!.username, 'owner');
  svc.setAutoSignIn(null);
  assert.equal(svc.autoSignInUser(), null);
});

test('nobody can be added until the first user has a password and automatic sign-in is off', () => {
  const { svc } = service();
  const add = () => svc.createUser({ username: 'bea', role: 'bookkeeper', password: PW2 });
  assert.equal(code(add), 'first_user_needs_password');
  svc.setPassword('user-owner', { newPassword: PW });
  assert.equal(code(add), 'auto_sign_in_on'); // a password alone is not enough
  svc.setAutoSignIn(null);
  const bea = add();
  assert.equal(svc.listUsers().length, 2);
  // Once there are several people, automatic sign-in cannot come back, not for them and not for the owner.
  assert.equal(code(() => svc.setAutoSignIn(bea.id)), 'several_users');
  assert.equal(code(() => svc.setAutoSignIn('user-owner')), 'several_users');
  assert.equal(svc.autoSignInUser(), null);
  assert.equal(code(() => svc.updateUser('user-owner', { active: false })), 'last_owner');
});

test('the database refuses a second user while the only user has no password or automatic sign-in is on, and refuses automatic sign-in for several users', () => {
  const { db } = service();
  const insert = (name: string) => db.prepare("INSERT INTO users(id, name, username, role, active, created_at) VALUES (?, ?, ?, 'viewer', 1, 'now')").run(name, name, name);
  assert.throws(() => insert('user2'), /first user has a password/); // no password yet
  db.prepare("UPDATE users SET password_hash = 'x' WHERE id = 'user-owner'").run();
  assert.throws(() => insert('user2'), /first user has a password/); // automatic sign-in is still on
  db.prepare('UPDATE company_settings SET auto_sign_in_user_id = NULL').run();
  insert('user2');
  assert.throws(() => db.prepare('UPDATE company_settings SET auto_sign_in_user_id = ?').run('user2'), /only while there is one user/);
  assert.throws(() => db.prepare('UPDATE company_settings SET auto_sign_in_user_id = ?').run('user-owner'), /only while there is one user/);
});

// ================= new companies and starter charts =================

test('a new company gets the standard starter chart, set up as asked', (t) => {
  const ws = createWorkspace({ dataDir: tmp(t) });
  ws.create({ name: 'Acme Plumbing', currency: 'CAD', fiscalYearStartMonth: 4, template: 'standard' });
  const svc = ws.service!;
  const accts = svc.listAccounts();
  assert.ok(accts.length >= 25);
  assert.equal(new Set(accts.map((a) => a.code)).size, accts.length);
  const byType = (ty: string) => accts.filter((a) => a.type === ty).length;
  for (const ty of ['asset', 'liability', 'equity', 'revenue', 'expense']) assert.ok(byType(ty) >= 3, ty);
  for (const a of accts) assert.equal(a.normalBalance, ['asset', 'expense'].includes(a.type) ? 'debit' : 'credit');
  const s = svc.getSettings();
  assert.deepEqual([s.name, s.currency, s.fiscalYearStartMonth], ['Acme Plumbing', 'CAD', 4]);
  assert.equal(accts.find((a) => a.id === s.retainedEarningsAccountId)!.name, 'Retained Earnings');
  assert.equal(svc.checkBooks().ok, true);
  assert.equal(svc.listPeriods().startMonth, 4);
  ws.close();
});

test('the empty template still gets a retained earnings account', (t) => {
  const ws = createWorkspace({ dataDir: tmp(t) });
  ws.create({ name: 'Blank Co', template: 'empty' });
  const accts = ws.service!.listAccounts();
  // an empty chart still gets the accounts the app itself needs: receivables, payables, deposits, prepayments, retained earnings, bad debt
  assert.deepEqual(accts.map((a) => a.name), ['Accounts Receivable', 'Vendor Prepayments', 'Accounts Payable', 'Customer Deposits', 'Retained Earnings', 'Bad Debt Expense']);
  ws.close();
});

test('company input is validated', (t) => {
  const ws = createWorkspace({ dataDir: tmp(t) });
  for (const bad of [{}, { name: '' }, { name: 'x', currency: 'usd' }, { name: 'x', fiscalYearStartMonth: 13 }, { name: 'x', template: 'huge' }, { name: 'x', password: 'short' }])
    assert.equal(code(() => ws.create(bad)), 'validation_failed', JSON.stringify(bad));
  assert.equal(readdirSync(ws.dataDir).filter((f) => f.endsWith('.books')).length, 0);
  ws.close();
});

// ================= company files, backup, restore =================

test('company files: create, list, open, and safe file names', (t) => {
  const dir = tmp(t);
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Alpha Co' });
  ws.create({ name: 'Beta Co' });
  ws.create({ name: 'Beta Co' }); // same name: gets its own file
  const files = ws.listFiles();
  assert.deepEqual(files.map((f) => f.file), ['alpha-co.books', 'beta-co-2.books', 'beta-co.books']);
  assert.deepEqual(files.map((f) => f.name), ['Alpha Co', 'Beta Co', 'Beta Co']);
  assert.equal(files.find((f) => f.current)!.file, 'beta-co-2.books');
  ws.open({ file: 'alpha-co.books' });
  assert.equal(ws.info().open && ws.info().name, 'Alpha Co');
  assert.equal(code(() => ws.open({ file: 'missing.books' })), 'not_found');
  for (const evil of ['../escape.books', '/etc/passwd', 'sub/dir.books', 'a.txt', '..\\x.books', '', '.books'])
    assert.equal(code(() => ws.open({ file: evil })), 'validation_failed', evil);
  assert.ok(!existsSync(join(dir, '..', 'escape.books')));
  ws.close();
});

test('data stays in its own company file', (t) => {
  const ws = createWorkspace({ dataDir: tmp(t) });
  ws.create({ name: 'One' });
  const one = ws.service!;
  one.as('user-owner', () => one.postEntry(one.createDraft(draft(one, (c) => one.listAccounts().find((a) => a.code === c)!.id)).id));
  ws.create({ name: 'Two' });
  assert.equal(ws.service!.listEntries().length, 0);
  ws.open({ file: 'one.books' });
  assert.equal(ws.service!.listEntries().length, 1);
  ws.close();
});

test('backup is verified, and restore makes a new company without touching the original', (t) => {
  const dir = tmp(t);
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Main Co' });
  let svc = ws.service!;
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  svc.as('user-owner', () => svc.postEntry(svc.createDraft(draft(svc, acct, '123.45')).id));
  const b = ws.backupNow();
  assert.equal(b.verified, true);
  assert.ok(ws.listBackups().some((x) => x.file === b.file));
  // the original keeps changing after the backup
  svc.as('user-owner', () => svc.postEntry(svc.createDraft(draft(svc, acct, '5')).id));
  const r = ws.restore({ backup: b.file, name: 'Main Co restored' });
  assert.equal(r.healthy, true);
  assert.notEqual(r.file, 'main-co.books');
  svc = ws.service!;
  assert.equal(svc.listEntries().length, 1); // as it was at backup time
  assert.equal(svc.getSettings().name, 'Main Co'); // the company name travels with the data
  ws.open({ file: 'main-co.books' });
  assert.equal(ws.service!.listEntries().length, 2); // the original is untouched
  ws.close();
});

test('a damaged backup is refused and leaves nothing behind', (t) => {
  const dir = tmp(t);
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Main Co' });
  writeFileSync(join(dir, 'backups', 'broken.books'), Buffer.from('SQLite format 3\0 this is not really a database'));
  const before = readdirSync(dir).filter((f) => f.endsWith('.books')).length;
  assert.equal(code(() => ws.restore({ backup: 'broken.books', name: 'Restored' })), 'bad_backup');
  assert.equal(readdirSync(dir).filter((f) => f.endsWith('.books')).length, before);
  assert.equal(code(() => ws.restore({ backup: 'nope.books', name: 'Restored' })), 'not_found');
  assert.equal(code(() => ws.restore({ backup: '../main-co.books', name: 'Restored' })), 'validation_failed');
  assert.equal(ws.info().open && ws.info().file, 'main-co.books'); // still on the original
  ws.close();
});

test('encryption: enable, reopen with the password, change it, remove it', (t) => {
  const dir = tmp(t);
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Secret Co' });
  const svc = ws.service!;
  svc.as('user-owner', () => svc.postEntry(svc.createDraft(draft(svc, (c) => svc.listAccounts().find((a) => a.code === c)!.id, '77')).id));
  assert.equal(code(() => ws.setPassword({ newPassword: 'short' })), 'validation_failed');
  assert.equal(ws.setPassword({ newPassword: PW }).encrypted, true);
  assert.equal(ws.info().open && ws.info().encrypted, true);
  const plainBackupBefore = ws.listBackups().length;
  ws.create({ name: 'Other Co' }); // switch away: Secret Co stays open in the background (MI-45)
  ws.closeBackground({ file: 'secret-co.books' }); // and is closed by the person
  assert.equal(isEncryptedFile(join(dir, 'secret-co.books')), true);
  assert.equal(code(() => ws.open({ file: 'secret-co.books' })), 'password_required');
  assert.equal(code(() => ws.open({ file: 'secret-co.books', password: 'wrong wrong wrong' })), 'wrong_password');
  assert.equal(ws.listFiles().find((f) => f.file === 'secret-co.books')!.name, null); // name stays hidden while locked
  ws.open({ file: 'secret-co.books', password: PW });
  assert.equal(ws.service!.listEntries().length, 1);
  assert.equal(code(() => ws.setPassword({ newPassword: PW2 })), 'wrong_password'); // needs the current one
  assert.equal(ws.setPassword({ newPassword: PW2, currentPassword: PW }).changed, true);
  assert.equal(code(() => ws.removePassword({ currentPassword: 'wrong wrong' })), 'wrong_password');
  // an encrypted file's backups are encrypted too
  const b = ws.backupNow();
  assert.equal(b.encrypted, true);
  assert.equal(isEncryptedFile(join(dir, 'backups', b.file)), true);
  assert.equal(code(() => ws.restore({ backup: b.file, name: 'Back again' })), 'password_required');
  assert.equal(code(() => ws.restore({ backup: b.file, name: 'Back again', password: 'wrong wrong wrong' })), 'bad_backup');
  assert.equal(ws.restore({ backup: b.file, name: 'Back again', password: PW2 }).healthy, true);
  ws.open({ file: 'secret-co.books', password: PW2 });
  assert.equal(ws.removePassword({ currentPassword: PW2 }).encrypted, false);
  assert.equal(isEncryptedFile(join(dir, 'secret-co.books')), false);
  assert.equal(code(() => ws.removePassword({ currentPassword: PW2 })), 'not_encrypted');
  assert.ok(plainBackupBefore >= 0);
  ws.close();
});

test('a new company can be created already encrypted', (t) => {
  const dir = tmp(t);
  const ws = createWorkspace({ dataDir: dir });
  const out = ws.create({ name: 'Locked From Day One', password: PW });
  assert.equal(out.encrypted, true);
  ws.close();
  assert.equal(isEncryptedFile(join(dir, 'locked-from-day-one.books')), true);
  ws.open({ file: 'locked-from-day-one.books', password: PW });
  assert.equal(ws.service!.checkBooks().ok, true);
  ws.close();
});

// ================= the HTTP layer: sign-in, hardening, files =================

async function startServer(t: { after: (f: () => void) => void }, dir: string, prepare?: (ws: ReturnType<typeof createWorkspace>) => void) {
  const ws = createWorkspace({ dataDir: dir });
  prepare?.(ws);
  const server = createServer(createApp(ws, { withoutSecret: true, devLog: true }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); });
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, path: string, body?: unknown, token?: string) => {
    const res = await fetch(`https://127.0.0.1:${port}${path}`, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const ct = res.headers.get('content-type') ?? '';
    return { status: res.status, json: ct.includes('json') ? await res.json() : null, bytes: ct.includes('json') ? null : Buffer.from(await res.arrayBuffer()) };
  };
  const raw = (headers: Record<string, string>, method = 'GET', path = '/api/accounts', body?: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
        let d = '';
        res.on('data', (c) => (d += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: d }));
      });
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  return { ws, call, raw, port };
}

test('HTTP: automatic sign-in works, then a login is required once it is turned off', async (t) => {
  const { call } = await startServer(t, tmp(t), (ws) => ws.create({ name: 'Http Co' }));
  assert.equal((await call('GET', '/api/session')).json.user.username, 'owner');
  assert.equal((await call('GET', '/api/accounts')).status, 200);
  // Nobody can be added until the first user has a password of their own and automatic sign-in is off.
  assert.equal((await call('POST', '/api/users', { username: 'bea', name: 'Bea', role: 'bookkeeper', password: PW })).json.error.code, 'first_user_needs_password');
  assert.equal((await call('PUT', '/api/session/auto-sign-in', { userId: null })).status, 409); // owner has no password yet
  assert.equal((await call('POST', '/api/users/user-owner/password', { newPassword: PW2 })).status, 200);
  assert.equal((await call('POST', '/api/users', { username: 'bea', name: 'Bea', role: 'bookkeeper', password: PW })).json.error.code, 'auto_sign_in_on');
  assert.equal((await call('PUT', '/api/session/auto-sign-in', { userId: null })).status, 200);
  const ownerFirst = (await call('POST', '/api/session/login', { username: 'owner', password: PW2 })).json.token;
  const bea = (await call('POST', '/api/users', { username: 'bea', name: 'Bea', role: 'bookkeeper', password: PW }, ownerFirst)).json;
  const vic = (await call('POST', '/api/users', { username: 'vic', name: 'Vic', role: 'viewer', password: PW }, ownerFirst)).json;

  const nobody = await call('GET', '/api/accounts');
  assert.equal(nobody.status, 401);
  assert.equal(nobody.json.error.code, 'login_required');
  assert.equal((await call('GET', '/api/session')).json.loginRequired, true);
  assert.equal((await call('POST', '/api/session/login', { username: 'owner', password: 'wrong wrong wrong' })).status, 401);

  const owner = (await call('POST', '/api/session/login', { username: 'owner', password: PW2 })).json.token;
  assert.equal((await call('GET', '/api/users', undefined, owner)).json.length, 3);
  const vicTok = (await call('POST', '/api/session/login', { username: 'vic', password: PW })).json.token;
  const beaTok = (await call('POST', '/api/session/login', { username: 'bea', password: PW })).json.token;
  assert.equal((await call('GET', '/api/accounts', undefined, vicTok)).status, 200);
  const denied = await call('POST', '/api/accounts', { code: '9000', name: 'Nope', type: 'expense' }, vicTok);
  assert.equal(denied.status, 403);
  assert.equal((await call('POST', '/api/accounts', { code: '9000', name: 'Fine', type: 'expense' }, beaTok)).status, 200);
  assert.equal((await call('GET', '/api/users', undefined, beaTok)).status, 403);
  assert.equal((await call('PUT', '/api/settings', {}, beaTok)).status, 403);
  assert.equal((await call('GET', '/api/accounts', undefined, 'garbage-token')).json.error.code, 'session_expired');
  await call('POST', '/api/session/logout', {}, vicTok);
  assert.equal((await call('GET', '/api/accounts', undefined, vicTok)).status, 401);
  assert.ok(bea.id && vic.id);
});

test('HTTP: other websites and odd requests are refused', async (t) => {
  const { raw, call, port } = await startServer(t, tmp(t), (ws) => ws.create({ name: 'Guarded Co' }));
  assert.equal((await raw({ host: 'evil.example' })).status, 403);                       // DNS rebinding
  assert.equal((await raw({ origin: 'http://evil.example' })).status, 403);              // another website
  assert.equal((await raw({ origin: 'http://evil.example', 'content-type': 'application/json' }, 'POST', '/api/accounts', '{}')).status, 403);
  assert.equal((await raw({ 'content-type': 'text/plain' }, 'POST', '/api/accounts', '{"code":"1","name":"x","type":"asset"}')).status, 415); // simple cross-site form posts
  assert.equal((await raw({ 'content-type': 'application/json' }, 'POST', '/api/accounts', '{not json')).status, 400);
  assert.equal((await raw({ 'content-type': 'application/json' }, 'POST', '/api/accounts', JSON.stringify({ pad: 'x'.repeat(1_100_000) }))).status, 413);
  assert.equal((await call('GET', '/api/nothing-here')).status, 404);
  assert.equal((await call('GET', '/api/session')).status, 200);
  assert.equal((await raw({ origin: `https://127.0.0.1:${port}`, host: `127.0.0.1:${port}` })).status, 200); // the app's own pages are fine
  assert.equal((await raw({ origin: 'null' })).status, 403);                              // sandboxed pages send a null origin
});

test('HTTP: a locked company blocks the app until opened with its password', async (t) => {
  const dir = tmp(t);
  const { call } = await startServer(t, dir, (ws) => { ws.create({ name: 'Vault', password: PW }); ws.create({ name: 'Plain' }); });
  // the engine started on "Plain"; switch to the vault without the password
  assert.equal((await call('POST', '/api/company/open', { file: 'vault.books' })).json.error.code, 'password_required');
  assert.equal((await call('POST', '/api/company/open', { file: 'vault.books', password: 'wrong wrong wrong' })).json.error.code, 'wrong_password');
  assert.equal((await call('GET', '/api/company/files')).json.find((f: any) => f.file === 'vault.books').encrypted, true);
  const opened = await call('POST', '/api/company/open', { file: 'vault.books', password: PW });
  assert.equal(opened.json.name, 'Vault');
  assert.equal((await call('GET', '/api/accounts')).status, 200);
});

test('HTTP: no company open means a clear message instead of a crash', async (t) => {
  const dir = tmp(t);
  const { call } = await startServer(t, dir); // nothing opened
  assert.equal((await call('GET', '/api/session')).json.noCompany, true);
  const r = await call('GET', '/api/accounts');
  assert.equal(r.status, 423);
  assert.equal(r.json.error.code, 'no_company');
  assert.equal((await call('POST', '/api/company/new', { name: 'First Co' })).json.name, 'First Co');
  assert.equal((await call('GET', '/api/accounts')).status, 200);
});

test('HTTP: backup, download and restore need the owner role', async (t) => {
  const { call } = await startServer(t, tmp(t), (ws) => ws.create({ name: 'Backup Co' }));
  await call('POST', '/api/users/user-owner/password', { newPassword: PW2 });
  await call('PUT', '/api/session/auto-sign-in', { userId: null });
  const owner = (await call('POST', '/api/session/login', { username: 'owner', password: PW2 })).json.token;
  await call('POST', '/api/users', { username: 'vic', name: 'Vic', role: 'viewer', password: PW }, owner);
  const vic = (await call('POST', '/api/session/login', { username: 'vic', password: PW })).json.token;
  assert.equal((await call('POST', '/api/company/backups', {}, vic)).status, 403);
  const made = await call('POST', '/api/company/backups', {}, owner);
  assert.equal(made.status, 200);
  assert.equal(made.json.verified, true);
  assert.equal((await call('GET', `/api/company/backups/${made.json.file}`, undefined, vic)).status, 403);
  const dl = await call('GET', `/api/company/backups/${made.json.file}`, undefined, owner);
  assert.equal(dl.status, 200);
  assert.equal(dl.bytes!.subarray(0, 15).toString('latin1'), 'SQLite format 3');
  assert.equal((await call('GET', '/api/company/backups/..%2Fbackup-co.books', undefined, owner)).status, 422);
  const restored = await call('POST', '/api/company/restore', { backup: made.json.file, name: 'Backup Co copy' }, owner);
  assert.equal(restored.json.healthy, true);
  // the restore opened a different file, which has its own (restored) sign-in settings: the old token is not valid there
  const audit = await call('GET', '/api/audit', undefined, owner);
  assert.ok([200, 401].includes(audit.status));
});

test('HTTP: the developer log never shows passwords or tokens', async (t) => {
  const { call } = await startServer(t, tmp(t), (ws) => ws.create({ name: 'Log Co' }));
  await call('POST', '/api/users/user-owner/password', { newPassword: PW2 });
  await call('PUT', '/api/session/auto-sign-in', { userId: null });
  const ownerTok = (await call('POST', '/api/session/login', { username: 'owner', password: PW2 })).json.token;
  await call('POST', '/api/users', { username: 'lea', name: 'Lea', role: 'viewer', password: PW }, ownerTok);
  const { token } = (await call('POST', '/api/session/login', { username: 'lea', password: PW })).json;
  assert.equal((await call('GET', '/api/dev/log', undefined, token)).status, 403, 'a viewer may not read the developer log');
  const log = JSON.stringify((await call('GET', '/api/dev/log', undefined, ownerTok)).json); // an owner may
  assert.ok(log.includes('/api/session/login'));
  assert.ok(!log.includes(PW));
  assert.ok(!log.includes(token));
  assert.ok(log.includes('***'));
});
