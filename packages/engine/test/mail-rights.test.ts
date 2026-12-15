// A10 of docs/PLAN-ADDENDUM.md: a viewer sees screens only, so the mailbox connector right is for owners and bookkeepers, at every layer
// (the people list, the service, the database, and the mail code that checks it).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { MAIL_VIEWER_MIGRATION } from '../src/mail-schema.ts';
import { OWNER_PW, secureOwner } from './support.ts';

const PW = 'a long enough passphrase 1';
const code = (fn: () => unknown) => { try { fn(); return 'ok'; } catch (e: any) { return e.code ?? e.message; } };

test('a viewer cannot be created or changed into someone with the connector right', () => {
  const db = openDb(':memory:'); const svc = createService(db); secureOwner(svc);
  assert.equal(code(() => svc.createUser({ username: 'vic', role: 'viewer', password: PW, connector: true })), 'validation_failed');
  const bea = svc.createUser({ username: 'bea', role: 'bookkeeper', password: PW, connector: true });
  assert.equal(svc.listUsers().find((u) => u.id === bea.id)!.connector, true);
  assert.equal(code(() => svc.updateUser(bea.id, { role: 'viewer', connector: true })), 'validation_failed');
  svc.updateUser(bea.id, { role: 'viewer' });
  assert.equal(svc.listUsers().find((u) => u.id === bea.id)!.connector, false, 'becoming a viewer ends the right');
  assert.equal((db.prepare('SELECT connector FROM users WHERE id = ?').get(bea.id) as { connector: number }).connector, 0, 'in the database too');
  void OWNER_PW;
});

test('the database itself refuses to give a viewer the connector right', () => {
  const db = openDb(':memory:'); const svc = createService(db); secureOwner(svc);
  const vic = svc.createUser({ username: 'vic', role: 'viewer', password: PW });
  assert.throws(() => db.prepare("UPDATE users SET connector = 1 WHERE id = ?").run(vic.id), /sees screens only/);
  assert.throws(() => db.prepare("INSERT INTO users(id, name, username, role, active, created_at, connector) VALUES ('x','X','xx','viewer',1,'2026-01-01T00:00:00.000Z',1)").run(), /sees screens only/);
  const bea = svc.createUser({ username: 'bea', role: 'bookkeeper', password: PW, connector: true });
  assert.throws(() => db.prepare("UPDATE users SET role = 'viewer' WHERE id = ?").run(bea.id), /sees screens only/, 'a role change that leaves the flag on is refused');
});

test('the migration clears the right from a viewer with no mailbox, and leaves one that has a mailbox for the owner to hand over', () => {
  const db = openDb(':memory:'); const svc = createService(db); secureOwner(svc);
  const a = svc.createUser({ username: 'ann', role: 'bookkeeper', password: PW, connector: true }).id;
  const b = svc.createUser({ username: 'bob', role: 'bookkeeper', password: PW, connector: true }).id;
  db.exec('DROP TRIGGER users_viewer_no_connector_update'); db.exec('DROP TRIGGER users_viewer_no_connector_insert');
  db.prepare("UPDATE users SET role = 'viewer' WHERE id IN (?, ?)").run(a, b);
  db.prepare(`INSERT INTO mailboxes(id, address, display_name, provider, access, status, connector_id, created_at) VALUES ('mb1','ap@example.com','AP','microsoft','read_only','waiting_approval',?,'2026-01-01T00:00:00.000Z')`).run(b);
  db.exec(MAIL_VIEWER_MIGRATION.replace(/CREATE TRIGGER/g, 'CREATE TRIGGER IF NOT EXISTS'));
  const flag = (id: string) => (db.prepare('SELECT connector FROM users WHERE id = ?').get(id) as { connector: number }).connector;
  assert.equal(flag(a), 0);
  assert.equal(flag(b), 1, 'has a mailbox: left until the owner saves that person, which hands the mailbox over on the record');
  svc.updateUser(b, { active: true });
  assert.equal(flag(b), 0);
  assert.equal((db.prepare("SELECT connector_id FROM mailboxes WHERE id = 'mb1'").get() as { connector_id: string }).connector_id, 'user-owner', 'and the mailbox went to the owner');
});

test('even a viewer left holding the flag from before is refused by the mail code itself', async () => {
  const db = openDb(':memory:'); const svc = createService(db); secureOwner(svc);
  const vic = svc.createUser({ username: 'vic', role: 'viewer', password: PW }).id;
  db.exec('DROP TRIGGER users_viewer_no_connector_update');
  db.prepare("UPDATE users SET connector = 1 WHERE id = ?").run(vic);
  await assert.rejects(svc.as(vic, () => svc.startSignIn({ access: 'read_only' })), (e: { code?: string }) => e.code === 'forbidden');
  assert.equal(svc.listUsers().find((u) => u.id === vic)!.connector, false, 'and the people list never shows a viewer with it');
});
