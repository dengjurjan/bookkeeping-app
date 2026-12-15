// Second phase: how long a sign-in lives, and what ends it at once. A token must stop working the moment it should, not at the next login.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { OWNER_PW, secureOwner } from './support.ts';

const PW = 'a long enough passphrase';
function company() {
  let nowMs = Date.parse('2026-06-01T08:00:00Z');
  const db = openDb(':memory:');
  const svc = createService(db, { clock: () => new Date(nowMs) });
  secureOwner(svc);
  const ann = svc.createUser({ username: 'annie', role: 'bookkeeper', password: PW });
  const bo = svc.createUser({ username: 'bobby', role: 'viewer', password: PW });
  const signIn = (username: string) => svc.login({ username, password: PW }).token;
  const who = (token: string) => svc.userForToken(token)?.username ?? null;
  return { db, svc, ann, bo, signIn, who, wait: (minutes: number) => { nowMs += minutes * 60_000; } };
}

test('a sign-in ends after 12 hours however busy the person is', () => {
  const { signIn, who, wait } = company();
  const token = signIn('annie');
  for (let i = 0; i < 11; i++) { wait(59); assert.equal(who(token), 'annie', `still in after ${(i + 1) * 59} minutes`); }
  wait(59 + 59 + 59); // 14 hours since the sign-in, used all along
  assert.equal(who(token), null);
});

test('a sign-in left alone for two hours ends, and any use before that keeps it going', () => {
  const { signIn, who, wait } = company();
  const token = signIn('annie');
  wait(100); assert.equal(who(token), 'annie');
  wait(100); assert.equal(who(token), 'annie', 'the use 100 minutes ago started the idle time again');
  const idle = signIn('bobby');
  wait(121);
  assert.equal(who(idle), null);
});

test('signing out, a new password, deactivating and a changed role each end that person\'s sign-ins at once and for good', () => {
  const { svc, ann, bo, signIn, who } = company();
  const a1 = signIn('annie'), a2 = signIn('annie'), b1 = signIn('bobby');
  svc.logout(a1);
  assert.equal(who(a1), null);
  assert.equal(who(a2), 'annie', 'only that one sign-in ended');
  svc.as('user-owner', () => svc.setPassword(ann.id, { newPassword: 'another long passphrase 7' }, OWNER_PW));
  assert.equal(who(a2), null, 'a new password ends every sign-in');
  const a3 = svc.login({ username: 'annie', password: 'another long passphrase 7' }).token;
  svc.as('user-owner', () => svc.updateUser(ann.id, { role: 'viewer' }));
  assert.equal(who(a3), null, 'a changed role ends the sign-ins, so none carries the old rights');
  svc.as('user-owner', () => svc.updateUser(bo.id, { active: false }));
  assert.equal(who(b1), null);
  svc.as('user-owner', () => svc.updateUser(bo.id, { active: true }));
  assert.equal(who(b1), null, 'turning the person back on does not bring the old sign-in back');
});

test('a person who is turned off cannot sign in, and a token cannot be guessed from another', () => {
  const { svc, bo, signIn, who } = company();
  svc.as('user-owner', () => svc.updateUser(bo.id, { active: false }));
  assert.throws(() => signIn('bobby'), (e: { code?: string }) => e.code === 'bad_credentials');
  const t = signIn('annie');
  assert.equal(who(t.slice(0, -1) + (t.endsWith('0') ? '1' : '0')), null);
  assert.equal(who(''), null);
  assert.equal(who(t.toUpperCase()), null);
});

test('only a fingerprint of a token is kept, so the stored list cannot be used to sign in', () => {
  const { db, signIn } = company();
  const t = signIn('annie');
  const stored = (db.prepare('SELECT token_hash FROM sessions').all() as { token_hash: string }[]).map((r) => r.token_hash);
  assert.ok(stored.length > 0 && !stored.includes(t), 'the token itself is not stored');
  assert.ok(stored.every((h) => /^[0-9a-f]{64}$/.test(h)));
});
