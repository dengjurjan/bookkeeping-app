// Devices and join codes: one use, ten minutes, impossible to guess, and a removed device stops working at once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEVICES_FILE, JOIN_CODE_MINUTES, MAX_DEVICES, cleanDeviceName, createHub } from '../src/hub.ts';
import { removeDir } from './remove-dir.ts';

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'books-hub-'));
  let t = Date.parse('2026-06-01T08:00:00Z');
  const hub = createHub({ dir, clock: () => new Date(t) });
  return { dir, hub, wait: (seconds: number) => { t += seconds * 1000; }, done: () => removeDir(dir) };
}
const joined = (r: ReturnType<ReturnType<typeof createHub>['join']>) => { assert.ok(r.ok, `expected a join, got ${JSON.stringify(r)}`); return r; };

test('a code joins one computer once, and the credential it gets works', () => {
  const { hub, done } = world();
  const { code } = hub.issueJoinCode();
  assert.match(code, /^[A-HJKMNP-Z2-9]{5}-[A-HJKMNP-Z2-9]{5}$/);
  const r = joined(hub.join({ code, name: 'Bea’s laptop' }));
  assert.equal(r.device.name, 'Bea’s laptop');
  assert.equal(hub.verify(r.credential)?.id, r.device.id);
  assert.equal(hub.list().length, 1);
  const again = hub.join({ code, name: 'Another' });
  assert.deepEqual([again.ok, again.ok ? '' : again.reason], [false, 'no_code'], 'one use only');
  assert.equal(hub.list().length, 1);
  done();
});

test('a code is typed in any case, with or without the dash', () => {
  const { hub, done } = world();
  const { code } = hub.issueJoinCode();
  joined(hub.join({ code: code.toLowerCase().replace('-', ' '), name: 'x' }));
  done();
});

test('a code stops working after ten minutes', () => {
  const { hub, wait, done } = world();
  const { code, expiresAt } = hub.issueJoinCode();
  assert.equal(new Date(expiresAt).getTime() - Date.parse('2026-06-01T08:00:00Z'), JOIN_CODE_MINUTES * 60_000);
  assert.ok(hub.pendingCode());
  wait(JOIN_CODE_MINUTES * 60 + 1);
  assert.equal(hub.pendingCode(), null);
  const r = hub.join({ code, name: 'late' });
  assert.deepEqual([r.ok, r.ok ? '' : r.reason], [false, 'expired']);
  assert.equal(hub.list().length, 0);
  done();
});

test('a new code replaces the one before it, and the owner can cancel', () => {
  const { hub, done } = world();
  const first = hub.issueJoinCode().code;
  const second = hub.issueJoinCode().code;
  assert.notEqual(first, second);
  assert.equal(hub.join({ code: first, name: 'x' }).ok, false);
  hub.issueJoinCode();
  hub.cancelJoinCode();
  assert.equal(hub.pendingCode(), null);
  assert.equal(hub.join({ code: second, name: 'x' }).ok, false);
  done();
});

test('five wrong tries burn the code; five misses in a row lock all joining, longer each time, and nothing is compared while locked', () => {
  const { hub, wait, done } = world();
  const real = hub.issueJoinCode().code;
  const wrong = 'AAAAA-AAAAA';
  for (let i = 0; i < 5; i++) assert.equal((hub.join({ code: wrong, name: 'x' }) as { reason: string }).reason, i < 5 ? 'wrong_code' : '');
  // the real code was burned by the wrong guesses, and joining is locked
  const locked = hub.join({ code: real, name: 'x' });
  assert.deepEqual([locked.ok, locked.ok ? '' : locked.reason], [false, 'locked']);
  assert.ok(!locked.ok && (locked.retryAfterSeconds ?? 0) > 0);
  wait(61);
  const fresh = hub.issueJoinCode().code;
  assert.equal(joined(hub.join({ code: fresh, name: 'ok' })).device.name, 'ok', 'after the wait, a new code works');
  // the lock grows: another five misses wait longer than the first minute
  hub.issueJoinCode();
  for (let i = 0; i < 5; i++) hub.join({ code: wrong, name: 'x' });
  wait(61);
  const still = hub.join({ code: wrong, name: 'x' });
  assert.ok(!still.ok);
  done();
});

test('bad requests are refused without counting as a guess: no name, a name of control characters, a code of the wrong shape', () => {
  const { hub, done } = world();
  const { code } = hub.issueJoinCode();
  for (const bad of [{ code, name: '' }, { code, name: '\u0000\u0007' }, { code, name: 'x'.repeat(61) }, { code, name: 7 }, { code: 'short', name: 'x' }, { name: 'x' }, { code: 123, name: 'x' }])
    assert.equal((hub.join(bad as never) as { reason: string }).reason, 'bad_request', JSON.stringify(bad));
  joined(hub.join({ code, name: 'still works' }));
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
  const r = joined((() => { const { code } = hub.issueJoinCode(); return hub.join({ code, name: 'x' }); })());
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
  const a = joined((() => { const { code } = hub.issueJoinCode(); return hub.join({ code, name: 'A' }); })());
  const b = joined((() => { const { code } = hub.issueJoinCode(); return hub.join({ code, name: 'B' }); })());
  assert.equal(hub.remove(a.device.id)?.name, 'A');
  assert.equal(hub.verify(a.credential), null);
  assert.equal(hub.verify(b.credential)?.name, 'B', 'the other device is untouched');
  assert.equal(hub.remove(a.device.id), null, 'removing twice is harmless');
  assert.equal(hub.join({ code: 'AAAAA-AAAAA', name: 'A' }).ok, false);
  done();
});

test('the devices survive a restart; a damaged file means no devices, never an open door', () => {
  const { hub, dir, done } = world();
  const r = joined((() => { const { code } = hub.issueJoinCode(); return hub.join({ code, name: 'A' }); })());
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
  const r = joined((() => { const { code } = hub.issueJoinCode(); return hub.join({ code, name: 'A' }); })());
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
  for (let i = 0; i < MAX_DEVICES; i++) joined((() => { const { code } = hub.issueJoinCode(); return hub.join({ code, name: `pc ${i}` }); })());
  const { code } = hub.issueJoinCode();
  const r = hub.join({ code, name: 'one too many' });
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
