// A8 of docs/PLAN-ADDENDUM.md (SEC-12, SEC-14): file-chooser approvals lapse after a minute; database messages are chosen by error kind, not by words.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace } from '../src/workspace.ts';
import { createPlainSecretStore } from '../src/secrets.ts';
import { databaseRule } from '../src/server.ts';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { removeDir } from './remove-dir.ts';

test('an approved import path or folder lapses after a minute, and is good once', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-appr-')); t.after(() => removeDir(dir));
  let now = Date.parse('2026-12-14T09:00:00Z');
  const ws = createWorkspace({ dataDir: dir, clock: () => new Date(now), requireApprovedPaths: true, secrets: createPlainSecretStore(join(dir, 'private')) });
  ws.create({ name: 'Approvals Co' });
  const real = ws.backupNow();
  const path = join(dir, 'backups', real.file);
  const code = (fn: () => unknown) => { try { fn(); return 'ok'; } catch (e: any) { return e.code; } };
  const run = () => code(() => ws.importBackup({ path }));
  assert.equal(run(), 'path_not_chosen', 'never approved');
  ws.approveImportPath(path);
  now += 61_000;
  assert.equal(run(), 'path_not_chosen', 'approved, left alone for 61 seconds: lapsed');
  ws.approveImportPath(path);
  now += 30_000;
  assert.equal(run(), 'ok', 'inside the minute');
  assert.equal(run(), 'path_not_chosen', 'and only once');
});

test('database errors: only the books\' own trigger sentences are shown; everything else is the general sentence or an internal error', () => {
  const db = openDb(':memory:'); createService(db);
  const fail = (sql: string) => { try { db.prepare(sql).run(); } catch (e) { return e; } return null; };
  assert.equal(databaseRule(fail("UPDATE users SET role = 'viewer' WHERE id = 'user-owner'")), 'there must always be at least one active owner');
  assert.match(databaseRule(fail("INSERT INTO accounts(id) VALUES ('x')"))!, /safeguards refused/, 'a NOT NULL names a table and column: general sentence');
  assert.equal(databaseRule(fail('SELECT * FROM nope')), null, 'a syntax or missing-table error is internal');
  assert.equal(databaseRule(new Error('some constraint cannot be trigger ABORT must always')), null, 'words alone never make an error one to show');
  assert.equal(databaseRule('constraint'), null);
});
