// Automatic backups: what is made, what is removed, and every reason something must NOT be removed (stage 8).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAutoBackups } from '../src/auto-backup.ts';
import { removeDir } from './remove-dir.ts';

/** A pretend company: a file with some bytes, a service that keeps the audit lines, and a clock the test moves. */
function world(over: { free?: () => number | null; verify?: (path: string) => string | null; health?: () => { ok: boolean; checks: { name: string; ok: boolean }[] }; approved?: (p: string) => boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'books-autobk-'));
  const backupDir = join(dir, 'backups'); mkdirSync(backupDir);
  const companyPath = join(dir, 'acme.books'); writeFileSync(companyPath, 'books of acme '.repeat(100));
  let t = new Date(2026, 5, 15, 9, 0, 0).getTime(); // local time
  const audit: { action: string; detail: any }[] = [];
  const service: any = {
    logSecurityEvent: (action: string, detail: unknown) => audit.push({ action, detail }),
    anchorAudit: () => {}, getSettings: () => ({ fiscalYearStartMonth: 1 }),
    checkBooks: over.health ?? (() => ({ ok: true, checks: [{ name: 'balanced', ok: true }] })),
  };
  let n = 0;
  const auto = createAutoBackups({
    backupDir, now: () => t, stamp: () => `${new Date(t).toISOString().replace(/[:.]/g, '-')}-${++n}`,
    current: () => ({ file: 'acme.books', path: companyPath, db: {} as any, service }),
    copy: (_db, from, to) => writeFileSync(to, readFileSync(from)),
    verify: over.verify ?? (() => null),
    takeApproved: over.approved, freeBytes: over.free,
  });
  const day = (k = 1) => { t += k * 86_400_000; };
  const files = () => readdirSync(backupDir).filter((f) => f.endsWith('.books')).sort();
  const actions = () => audit.map((a) => a.action);
  return { dir, backupDir, auto, day, files, audit, actions, service, now: () => t, set: (x: number) => { t = x; }, companyPath, done: () => removeDir(dir) };
}

test('the first run of the day makes a checked backup and writes it to the audit trail; the rest of that day makes none; quitting always makes one', () => {
  const w = world();
  const a = w.auto.run();
  assert.ok(a.made && /^acme-auto-/.test(a.made));
  assert.equal(w.files().length, 1);
  assert.ok(w.actions().includes('backup_auto'));
  assert.equal(w.auto.run().skipped, 'already_today');
  assert.equal(w.files().length, 1);
  w.day(0.001);
  const quit = w.auto.run({ force: true }).made;
  assert.ok(quit && quit !== a.made, 'quit');
  assert.deepEqual(w.files(), [quit], 'a day keeps only its newest backup, so the quit-time one replaces the morning one');
  assert.equal(w.auto.status().today, true);
  w.done();
});

test('over many days only what the tiers want is kept, nothing the feature did not make is ever touched, and the newest is always there', () => {
  const w = world();
  writeFileSync(join(w.backupDir, 'acme-2020-01-01.books'), 'a manual backup');
  writeFileSync(join(w.backupDir, 'imported-2021.books'), 'an imported one');
  writeFileSync(join(w.backupDir, 'acme-deleted-2022.books'), 'the copy made when a company was deleted');
  writeFileSync(join(w.backupDir, 'acme-auto-look-alike.books'), 'looks like ours, is not in the index');
  for (let i = 0; i < 120; i++) { assert.ok(w.auto.run().made, `day ${i}`); w.day(); }
  const auto = w.files().filter((f) => /^acme-auto-\d/.test(f));
  assert.ok(auto.length <= 22 && auto.length >= 7, `kept ${auto.length}`);
  for (const f of ['acme-2020-01-01.books', 'imported-2021.books', 'acme-deleted-2022.books', 'acme-auto-look-alike.books']) assert.ok(existsSync(join(w.backupDir, f)), `${f} is not ours and was left alone`);
  assert.equal(w.auto.status().last!.file, auto.at(-1), 'the newest is kept');
  assert.ok(w.actions().filter((a) => a === 'backup_auto_removed').length > 80, 'every removal is in the audit trail');
  w.done();
});

test('a backup that does not pass its check is thrown away, the failure is shown, and nothing else is deleted that day', () => {
  let broken = false;
  const w = world({ verify: () => (broken ? 'the file is damaged' : null) });
  for (let i = 0; i < 12; i++) { w.auto.run(); w.day(); }
  const before = w.files();
  broken = true;
  const r = w.auto.run();
  assert.equal(r.skipped, 'failed');
  assert.deepEqual(w.files(), before, 'nothing was added and nothing was removed');
  assert.match(w.auto.status().problem!.message, /damaged/);
  assert.ok(w.actions().includes('backup_auto_failed'));
  broken = false; w.day();
  assert.ok(w.auto.run().made);
  assert.equal(w.auto.status().problem, null, 'the warning ends when a backup passes');
  w.done();
});

test('a backup someone removed by hand is simply not ours any more, and does not stop the next one', () => {
  const w = world();
  const first = w.auto.run().made!;
  w.day();
  removeDir(join(w.backupDir, first));
  const next = w.auto.run().made!;
  assert.deepEqual(w.files(), [next]);
  assert.equal(w.auto.status().last!.file, next);
  w.done();
});

test('a clock that is behind the files removes nothing and says so', () => {
  const w = world();
  for (let i = 0; i < 12; i++) { w.auto.run(); w.day(); }
  const before = w.files().length;
  w.set(new Date(2020, 0, 1).getTime()); // the clock was set back by years
  w.auto.run({ force: true });
  assert.equal(w.files().length, before + 1, 'a backup is still made');
  assert.equal(w.auto.status().clockBlocked, true);
  w.done();
});

test('the second destination gets each backup and is cleaned the same way; when it is away the first still happens and the owner is told', () => {
  const w = world();
  const second = join(w.dir, 'other-drive', 'books');
  w.auto.configure({ second }, 'user-owner');
  for (let i = 0; i < 40; i++) { w.auto.run(); w.day(); }
  const there = readdirSync(second).filter((f) => f.endsWith('.books'));
  const here = w.files().filter((f) => f.startsWith('acme-auto-'));
  assert.deepEqual(there.sort(), here.sort(), 'the same set in both places');
  assert.equal(w.auto.status().second!.reachable, true);
  // the drive goes away: a plain file stands where the folder was
  removeDir(second); writeFileSync(second, 'not a folder any more');
  const r = w.auto.run({ force: true });
  assert.ok(r.made, 'the first destination still gets it');
  const s = w.auto.status().second!;
  assert.equal(s.reachable, false);
  assert.match(s.problem!, /second destination/);
  assert.ok(w.actions().includes('backup_second_failed'));
  w.done();
});

test('safety copies: kept until the books checked out AND a later day\'s backup passed; a failed check keeps the copy for good', () => {
  const w = world();
  w.auto.run(); // today's backup
  const ok = w.auto.safetyCopy('period_close');
  assert.match(ok.file, /^acme-safety-period-close-/);
  assert.equal(w.auto.status().safety.length, 1);
  ok.settle(w.service);
  assert.equal(w.auto.status().safety[0]!.healthOk, true);
  w.auto.run({ force: true }); // the same day: not enough
  assert.ok(existsSync(join(w.backupDir, ok.file)), 'the same day\'s backup does not release it');
  w.day();
  w.auto.run(); // the next day's backup passes
  assert.ok(!existsSync(join(w.backupDir, ok.file)), 'released');
  assert.ok(w.actions().includes('safety_copy_removed'));
  // a failed check
  const bad = world({ health: () => ({ ok: false, checks: [{ name: 'balanced', ok: false }] }) });
  bad.auto.run();
  const kept = bad.auto.safetyCopy('year_close');
  kept.settle(bad.service);
  for (let i = 0; i < 30; i++) { bad.day(); bad.auto.run(); }
  assert.ok(existsSync(join(bad.backupDir, kept.file)), 'never removed because of age or later backups');
  assert.deepEqual(bad.auto.status().safety[0]!.failedChecks, ['balanced']);
  assert.ok(bad.actions().includes('safety_copy_kept'));
  w.done(); bad.done();
});

test('a safety copy that cannot be made stops the action; one for an action that did not happen is dropped; the owner can remove one, and it is recorded', () => {
  let broken = false;
  const w = world({ verify: () => (broken ? 'damaged' : null) });
  broken = true;
  assert.throws(() => w.auto.safetyCopy('period_close'), /nothing was done/);
  assert.equal(w.files().length, 0, 'the bad copy was discarded');
  broken = false;
  const a = w.auto.safetyCopy('restore');
  a.discard();
  assert.ok(!existsSync(join(w.backupDir, a.file)));
  assert.equal(w.auto.status().safety.length, 0);
  const b = w.auto.safetyCopy('period_close');
  assert.throws(() => w.auto.removeSafety('acme-auto-x.books', 'user-owner'), /not a safety copy/);
  w.auto.removeSafety(b.file, 'user-owner');
  assert.ok(!existsSync(join(w.backupDir, b.file)));
  const line = w.audit.find((x) => x.action === 'safety_copy_removed_by_hand')!;
  assert.equal(line.detail.by, 'user-owner');
  assert.match(line.detail.checks, /not checked yet/);
  w.done();
});

test('the owner\'s choices are checked, shown with what they would remove, applied only by the next backup, and written to the audit trail', () => {
  const w = world();
  for (let i = 0; i < 30; i++) { w.auto.run(); w.day(); }
  const before = w.files().length;
  const p = w.auto.preview({ daily: 1, weekly: 0, quarterly: 0, annual: 0 });
  assert.ok(p.wouldRemove.length > 0);
  assert.equal(w.files().length, before, 'looking removes nothing');
  w.auto.configure({ tiers: { daily: 1, weekly: 0, quarterly: 0, annual: 0 } }, 'user-owner');
  assert.equal(w.files().length, before, 'saving the choice removes nothing');
  assert.deepEqual(w.auto.status().tiers, { daily: 1, weekly: 0, quarterly: 0, annual: 0 });
  w.auto.run();
  assert.ok(w.files().length < before, 'the next backup that passes does the removing');
  const line = w.audit.find((x) => x.action === 'backup_settings_changed')!;
  assert.deepEqual(line.detail.to.tiers, { daily: 1, weekly: 0, quarterly: 0, annual: 0 });
  assert.deepEqual(line.detail.from.tiers, { daily: 7, weekly: 4, quarterly: 4, annual: 7 });
  for (const bad of [{ daily: 0, weekly: 4, quarterly: 4, annual: 7 }, { daily: 99, weekly: 4, quarterly: 4, annual: 7 }, 'x', null])
    assert.throws(() => w.auto.configure({ tiers: bad }, 'user-owner'), /not valid/, JSON.stringify(bad));
  assert.deepEqual(w.auto.status().tiers, { daily: 1, weekly: 0, quarterly: 0, annual: 0 }, 'a refused change changes nothing');
  w.done();
});

test('a second destination must be a real folder that can be written to, and not the backups folder; in the app it must have been chosen in the chooser', () => {
  const chosen = new Set<string>();
  const w = world({ approved: (p) => chosen.delete(p) });
  const ok = join(w.dir, 'usb');
  for (const bad of ['relative/path', 'C:relative', `${w.backupDir}`, join(w.backupDir, 'inner'), '\\\\?\\C:\\x', 'a\0b', 5])
    assert.throws(() => w.auto.configure({ second: bad }, 'user-owner'), /not valid|not been chosen|Choose a/i, String(bad));
  assert.throws(() => w.auto.configure({ second: ok }, 'user-owner'), /Choose the folder/, 'typed in, not chosen');
  chosen.add(ok);
  assert.equal(w.auto.configure({ second: ok }, 'user-owner').second!.path, ok);
  writeFileSync(join(w.dir, 'plainfile'), 'x'); chosen.add(join(w.dir, 'plainfile', 'sub'));
  assert.throws(() => w.auto.configure({ second: join(w.dir, 'plainfile', 'sub') }, 'user-owner'), /cannot be written/);
  assert.equal(w.auto.configure({ second: null }, 'user-owner').second, null);
  w.done();
});

test('a nearly full disk skips the backup with a warning instead of filling it', () => {
  let free: number | null = 10_000_000; // 10 MB: less than the margin a backup needs
  const w = world({ free: () => free });
  const r = w.auto.run();
  assert.equal(r.skipped, 'disk_space');
  assert.equal(w.files().length, 0);
  assert.match(w.auto.status().problem!.message, /free disk space/);
  assert.ok(w.actions().includes('backup_auto_skipped'));
  free = 100_000_000_000; // room again: the next one is made and the warning goes
  assert.ok(w.auto.run().made);
  assert.equal(w.auto.status().problem, null);
  free = null; // cannot be told: it does not stop backups
  w.day();
  assert.ok(w.auto.run().made);
  w.done();
});
