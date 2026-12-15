// B2 of docs/PLAN-ADDENDUM.md (SEC-11): the checkpoint signing key sits in the keychain, and the keychain remembers the newest checkpoint,
// so someone with only the data folder can neither sign a new history nor delete the old one unnoticed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCheckpointStore } from '../src/checkpoints.ts';
import { createSecretStore, type Protect } from '../src/secrets.ts';
import { removeDir } from './remove-dir.ts';

const lock: Protect = { available: () => true, encrypt: (s) => Buffer.from('E:' + s), decrypt: (b) => b.toString().slice(2) };
const dir = (t: { after: (f: () => void) => void }) => { const d = mkdtempSync(join(tmpdir(), 'books-audit-')); t.after(() => removeDir(d)); return d; };

test('with a keychain the key is in it, not in the data folder, and an old key file is moved in', (t) => {
  const d = dir(t); const secrets = createSecretStore(join(d, 'private'), lock);
  mkdirSync(join(d, 'checkpoints'), { recursive: true });
  const oldStore = createCheckpointStore(d, 'a.books'); oldStore.save(5, 'h5', '2026-01-01T00:00:00.000Z');
  assert.ok(existsSync(join(d, 'checkpoints', 'signing.key')));
  const s = createCheckpointStore(d, 'a.books', secrets);
  assert.equal(s.load()[0]!.genuine, true, 'the old checkpoint is still genuine under the moved key');
  assert.equal(existsSync(join(d, 'checkpoints', 'signing.key')), false, 'the key file is gone');
  assert.ok(secrets.get('audit.signing'));
});

test('a signature made with only the data folder is not genuine; deleting or trimming the list is noticed', (t) => {
  const d = dir(t); const secrets = createSecretStore(join(d, 'private'), lock);
  const s = createCheckpointStore(d, 'a.books', secrets);
  s.save(10, 'head10', '2026-01-01T00:00:00.000Z'); s.save(20, 'head20', '2026-01-02T00:00:00.000Z');
  assert.deepEqual(s.newestKept(), { rows: 20, head: 'head20' });
  // an attacker with the folder writes a key file and a list signed with it
  const forgedStore = createCheckpointStore(join(d, 'elsewhere'), 'a.books'); forgedStore.save(30, 'forged', '2026-01-03T00:00:00.000Z');
  writeFileSync(join(d, 'checkpoints', 'a.books.json'), readFileSync(join(d, 'elsewhere', 'checkpoints', 'a.books.json')));
  assert.equal(s.load().every((c) => !c.genuine), true, 'signed with a key the keychain does not hold');
  rmSync(join(d, 'checkpoints', 'a.books.json'));
  assert.equal(s.load().length, 0);
  assert.deepEqual(s.newestKept(), { rows: 20, head: 'head20' }, 'but the keychain still remembers where it stood');
  s.clear();
  assert.equal(s.newestKept(), null, 'clear forgets it with the list');
});

test('with no keychain nothing changes: the key stays in the folder', (t) => {
  const d = dir(t); const s = createCheckpointStore(d, 'a.books', createSecretStore(join(d, 'private')));
  s.save(1, 'h', '2026-01-01T00:00:00.000Z');
  assert.ok(existsSync(join(d, 'checkpoints', 'signing.key')));
  assert.equal(s.newestKept(), null);
});
