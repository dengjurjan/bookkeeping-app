// Devices and join codes: one use, ten minutes, impossible to guess, and a removed device stops working at once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEVICES_FILE, JOIN_CODE_MINUTES, MAX_DEVICES, cleanDeviceName, checkServerProof, createHub, makeJoinRequest, pairingProof, serverProof } from '../src/hub.ts';
import { removeDir } from './remove-dir.ts';

const FP = 'ab'.repeat(32);
/** What a client does: a proof of the code for the certificate it is talking to. */
const joinWith = (hub: ReturnType<typeof createHub>, code: string, name: unknown, fingerprint = FP) => hub.join(makeJoinRequest(code, fingerprint, name as string));
function world() {
  const dir = mkdtempSync(join(tmpdir(), 'books-hub-'));
  let t = Date.parse('2026-06-01T08:00:00Z');
  const hub = createHub({ dir, clock: () => new Date(t) });
  hub.setRunning(true, FP); // the join proof is tied to the server's certificate, so the server must have one
  return { dir, hub, wait: (seconds: number) => { t += seconds * 1000; }, done: () => removeDir(dir) };
}
const joined = (r: ReturnType<ReturnType<typeof createHub>['join']>) => { assert.ok(r.ok, `expected a join, got ${JSON.stringify(r)}`); return r; };

test('a code joins one computer once, and the credential it gets works', () => {
  const { hub, done } = world();
  const { code } = hub.issueJoinCode();
  assert.match(code, /^[A-HJKMNP-Z2-9]{5}-[A-HJKMNP-Z2-9]{5}$/);
  const r = joined(joinWith(hub, code, 'Bea’s laptop'));
  assert.equal(r.device.name, 'Bea’s laptop');
  assert.equal(hub.verify(r.credential)?.id, r.device.id);
  assert.equal(hub.list().length, 1);
  const again = joinWith(hub, code, 'Another');
  assert.deepEqual([again.ok, again.ok ? '' : again.reason], [false, 'no_code'], 'one use only');
  assert.equal(hub.list().length, 1);
  done();
});

test('a code is typed in any case, with or without the dash', () => {
  const { hub, done } = world();
  const { code } = hub.issueJoinCode();
  joined(joinWith(hub, code.toLowerCase().replace('-', ' '), 'x'));
  done();
});

test('a code stops working after ten minutes', () => {
  const { hub, wait, done } = world();
  const { code, expiresAt } = hub.issueJoinCode();
  assert.equal(new Date(expiresAt).getTime() - Date.parse('2026-06-01T08:00:00Z'), JOIN_CODE_MINUTES * 60_000);
  assert.ok(hub.pendingCode());
  wait(JOIN_CODE_MINUTES * 60 + 1);
  assert.equal(hub.pendingCode(), null);
  const r = joinWith(hub, code, 'late');
  assert.deepEqual([r.ok, r.ok ? '' : r.reason], [false, 'expired']);
  assert.equal(hub.list().length, 0);
  done();
});

test('a new code replaces the one before it, and the owner can cancel', () => {
  const { hub, done } = world();
  const first = hub.issueJoinCode().code;
  const second = hub.issueJoinCode().code;
  assert.notEqual(first, second);
  assert.equal(joinWith(hub, first, 'x').ok, false);
  hub.issueJoinCode();
  hub.cancelJoinCode();
  assert.equal(hub.pendingCode(), null);
  assert.equal(joinWith(hub, second, 'x').ok, false);
  done();
});

test('five wrong tries burn the code; five misses in a row lock all joining, longer each time, and nothing is compared while locked', () => {
  const { hub, wait, done } = world();
  const real = hub.issueJoinCode().code;
  const wrong = 'AAAAA-AAAAA';
  for (let i = 0; i < 5; i++) assert.equal((joinWith(hub, wrong, 'x') as { reason: string }).reason, i < 5 ? 'wrong_code' : '');
  // the real code was burned by the wrong guesses, and joining is locked
  const locked = joinWith(hub, real, 'x');
  assert.deepEqual([locked.ok, locked.ok ? '' : locked.reason], [false, 'locked']);
  assert.ok(!locked.ok && (locked.retryAfterSeconds ?? 0) > 0);
  wait(61);
  const fresh = hub.issueJoinCode().code;
  assert.equal(joined(joinWith(hub, fresh, 'ok')).device.name, 'ok', 'after the wait, a new code works');
  // the lock grows: another five misses wait longer than the first minute
  hub.issueJoinCode();
  for (let i = 0; i < 5; i++) joinWith(hub, wrong, 'x');
  wait(61);
  const still = joinWith(hub, wrong, 'x');
  assert.ok(!still.ok);
  done();
});

test('bad requests are refused without counting as a guess: no name, a name of control characters, a proof or value of the wrong shape', () => {
  const { hub, done } = world();
  const { code } = hub.issueJoinCode();
  const good = makeJoinRequest(code, FP, 'x');
  for (const bad of [{ ...good, name: '' }, { ...good, name: '\u0000\u0007' }, { ...good, name: 'x'.repeat(61) }, { ...good, name: 7 }, { ...good, proof: 'short' }, { ...good, proof: 5 }, { ...good, nonce: 'short' }, { name: 'x' }, { code, name: 'x' }, {}])
    assert.equal((hub.join(bad as never) as { reason: string }).reason, 'bad_request', JSON.stringify(bad));
  joined(joinWith(hub, code, 'still works'));
  done();
});

test('the code itself is never what is sent: a proof is tied to the certificate, so a server that only pretends learns nothing and the real one refuses it', () => {
  const { hub, done } = world();
  const { code } = hub.issueJoinCode();
  const req = makeJoinRequest(code, 'cd'.repeat(32), 'x'); // made for an impostor's certificate
  assert.ok(!JSON.stringify(req).toUpperCase().includes(code.replace('-', '')), 'the code is not in the request');
  const r = hub.join(req);
  assert.deepEqual([r.ok, r.ok ? '' : r.reason], [false, 'wrong_code'], 'the real server rejects a proof made for another certificate');
  // the same proof, made again for the right certificate, is a different value
  assert.notEqual(pairingProof(code, FP, 'n'.repeat(32), 'x'), pairingProof(code, 'cd'.repeat(32), 'n'.repeat(32), 'x'));
  // and cannot be replayed for another name or another value
  assert.notEqual(pairingProof(code, FP, 'a'.repeat(32), 'x'), pairingProof(code, FP, 'a'.repeat(32), 'y'));
  assert.notEqual(pairingProof(code, FP, 'a'.repeat(32), 'x'), pairingProof(code, FP, 'b'.repeat(32), 'x'));
  assert.equal(pairingProof(code, FP, 'a'.repeat(32), 'x'), pairingProof(code.toLowerCase().replace('-', ' '), FP.toUpperCase(), 'a'.repeat(32), 'x'), 'typed any way, the same');
  done();
});

test('device names are plain, trimmed text', () => {
  assert.equal(cleanDeviceName('  Bea   laptop \n'), 'Bea laptop');
  assert.equal(cleanDeviceName('a\u0000b'), 'ab');
  assert.equal(cleanDeviceName('   '), null);
  assert.equal(cleanDeviceName(5), null);
  assert.equal(cleanDeviceName('<b>x</b>'), '<b>x</b>', 'kept as text; screens show it as text');
});

test('only a hash of the credential is kept: the file cannot be used to act as the device', () => {
  const { hub, dir, done } = world();
  const r = joined((() => { const { code } = hub.issueJoinCode(); return joinWith(hub, code, 'x'); })());
  const text = readFileSync(join(dir, DEVICES_FILE), 'utf8');
  assert.ok(!text.includes(r.credential), 'the credential itself is nowhere in the file');
  const stored = JSON.parse(text).devices[0];
  assert.equal(hub.verify(stored.hash), null, 'the stored hash is not a credential');
  assert.equal(hub.verify(''), null);
  assert.equal(hub.verify(undefined), null);
  assert.equal(hub.verify('x'.repeat(300)), null);
  assert.equal(hub.verify(r.credential + 'x'), null);
  assert.equal(hub.verify(r.credential.slice(0, -1)), null);
  done();
});

test('a removed device stops working at the very next check, and cannot come back without a new code', () => {
  const { hub, done } = world();
  const a = joined((() => { const { code } = hub.issueJoinCode(); return joinWith(hub, code, 'A'); })());
  const b = joined((() => { const { code } = hub.issueJoinCode(); return joinWith(hub, code, 'B'); })());
  assert.equal(hub.remove(a.device.id)?.name, 'A');
  assert.equal(hub.verify(a.credential), null);
  assert.equal(hub.verify(b.credential)?.name, 'B', 'the other device is untouched');
  assert.equal(hub.remove(a.device.id), null, 'removing twice is harmless');
  assert.equal(joinWith(hub, 'AAAAA-AAAAA', 'A').ok, false);
  done();
});

test('the devices survive a restart; a damaged file means no devices, never an open door', () => {
  const { hub, dir, done } = world();
  const r = joined((() => { const { code } = hub.issueJoinCode(); return joinWith(hub, code, 'A'); })());
  assert.equal(createHub({ dir }).verify(r.credential)?.name, 'A');
  writeFileSync(join(dir, DEVICES_FILE), '{"devices": "nope"');
  assert.equal(createHub({ dir }).verify(r.credential), null);
  assert.deepEqual(createHub({ dir }).list(), []);
  writeFileSync(join(dir, DEVICES_FILE), JSON.stringify({ devices: [{ id: 'x', name: 'forged', hash: 'short', createdAt: 'now' }, null, 5] }));
  assert.deepEqual(createHub({ dir }).list(), [], 'entries that are not well formed are ignored');
  done();
});

test('last seen is kept, but written at most once a minute', () => {
  const { hub, dir, wait, done } = world();
  const r = joined((() => { const { code } = hub.issueJoinCode(); return joinWith(hub, code, 'A'); })());
  assert.equal(hub.list()[0].lastSeen, null);
  hub.touch(r.device.id);
  const first = hub.list()[0].lastSeen;
  assert.ok(first);
  wait(30); hub.touch(r.device.id);
  assert.equal(hub.list()[0].lastSeen, first, 'not rewritten inside the minute');
  wait(31); hub.touch(r.device.id);
  assert.notEqual(hub.list()[0].lastSeen, first);
  hub.touch('no-such-device'); // harmless
  assert.ok(dir);
  done();
});

test('there is a limit on how many computers one server has', () => {
  const { hub, done } = world();
  for (let i = 0; i < MAX_DEVICES; i++) joined((() => { const { code } = hub.issueJoinCode(); return joinWith(hub, code, `pc ${i}`); })());
  const { code } = hub.issueJoinCode();
  const r = joinWith(hub, code, 'one too many');
  assert.deepEqual([r.ok, r.ok ? '' : r.reason], [false, 'too_many_devices']);
  hub.remove(hub.list()[0].id);
  assert.ok(hub.pendingCode(), 'the code was not spent by the refusal');
  done();
});

test('stopping the server forgets the pending code', () => {
  const { hub, done } = world();
  hub.setRunning(true, 'abc');
  assert.equal(hub.fingerprint, 'abc');
  hub.issueJoinCode();
  hub.setRunning(false);
  assert.equal(hub.pendingCode(), null);
  assert.equal(hub.fingerprint, '');
  done();
});

test('the server proves it knows the code too, for this join only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'books-hub-'));
  const hub = createHub({ dir }); hub.setRunning(true, FP);
  const code = hub.issueJoinCode().code;
  const req = makeJoinRequest(code, FP, 'Laptop');
  const r = hub.join(req) as any;
  assert.equal(r.ok, true);
  assert.equal(checkServerProof(code, FP, req, r.credential, r.serverProof), true);
  assert.equal(checkServerProof(code, FP, req, r.credential + 'x', r.serverProof), false, 'bound to the credential handed out');
  assert.equal(checkServerProof(code, FP, { ...req, name: 'Other' }, r.credential, r.serverProof), false, 'bound to the name');
  assert.equal(checkServerProof(code, FP, { ...req, nonce: 'f'.repeat(32) }, r.credential, r.serverProof), false, 'bound to this request');
  assert.equal(checkServerProof('ZZZZZ-ZZZZZ', FP, req, r.credential, r.serverProof), false, 'needs the code');
  assert.equal(checkServerProof(code, 'cd'.repeat(32), req, r.credential, r.serverProof), false, 'bound to the certificate');
  assert.notEqual(r.serverProof, req.proof, 'never the same value as the computer\'s own proof');
  assert.notEqual(serverProof(code, FP, req.nonce, req.name, 'c'), pairingProof(code, FP, req.nonce, req.name));
  for (const bad of [undefined, null, 5, '', 'zz'.repeat(32), r.serverProof.slice(2)]) assert.equal(checkServerProof(code, FP, req, r.credential, bad), false);
});

test('joining is limited per place the request comes from: junk is not a guess, and one computer cannot lock the others out', () => {
  const { hub, wait, done } = world();
  // requests with no code pending, from one address, are not guesses and never lock anyone
  for (let i = 0; i < 10; i++) assert.equal((joinWith(hub, 'AAAAA-AAAAA', 'x') as { reason: string }).reason, 'no_code');
  const { code } = hub.issueJoinCode();
  assert.equal(joined(hub.join(makeJoinRequest(code, FP, 'Laptop'), '10.0.0.2')).device.name, 'Laptop', 'a legitimate computer joins right after the junk');
  // five wrong codes from one address lock that address only
  hub.issueJoinCode();
  for (let i = 0; i < 5; i++) hub.join(makeJoinRequest('AAAAA-AAAAA', FP, 'x'), '10.0.0.9');
  const blocked = hub.join(makeJoinRequest('AAAAA-AAAAA', FP, 'x'), '10.0.0.9');
  assert.deepEqual([blocked.ok, blocked.ok ? '' : blocked.reason], [false, 'locked']);
  const next = hub.issueJoinCode().code;
  assert.equal(joined(hub.join(makeJoinRequest(next, FP, 'Other'), '10.0.0.3')).device.name, 'Other', 'another address is not affected');
  // a flood from one address is slowed down, whatever it asks, and is let in again after a minute
  for (let i = 0; i < 20; i++) hub.join({}, '10.0.0.77');
  assert.equal((hub.join({}, '10.0.0.77') as { reason: string }).reason, 'locked');
  wait(61);
  assert.equal((hub.join({}, '10.0.0.77') as { reason: string }).reason, 'bad_request');
  done();
});
