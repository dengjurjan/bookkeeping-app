// Plan addendum E3, LP-3: a new recovery seed for an Administrator who already exists. Nothing changes until two groups of the new seed are typed
// back, the old seed (when still held) carries every sealed file password over, and without it only open files are covered and the rest are named.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace } from '../src/workspace.ts';
import { removeDir } from './remove-dir.ts';

const owner = { username: 'admin', firstName: 'Ada', lastName: 'Lovelace', password: 'an unrelated phrase of words 7' };
const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const PW_A = 'file phrase for company a 11', PW_B = 'file phrase for company b 22', NEWPW = 'brand new phrase of words 9';
const groups = (seed: string) => ({ group3: seed.split('-')[2], group6: seed.split('-')[5] });

/** Two encrypted companies (A and B) and one plain, a seed made at first run, then everything closed as after a restart. */
function world(t: import('node:test').TestContext, withSeed = true) {
  const dir = mkdtempSync(join(tmpdir(), 'books-newseed-'));
  const ws = createWorkspace({ dataDir: dir });
  const first = withSeed ? ws.startRecovery().seed : null;
  ws.create({ name: 'Co A', owner, password: PW_A });
  ws.create({ name: 'Co B', password: PW_B });
  ws.create({ name: 'Co P' });
  for (const f of ws.listFiles()) if (f.open && !f.current) ws.closeBackground({ file: f.file });
  ws.close(); // every company closed, as after a restart
  const w = createWorkspace({ dataDir: dir });
  t.after(() => { w.close(); ws.close(); removeDir(dir); });
  return { dir, w, first };
}

test('a seed cannot be made this way before the Administrator exists, and the first-run route still refuses once it does', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-newseed-'));
  const ws = createWorkspace({ dataDir: dir });
  t.after(() => { ws.close(); removeDir(dir); });
  assert.equal(code(() => ws.newRecoverySeed({})), 'no_administrator');
  ws.create({ name: 'Co P', owner });
  assert.equal(code(() => ws.startRecovery()), 'administrator_exists');
});

test('abandoning the screen changes nothing: the old seed still works until the new one is confirmed', (t) => {
  const { w, first } = world(t);
  const out = w.newRecoverySeed({}) as any;
  assert.match(out.seed, /^([A-Z2-7]{4}-){7}[A-Z2-7]{4}$/);
  assert.notEqual(out.seed, first);
  assert.equal(code(() => w.confirmRecoverySeed({ group3: 'AAAA', group6: 'AAAA' })), 'seed_mismatch');
  assert.equal(code(() => w.recover({ seed: first, newPassword: NEWPW })), 'no error', 'the old seed is still the one that works');
});

test('with the old seed every sealed file password moves to the new seed, and only the new seed works afterwards', (t) => {
  const { w, first } = world(t);
  const dry = w.newRecoverySeed({ oldSeed: first, dryRun: true }) as any;
  assert.deepEqual(dry, { hadSeed: true, withOldSeed: true, notCovered: [] });
  const out = w.newRecoverySeed({ oldSeed: first }) as any;
  assert.deepEqual(out.notCovered, []);
  const done = w.confirmRecoverySeed(groups(out.seed)) as any;
  assert.equal(done.replaced, true);
  assert.deepEqual(done.covered.sort(), ['co-a.books', 'co-b.books']);
  assert.deepEqual(done.notCovered, []);
  const w2 = createWorkspace({ dataDir: join(w.dataDir) });
  t.after(() => w2.close());
  assert.equal(code(() => w2.recover({ seed: first, newPassword: NEWPW })), 'wrong_seed', 'the old seed no longer works');
  const r = w2.recover({ seed: out.seed, newPassword: NEWPW }) as any;
  assert.deepEqual(r.rekeyed.sort(), ['co-a.books', 'co-b.books'], 'both encrypted files, closed the whole time, were opened by the new seed');
  w2.open({ file: 'co-a.books', password: NEWPW });
});

test('without the old seed only files that are open are carried over, and the others are named before and after', (t) => {
  const { w } = world(t);
  w.open({ file: 'co-a.books', password: PW_A }); // A is open; B stays closed
  const dry = w.newRecoverySeed({ dryRun: true }) as any;
  assert.deepEqual(dry.notCovered, ['co-b.books']);
  const out = w.newRecoverySeed({}) as any;
  const done = w.confirmRecoverySeed(groups(out.seed)) as any;
  assert.deepEqual(done.covered, ['co-a.books']);
  assert.deepEqual(done.notCovered, ['co-b.books']);
  w.open({ file: 'co-b.books', password: PW_B }); // opening it seals its password under the new seed
  for (const f of w.listFiles() as any[]) if (f.open && !f.current) w.closeBackground({ file: f.file });
  w.close(); // nothing held open, as after a restart
  const w2 = createWorkspace({ dataDir: w.dataDir });
  t.after(() => w2.close());
  const r = w2.recover({ seed: out.seed, newPassword: NEWPW }) as any;
  assert.deepEqual(r.rekeyed.sort(), ['co-a.books', 'co-b.books']);
});

test('a computer with no seed yet can make one, and the first one is then an ordinary seed', (t) => {
  const { w } = world(t, false);
  assert.equal(w.hasRecovery(), false);
  w.open({ file: 'co-a.books', password: PW_A });
  const out = w.newRecoverySeed({}) as any;
  assert.equal(out.hadSeed, false);
  const done = w.confirmRecoverySeed(groups(out.seed)) as any;
  assert.equal(done.replaced, false);
  assert.equal(w.hasRecovery(), true);
});

test('a wrong old seed counts against the same limit as a wrong seed at recovery, and tells the person to leave it empty if lost', (t) => {
  const { w } = world(t);
  const e = (() => { try { w.newRecoverySeed({ oldSeed: 'AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA' }); } catch (x: any) { return x; } })();
  assert.equal(e.code, 'wrong_seed');
  assert.match(e.message, /leave it empty if it is lost/);
  for (let i = 0; i < 6; i++) try { w.newRecoverySeed({ oldSeed: 'AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA' }); } catch { /* counted */ }
  assert.equal(code(() => w.recover({ seed: 'AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA', newPassword: NEWPW })), 'locked', 'recovery shares the lock');
});

test('a waiting seed lapses after ten minutes', (t) => {
  let now = Date.parse('2026-12-15T10:00:00Z');
  const dir = mkdtempSync(join(tmpdir(), 'books-newseed-'));
  const ws = createWorkspace({ dataDir: dir, clock: () => new Date(now) });
  t.after(() => { ws.close(); removeDir(dir); });
  ws.create({ name: 'Co P', owner });
  const out = ws.newRecoverySeed({}) as any;
  now += 11 * 60_000;
  assert.equal(code(() => ws.confirmRecoverySeed(groups(out.seed))), 'no_pending_seed');
});
