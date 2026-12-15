// First launch: a new company starts with its own Administrator and password, so it can be made even while this computer serves others (hub mode),
// which refuses any file with a user who has no password.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace } from '../src/workspace.ts';
import { createPlainSecretStore, createSecretStore } from '../src/secrets.ts';
import { removeDir } from './remove-dir.ts';

const owner = { username: 'admin', firstName: 'Ada', lastName: 'Lovelace', password: 'an unrelated phrase of words 7' };
const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };

test('in hub mode a company made without an Administrator password is refused, and with one it is made and the Administrator can sign in', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-first-'));
  const ws = createWorkspace({ dataDir: dir });
  t.after(() => { ws.close(); removeDir(dir); });
  ws.setHubMode(true);
  assert.equal(code(() => ws.create({ name: 'No Owner Co' })), 'hub_needs_passwords');
  assert.deepEqual(ws.listFiles().map((f: any) => f.file), [], 'nothing is left behind by the refused one');
  assert.equal(ws.hasAdministrator(), false);
  const made = ws.create({ name: 'Ada Co', owner }) as any;
  assert.equal(ws.hasAdministrator(), true);
  assert.equal(made.open, true);
  const svc = ws.service!;
  const users = svc.as('user-owner', () => svc.listUsers());
  assert.deepEqual(users.map((u: any) => [u.username, u.name, u.firstName, u.lastName, u.role, u.hasPassword, u.autoSignIn]), [['admin', 'Ada Lovelace', 'Ada', 'Lovelace', 'owner', true, false]]);
  assert.equal(svc.autoSignInUser(), null, 'nobody is signed in without the password');
  assert.equal(code(() => svc.login({ username: 'admin', password: 'wrong wrong wrong wrong' })), 'bad_credentials');
  assert.ok((svc.login({ username: 'admin', password: owner.password }) as any).token, 'the Administrator signs in with the password they chose');
});

test('without hub mode an Administrator can be chosen too; a password with the username in it, a short one, or half a name is refused naming the field', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-first-'));
  const ws = createWorkspace({ dataDir: dir });
  t.after(() => { ws.close(); removeDir(dir); });
  const paths = (o: object) => { try { ws.create({ name: 'X Co', owner: o as any }); return []; } catch (e: any) { return (e.issues ?? []).map((i: any) => i.path); } };
  assert.deepEqual(paths({ ...owner, password: 'my admin phrase is long' }), ['owner.password']);
  assert.deepEqual(paths({ ...owner, password: 'short' }), ['owner.password']);
  assert.deepEqual(paths({ ...owner, lastName: undefined }), ['owner.lastName']);
  assert.equal((ws.create({ name: 'Y Co', owner: { username: 'boss', password: 'an unrelated phrase of words 7' } as any }) as any).open, true);
  assert.equal(ws.service!.as('user-owner', () => ws.service!.listUsers())[0]!.name, 'boss', 'without names the shown name is the username');
});

test('the Administrator is the application\'s: a second company gets the same account without being asked again, and a refused file does not make one', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-first-'));
  const ws = createWorkspace({ dataDir: dir });
  t.after(() => { ws.close(); removeDir(dir); });
  assert.throws(() => ws.create({ name: 'Bad Co', currency: 'US', owner }));
  assert.equal(ws.hasAdministrator(), false, 'nothing is remembered from a company that was not made');
  ws.create({ name: 'One Co', owner });
  ws.setHubMode(true);
  ws.create({ name: 'Two Co' }); // no Administrator in the request: the application's is used, so hub mode is satisfied
  const svc = ws.service!;
  assert.equal(svc.as('user-owner', () => svc.listUsers())[0]!.username, 'admin');
  assert.ok((svc.login({ username: 'admin', password: owner.password }) as any).token, 'the same password opens the second file');
});

test('forgotten password: the recovery seed resets the Administrator in every company and re-encrypts the encrypted files with the new password; a wrong seed does nothing', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-first-'));
  const ws = createWorkspace({ dataDir: dir });
  t.after(() => { ws.close(); removeDir(dir); });
  const { seed } = ws.startRecovery();
  assert.match(seed, /^([A-Z2-7]{4}-){7}[A-Z2-7]{4}$/);
  const filePw = 'a different file phrase 55';
  ws.create({ name: 'Locked Co', owner, password: filePw });
  ws.create({ name: 'Plain Co' });
  assert.throws(() => ws.startRecovery(), /already set up/, 'the seed cannot be replaced once the Administrator exists');
  ws.close(); ws.open({ file: 'locked-co.books', password: filePw }); ws.close(); // nothing open, as after a restart
  const w2 = createWorkspace({ dataDir: dir });
  t.after(() => w2.close());
  assert.equal(code(() => w2.recover({ seed: 'AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA', newPassword: 'brand new phrase of words 9' })), 'wrong_seed');
  assert.equal(code(() => w2.open({ file: 'locked-co.books', password: 'brand new phrase of words 9' })), 'wrong_password', 'a wrong seed changed nothing');
  const typed = seed.toLowerCase().replace(/-/g, ' '); // case, spaces and dashes do not matter
  const out = w2.recover({ seed: typed, newPassword: 'brand new phrase of words 9' }) as any;
  assert.deepEqual(out.reset.sort(), ['locked-co.books', 'plain-co.books']);
  assert.deepEqual(out.rekeyed, ['locked-co.books'], 'only the encrypted file is re-encrypted');
  assert.deepEqual(out.skipped, []);
  assert.equal(out.username, 'admin', 'the screen signs this person in with it');
  assert.equal(code(() => w2.open({ file: 'locked-co.books', password: filePw })), 'wrong_password', 'the old file password no longer opens it');
  w2.open({ file: 'locked-co.books', password: 'brand new phrase of words 9' });
  let svc = w2.service!;
  assert.ok((svc.login({ username: 'admin', password: 'brand new phrase of words 9' }) as any).token, 'the new password signs in to the encrypted file');
  assert.equal(code(() => svc.login({ username: 'admin', password: owner.password })), 'bad_credentials');
  w2.open({ file: 'plain-co.books' });
  svc = w2.service!;
  assert.ok((svc.login({ username: 'admin', password: 'brand new phrase of words 9' }) as any).token, 'and to the unencrypted one');
  // the seed still works afterwards, for the new password
  w2.close(); w2.open({ file: 'locked-co.books', password: 'brand new phrase of words 9' }); w2.close();
  const w3 = createWorkspace({ dataDir: dir });
  t.after(() => w3.close());
  w3.recover({ seed, newPassword: 'yet another phrase of words 3' });
  w3.open({ file: 'locked-co.books', password: 'yet another phrase of words 3' });
});

test('start-up login: the Administrator is checked before anything is open, and their password quietly opens the files that use it', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-first-'));
  const ws = createWorkspace({ dataDir: dir });
  t.after(() => { ws.close(); removeDir(dir); });
  assert.equal(code(() => ws.appLogin({ username: 'admin', password: owner.password })), 'no_administrator');
  ws.create({ name: 'Same Co', owner, password: owner.password });
  ws.close();
  ws.create({ name: 'Other Co', password: 'a different file phrase 66' });
  ws.close();
  const { proof, ...login } = ws.appLogin({ username: 'ADMIN', password: owner.password }) as any;
  assert.deepEqual(login, { username: 'admin', name: 'Ada Lovelace' }, 'the name is not case sensitive');
  assert.match(proof, /^[A-Za-z0-9_-]{40,}$/, 'and the login hands out the proof the file routes demand');
  assert.doesNotThrow(() => ws.requireAdminProof(proof));
  assert.equal(code(() => ws.requireAdminProof('nope')), 'admin_required');
  assert.equal(code(() => ws.appLogin({ username: 'admin', password: 'not the password at all' })), 'bad_credentials');
  assert.equal(code(() => ws.appLogin({ username: 'someone', password: owner.password })), 'bad_credentials');
  // The file that uses the Administrator password opens with it alone.
  assert.equal((ws.open({ file: 'same-co.books', adminPassword: owner.password }) as any).open, true);
  ws.close();
  // The file with another password only asks for its own, and however often the Administrator password is tried the file is never locked out.
  for (let i = 0; i < 8; i++) assert.equal(code(() => ws.open({ file: 'other-co.books', adminPassword: owner.password })), 'password_required');
  assert.equal((ws.open({ file: 'other-co.books', password: 'a different file phrase 66' }) as any).open, true, 'its own password still works');
  // A wrong Administrator password is refused as such, and repeated misses wait.
  ws.close();
  assert.equal(code(() => ws.open({ file: 'same-co.books', adminPassword: 'nope nope nope nope' })), 'bad_credentials');
  for (let i = 0; i < 6; i++) code(() => ws.appLogin({ username: 'admin', password: 'nope nope nope nope' }));
  assert.equal(code(() => ws.appLogin({ username: 'admin', password: owner.password })), 'locked', 'after a few misses even the right password waits');
});

test('open at start: the password is kept only with a keychain, only after proving it, stays in step with the file, and a restart reopens the file', (t) => {
  // A stand-in keychain (reversible, unlike storing plain text) so the store reports "keychain".
  const protect = { available: () => true, encrypt: (s: string) => Buffer.from([...Buffer.from(s)].reverse()), decrypt: (b: Buffer) => Buffer.from([...b].reverse()).toString() };
  const dir = mkdtempSync(join(tmpdir(), 'books-first-'));
  const priv = join(dir, 'private');
  const mk = (withKeychain: boolean) => createWorkspace({ dataDir: dir, secrets: createPlainSecretStore(priv, withKeychain ? protect : undefined) });
  let ws = mk(true);
  t.after(() => { ws.close(); removeDir(dir); });
  ws.create({ name: 'Keep Co', owner, password: owner.password });
  ws.create({ name: 'Plain Co' });
  const file = 'keep-co.books';
  ws.open({ file, password: owner.password });
  assert.equal((ws.info() as any).autoUnlock, false);
  assert.equal(code(() => ws.autoUnlock({ enabled: true, password: 'not the password at all' })), 'wrong_password', 'proving the password is required');
  assert.equal(code(() => ws.autoUnlock({ enabled: true })), 'wrong_password');
  assert.deepEqual(ws.autoUnlock({ enabled: true, password: owner.password }), { autoUnlock: true });
  assert.equal((ws.info() as any).autoUnlock, true);
  assert.ok(!readFileSync(join(priv, 'secrets.json'), 'utf8').includes(owner.password), 'the password is not in the secrets file in the clear');
  // A restart: a new workspace, nothing open; the stored password opens the file again and the file that was active stays active.
  ws.close(); ws = mk(true);
  assert.equal(ws.info().open, false);
  const out = ws.unlockStored(null);
  assert.deepEqual(out.opened, [file]);
  assert.equal((ws.listFiles().find((f: any) => f.file === file) as any).open, true);
  // Changing the password keeps the stored one current; removing encryption forgets it.
  ws.open({ file, password: owner.password });
  const next = 'a brand new phrase of words 91';
  ws.setPassword({ currentPassword: owner.password, newPassword: next });
  ws.close(); ws = mk(true);
  assert.deepEqual(ws.unlockStored(null).opened, [file], 'the new password is the one that was kept');
  ws.open({ file, password: next });
  ws.removePassword({ currentPassword: next });
  assert.equal((ws.info() as any).autoUnlock, false, 'no password left to keep');
  // Without a keychain nothing is stored at all.
  ws.setPassword({ newPassword: next });
  ws.close(); ws = mk(false);
  ws.open({ file, password: next });
  assert.equal(code(() => ws.autoUnlock({ enabled: true, password: next })), 'no_keychain');
  assert.equal(existsSync(join(priv, 'secrets.json')) && JSON.parse(readFileSync(join(priv, 'secrets.json'), 'utf8')) && Object.keys(JSON.parse(readFileSync(join(priv, 'secrets.json'), 'utf8'))).some((k) => k.startsWith('fk-')), false);
  assert.deepEqual(ws.unlockStored(null).opened, [], 'nothing is opened by itself without a keychain');
  // Turning it off forgets the password.
  ws.close(); ws = mk(true);
  ws.open({ file, password: next });
  ws.autoUnlock({ enabled: true, password: next });
  ws.autoUnlock({ enabled: false });
  ws.close(); ws = mk(true);
  assert.deepEqual(ws.unlockStored(null).opened, []);
});
