// Profile: first name, last name and picture. Each rule is tried at every layer: the shared validation, the engine, the database on its
// own (raw SQL, as if the engine were bypassed), the permissions, the HTTP routes and the health check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { MIGRATIONS, openDb } from '../src/db.ts';
import { createService, type Service } from '../src/service.ts';
import { createWorkspace } from '../src/workspace.ts';
import { createApp } from '../src/server.ts';
import { avatarProblem, initialsOf, shownName } from '../src/profile.ts';
import Database from 'better-sqlite3-multiple-ciphers';
import { secureOwner } from './support.ts';
import { removeDir } from './remove-dir.ts';
import { createServer, fetch } from './secure.ts';

const PW = 'a long enough passphrase';
const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const issuePaths = (fn: () => unknown): string[] => { try { fn(); return []; } catch (e: any) { return (e.issues ?? []).map((i: any) => i.path); } };

// ---- small real and crafted pictures
const crc32 = (b: Buffer) => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
const chunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
};
/** A genuine PNG of the given size, filled with one color. */
function png(w = 4, h = 4): Buffer {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, 0x80)]);
  const raw = Buffer.concat(Array.from({ length: Math.min(h, 8) }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
/** The header of a JPEG that claims this size (enough for the size check). */
function jpeg(w = 8, h = 8): Buffer {
  const sof = Buffer.alloc(17); sof.writeUInt16BE(17 - 0, 0); sof[2] = 8; sof.writeUInt16BE(h, 3); sof.writeUInt16BE(w, 5); sof[7] = 3;
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x4a, 0x46]), Buffer.from([0xff, 0xc0]), sof, Buffer.from([0xff, 0xda, 0x00, 0x02, 0xff, 0xd9])]);
}
/** A WebP (extended format) header that claims this size. */
function webp(w = 8, h = 8): Buffer {
  const vp8x = Buffer.alloc(10); const wm = w - 1, hm = h - 1;
  vp8x[4] = wm & 255; vp8x[5] = (wm >> 8) & 255; vp8x[6] = (wm >> 16) & 255; vp8x[7] = hm & 255; vp8x[8] = (hm >> 8) & 255; vp8x[9] = (hm >> 16) & 255;
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), Buffer.from('VP8X', 'latin1'), Buffer.from([10, 0, 0, 0]), vp8x, Buffer.alloc(8)]);
  const size = Buffer.alloc(4); size.writeUInt32LE(body.length);
  return Buffer.concat([Buffer.from('RIFF', 'latin1'), size, body]);
}
const b64 = (b: Buffer) => b.toString('base64');
const pic = (b: Buffer, contentType = 'image/png') => ({ contentType, contentBase64: b64(b) });

function company() {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => '2026-06-30' });
  const owner = svc.listUsers()[0];
  secureOwner(svc);
  const bea = svc.createUser({ username: 'bea', firstName: 'Bea', lastName: 'Bookkeeper', role: 'bookkeeper', password: PW });
  secureOwner(svc);
  const vic = svc.createUser({ username: 'vic', role: 'viewer', password: PW });
  const as = <T>(u: { id: string }, fn: () => T) => svc.as(u.id, fn);
  return { db, svc, owner, bea, vic, as };
}
const healthy = (svc: Service) => { const r = svc.checkBooks(); assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => !c.ok))); };

// ================================================================= the shown name

test('the shown name is "First Last" when both are filled in, and the username otherwise', () => {
  const { svc, as, owner, bea, vic } = company();
  assert.equal(owner.name, 'owner');
  assert.equal(bea.name, 'Bea Bookkeeper');
  assert.equal(vic.name, 'vic');
  assert.equal(shownName('Ada', 'Lovelace', 'ada1'), 'Ada Lovelace');
  assert.equal(shownName(null, null, 'ada1'), 'ada1');
  secureOwner(svc);
  const ada = svc.createUser({ username: 'ada', firstName: '  Ada ', lastName: 'Love   lace', role: 'viewer' });
  assert.equal(ada.name, 'Ada Love lace', 'extra spaces are tidied, not stored');
  assert.deepEqual([ada.firstName, ada.lastName], ['Ada', 'Love lace']);
  // the same name is what the audit trail shows
  as(bea, () => svc.updateProfile(bea.id, { firstName: 'Bea', lastName: 'Bookkeeper' }));
  const entry = svc.listAudit({ recordId: bea.id }).find((a) => a.action === 'profile_update');
  assert.equal(entry?.user, 'Bea Bookkeeper', 'the audit trail shows the same name');
  assert.ok(svc.listAudit({ limit: 500 }).every((a) => typeof a.user === 'string' && a.user.length > 0));
  healthy(svc);
});

test('initials: two letters from a full name, from the username parts otherwise, one for a plain username', () => {
  assert.equal(initialsOf('Ada', 'Lovelace', 'x'), 'AL');
  assert.equal(initialsOf('émile', 'zola', 'x'), 'ÉZ');
  assert.equal(initialsOf(null, null, 'jane.doe'), 'JD');
  assert.equal(initialsOf(null, null, 'jane_van-doe'), 'JV');
  assert.equal(initialsOf(null, null, 'owner'), 'O');
  assert.equal(initialsOf('Ada', null, 'ada'), 'A', 'a half-filled name is not used');
  const { bea, vic, owner } = company();
  assert.deepEqual([bea.initials, vic.initials, owner.initials], ['BB', 'V', 'O']);
});

test('first and last name go together, are limited and tidied, and can be cleared', () => {
  const { svc, as, vic } = company();
  secureOwner(svc);
  assert.deepEqual(issuePaths(() => svc.createUser({ username: 'x1x', firstName: 'Only', role: 'viewer' })), ['lastName']);
  secureOwner(svc);
  assert.deepEqual(issuePaths(() => svc.createUser({ username: 'x2x', lastName: 'Only', role: 'viewer' })), ['firstName']);
  assert.deepEqual(issuePaths(() => as(vic, () => svc.updateProfile(vic.id, { firstName: 'Vic', lastName: null }))), ['lastName']);
  assert.deepEqual(issuePaths(() => as(vic, () => svc.updateProfile(vic.id, { firstName: 'V'.repeat(40), lastName: 'Ok' }))), ['firstName']);
  assert.deepEqual(issuePaths(() => as(vic, () => svc.updateProfile(vic.id, { firstName: 'Vic', lastName: 'L'.repeat(40) }))), ['lastName']);
  const longest = as(vic, () => svc.updateProfile(vic.id, { firstName: 'V'.repeat(39), lastName: 'L'.repeat(39) })) as any;
  assert.equal(longest.name.length, 79);
  // whitespace-only counts as empty; tabs and line breaks never get stored
  assert.deepEqual(issuePaths(() => as(vic, () => svc.updateProfile(vic.id, { firstName: '   ', lastName: 'Lee' }))), ['firstName']);
  const tidy = as(vic, () => svc.updateProfile(vic.id, { firstName: 'Vic\t\n', lastName: 'Viewer\u0000' })) as any;
  assert.equal(tidy.name, 'Vic Viewer');
  const cleared = as(vic, () => svc.updateProfile(vic.id, { firstName: '', lastName: '  ' })) as any;
  assert.deepEqual([cleared.name, cleared.firstName, cleared.lastName], ['vic', null, null]);
  assert.equal(code(() => as(vic, () => svc.updateProfile(vic.id, {}))), 'validation_failed', 'leaving the names out is not the same as clearing them');
  assert.equal(code(() => as(vic, () => svc.updateProfile(vic.id, { firstName: 5, lastName: {} }))), 'validation_failed');
  healthy(svc);
});

test('a profile change is in the audit trail with who made it', () => {
  const { svc, as, owner, vic } = company();
  as(owner, () => svc.updateProfile(vic.id, { firstName: 'Victor', lastName: 'Viewer' }));
  const e = svc.listAudit({ limit: 500 }).find((a: any) => a.action === 'profile_update' && a.recordId === vic.id) as any;
  assert.ok(e, 'no audit entry');
  assert.deepEqual(e.detail.after, { firstName: 'Victor', lastName: 'Viewer' });
  assert.equal(e.detail.by, owner.id);
});

// ================================================================= the database on its own

test('the database refuses bad names and a shown name that does not follow the rule', () => {
  const { db, vic } = company();
  const upd = (sql: string, ...p: any[]) => db.prepare(sql).run(...p);
  const refused = (label: string, re: RegExp, sql: string, ...p: any[]) => assert.throws(() => upd(sql, ...p), re, label);
  refused('first name alone', /go together/, "UPDATE users SET first_name = 'Vic', name = 'vic' WHERE id = ?", vic.id);
  refused('last name alone', /go together/, "UPDATE users SET last_name = 'Vic' WHERE id = ?", vic.id);
  refused('name that is not the shown name', /shown name/, "UPDATE users SET name = 'Someone Else' WHERE id = ?", vic.id);
  refused('parts changed without the shown name', /shown name/, "UPDATE users SET first_name = 'A', last_name = 'B' WHERE id = ?", vic.id);
  refused('empty first name', /first name must be/, "UPDATE users SET first_name = '', last_name = 'B', name = ' B' WHERE id = ?", vic.id);
  refused('padded name', /first name must be/, "UPDATE users SET first_name = 'A ', last_name = 'B', name = 'A  B' WHERE id = ?", vic.id);
  refused('double space', /last name must be/, "UPDATE users SET first_name = 'A', last_name = 'B  C', name = 'A B  C' WHERE id = ?", vic.id);
  refused('control character', /first name must be/, "UPDATE users SET first_name = 'A' || char(7), last_name = 'B', name = 'A' || char(7) || ' B' WHERE id = ?", vic.id);
  refused('embedded NUL', /first name must be/, "UPDATE users SET first_name = 'A' || char(0) || 'x', last_name = 'B', name = 'A' || char(0) || 'x B' WHERE id = ?", vic.id);
  refused('too long', /last name must be/, `UPDATE users SET first_name = 'A', last_name = '${'L'.repeat(40)}', name = 'A ${'L'.repeat(40)}' WHERE id = ?`, vic.id);
  refused('insert with a wrong shown name', /shown name/, "INSERT INTO users(id, name, username, role, active) VALUES ('u-x', 'Not the username', 'newbie', 'viewer', 1)");
  refused('insert with half a name', /go together/, "INSERT INTO users(id, name, first_name, username, role, active) VALUES ('u-y', 'newbie2', 'Only', 'newbie2', 'viewer', 1)");
  refused('changing the username without the shown name', /shown name/, "UPDATE users SET username = 'victor' WHERE id = ?", vic.id);
  upd("UPDATE users SET first_name = 'Vic', last_name = 'Viewer', name = 'Vic Viewer' WHERE id = ?", vic.id); // the allowed way works
});

test('the database refuses a picture that is partial, the wrong type, too big or not what it says', () => {
  const { db, vic } = company();
  const sha = 'a'.repeat(64);
  const set = (type: string | null, bytes: Buffer | null, s: string | null = sha) =>
    () => db.prepare('UPDATE users SET avatar = ?, avatar_type = ?, avatar_sha256 = ? WHERE id = ?').run(bytes, type, s, vic.id);
  assert.throws(set('image/png', null), /go together/);
  assert.throws(set(null, png()), /go together/);
  assert.throws(set('image/png', png(), null), /go together/);
  assert.throws(set('image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>')), /PNG, JPEG or WebP/);
  assert.throws(set('image/gif', Buffer.from('GIF89a' + 'x'.repeat(30))), /PNG, JPEG or WebP/);
  assert.throws(set('image/png', jpeg()), /content matches its type/, 'a JPEG that says it is a PNG');
  assert.throws(set('image/jpeg', Buffer.from('<html><script>alert(1)</script></html>')), /content matches its type/);
  assert.throws(set('image/png', Buffer.concat([png(), Buffer.alloc(128 * 1024)])), /at most 131072 bytes/);
  assert.throws(set('image/webp', Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(20)])), /content matches its type/);
  assert.throws(set('image/png', png(), 'tooshort'), /content matches its type/);
  assert.throws(() => db.prepare("UPDATE users SET avatar = 'just text', avatar_type = 'image/png', avatar_sha256 = ? WHERE id = ?").run(sha, vic.id), /content matches its type/);
  set('image/png', png())(); // a real one is allowed
  set(null, null, null)();
});

test('a migrated older company keeps its people, shown by username', () => {
  const raw = new Database(':memory:');
  raw.pragma('recursive_triggers = ON');
  for (const m of MIGRATIONS.slice(0, 10)) raw.exec(m);
  raw.prepare("INSERT INTO users(id, name, username, role, active, created_at) VALUES ('u-old', 'Old Timer', 'oldtimer', 'owner', 1, '2026-01-01')").run();
  raw.exec(MIGRATIONS[10]);
  const row = raw.prepare("SELECT name, first_name, last_name, avatar FROM users WHERE id = 'u-old'").get() as any;
  assert.deepEqual([row.name, row.first_name, row.last_name, row.avatar], ['oldtimer', null, null, null]);
});

// ================================================================= who may change what

test('everyone may change their own profile; only an owner may change anyone else\'s', () => {
  const { svc, as, owner, bea, vic } = company();
  assert.equal((as(vic, () => svc.updateProfile(vic.id, { firstName: 'Vic', lastName: 'Viewer' })) as any).name, 'Vic Viewer', 'a viewer may change their own');
  assert.equal(code(() => as(vic, () => svc.updateProfile(bea.id, { firstName: 'X', lastName: 'Y' }))), 'forbidden');
  assert.equal(code(() => as(bea, () => svc.updateProfile(owner.id, { firstName: 'X', lastName: 'Y' }))), 'forbidden');
  assert.equal(code(() => as(vic, () => svc.setAvatar(bea.id, pic(png())))), 'forbidden');
  assert.equal(code(() => as(vic, () => svc.removeAvatar(bea.id))), 'forbidden');
  assert.equal(code(() => as(vic, () => svc.readAvatar(bea.id))), 'forbidden');
  assert.equal((as(owner, () => svc.updateProfile(bea.id, { firstName: 'Beatrice', lastName: 'B' })) as any).name, 'Beatrice B');
  // asking about a person who does not exist does not reveal anything to someone who may not manage people
  assert.equal(code(() => as(vic, () => svc.updateProfile('no-such-id', { firstName: 'X', lastName: 'Y' }))), 'forbidden');
  assert.equal(code(() => as(owner, () => svc.updateProfile('no-such-id', { firstName: 'X', lastName: 'Y' }))), 'not_found');
  // a person who has been made inactive cannot change anything
  svc.updateUser(vic.id, { active: false });
  assert.equal(code(() => as(vic, () => svc.updateProfile(vic.id, { firstName: 'Z', lastName: 'Z' }))), 'forbidden');
  healthy(svc);
});

// ================================================================= the picture

test('a picture is accepted as PNG, JPEG or WebP, replaced, read back unchanged and removed', () => {
  const { svc, as, vic } = company();
  assert.equal(vic.avatarVersion, null);
  const one = png();
  const set1 = as(vic, () => svc.setAvatar(vic.id, pic(one))) as any;
  assert.ok(set1.avatarVersion && /^[0-9a-f]{16}$/.test(set1.avatarVersion));
  const back = as(vic, () => svc.readAvatar(vic.id));
  assert.equal(back.contentType, 'image/png');
  assert.ok(back.bytes.equals(one));
  const set2 = as(vic, () => svc.setAvatar(vic.id, pic(jpeg(), 'image/jpeg'))) as any;
  assert.notEqual(set2.avatarVersion, set1.avatarVersion, 'the version changes with the picture');
  assert.equal(as(vic, () => svc.readAvatar(vic.id)).contentType, 'image/jpeg');
  as(vic, () => svc.setAvatar(vic.id, pic(webp(), 'image/webp')));
  assert.equal(as(vic, () => svc.readAvatar(vic.id)).contentType, 'image/webp');
  as(vic, () => svc.setAvatar(vic.id, { contentType: 'image/png', contentBase64: `data:image/png;base64,${b64(one)}` })); // a data: URL is accepted too
  assert.ok(as(vic, () => svc.readAvatar(vic.id)).bytes.equals(one));
  const removed = as(vic, () => svc.removeAvatar(vic.id)) as any;
  assert.equal(removed.avatarVersion, null);
  assert.equal(code(() => as(vic, () => svc.readAvatar(vic.id))), 'not_found');
  assert.equal((as(vic, () => svc.removeAvatar(vic.id)) as any).avatarVersion, null, 'removing nothing is harmless');
  healthy(svc);
});

test('the engine refuses pictures that are the wrong type, not real, too big or too large in pixels', () => {
  const { svc, as, vic } = company();
  const set = (b: Buffer | string, type = 'image/png') => () => as(vic, () => svc.setAvatar(vic.id, typeof b === 'string' ? { contentType: type, contentBase64: b } : pic(b, type)));
  assert.deepEqual(issuePaths(set(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/svg+xml')), ['contentType']);
  assert.deepEqual(issuePaths(set(Buffer.from('GIF89aaaaaaaaaaaaaaaa'), 'image/gif')), ['contentType']);
  assert.deepEqual(issuePaths(set(Buffer.from('<html><script>alert(1)</script></html>'))), ['contentBase64'], 'HTML dressed as a PNG');
  assert.deepEqual(issuePaths(set(jpeg(), 'image/png')), ['contentBase64'], 'a JPEG that says it is a PNG');
  assert.deepEqual(issuePaths(set(png(), 'image/jpeg')), ['contentBase64']);
  assert.deepEqual(issuePaths(set('!!!not base64!!!')), ['contentBase64']);
  assert.deepEqual(issuePaths(set('')), ['contentBase64']);
  assert.deepEqual(issuePaths(set(Buffer.concat([png(), Buffer.alloc(130 * 1024, 1)]))), ['contentBase64'], 'larger than 128 KB');
  assert.deepEqual(issuePaths(set(Buffer.alloc(300_000, 65).toString('base64'))), ['contentBase64'], 'larger than the request allows');
  for (const [name, big] of [['png', png(5000, 5000)], ['jpeg', jpeg(5000, 5000)], ['webp', webp(5000, 5000)]] as const) {
    assert.deepEqual(issuePaths(set(big, `image/${name}`)), ['contentBase64'], `${name} claiming 5000 by 5000 pixels`);
  }
  assert.ok(avatarProblem('image/png', png(1024, 1024)) === null, 'exactly the limit is fine');
  assert.ok(avatarProblem('image/png', png(1025, 10)) !== null);
  assert.ok(avatarProblem('image/png', png(0, 0)) !== null, 'zero pixels');
  assert.ok(avatarProblem('image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xda])) !== null, 'a JPEG with no readable size');
  assert.equal((svc.listUsers().find((u) => u.id === vic.id) as any).avatarVersion, null, 'nothing was stored by any refused attempt');
  healthy(svc);
});

test('the picture itself never goes into the audit trail, only its fingerprint', () => {
  const { svc, as, vic } = company();
  const p = png(6, 6);
  as(vic, () => svc.setAvatar(vic.id, pic(p)));
  const all = JSON.stringify(svc.listAudit({ limit: 500 }));
  assert.ok(!all.includes(b64(p).slice(0, 40)), 'picture bytes leaked into the audit trail');
  const e = svc.listAudit({ limit: 500 }).find((a: any) => a.action === 'avatar_set') as any;
  assert.ok(e && /^[0-9a-f]{64}$/.test(e.detail.sha256) && e.detail.size === p.length && e.detail.by === vic.id);
  as(vic, () => svc.removeAvatar(vic.id));
  assert.ok(svc.listAudit({ limit: 500 }).some((a: any) => a.action === 'avatar_removed'));
});

test('the health check notices a picture or a shown name that was changed behind the engine\'s back', () => {
  const { db, svc, as, vic } = company();
  as(vic, () => svc.setAvatar(vic.id, pic(png())));
  healthy(svc);
  // another real-looking PNG, so the database accepts it, but its fingerprint no longer matches
  db.prepare('UPDATE users SET avatar = ? WHERE id = ?').run(png(5, 5), vic.id);
  const r = svc.checkBooks();
  assert.equal(r.ok, false);
  assert.ok(r.checks.some((c) => c.id === 'profiles_valid' && !c.ok), JSON.stringify(r.checks.filter((c) => !c.ok)));
  // and a name that drifted, with the safeguards switched off as someone editing the file directly could
  const { db: db2, svc: svc2 } = company();
  db2.exec('DROP TRIGGER users_profile_valid_update');
  db2.exec("UPDATE users SET name = 'Impostor' WHERE username = 'vic'");
  assert.ok(svc2.checkBooks().checks.some((c) => c.id === 'profiles_valid' && !c.ok));
  assert.ok(svc2.checkBooks().checks.some((c) => !c.ok && /safeguard|trigger/i.test(c.name + c.detail)), 'the missing safeguard is reported too');
});

// ================================================================= through the real HTTP address

test('over HTTP: sign in, set and fetch a picture, change a name; others are refused', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-prof-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Profile Co' });
  const server = createServer(createApp(ws, { withoutSecret: true, devLog: true }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); });
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, path: string, o: { body?: unknown; token?: string } = {}) => {
    const res = await fetch(`https://127.0.0.1:${port}${path}`, {
      method, headers: { ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) },
      body: o.body === undefined ? undefined : JSON.stringify(o.body),
    });
    return { status: res.status, headers: res.headers, buf: Buffer.from(await res.arrayBuffer()) };
  };
  const json = (r: { buf: Buffer }) => JSON.parse(r.buf.toString('utf8'));
  const ownerId = (json(await call('GET', '/api/users')) as any[]).find((u) => u.role === 'owner').id as string;
  assert.equal((await call('POST', `/api/users/${ownerId}/password`, { body: { newPassword: 'purple tractor window 99' } })).status, 200);
  assert.equal((await call('PUT', '/api/session/auto-sign-in', { body: { userId: null } })).status, 200); // from now on nobody is signed in unless they sign in
  const ownerToken = json(await call('POST', '/api/session/login', { body: { username: 'owner', password: 'purple tractor window 99' } })).token as string;
  const mk = async (username: string, role: string) => {
    const r = await call('POST', '/api/users', { token: ownerToken, body: { username, role, password: PW } });
    assert.equal(r.status, 200, r.buf.toString());
    const login = await call('POST', '/api/session/login', { body: { username, password: PW } });
    return { id: json(r).id as string, token: json(login).token as string };
  };
  const vic = await mk('vic', 'viewer');
  const bea = await mk('bea', 'bookkeeper');
  const p = png();
  const put = await call('PUT', `/api/users/${vic.id}/avatar`, { token: vic.token, body: pic(p) });
  assert.equal(put.status, 200, put.buf.toString());
  assert.ok(json(put).avatarVersion);
  const get = await call('GET', `/api/users/${vic.id}/avatar`, { token: vic.token });
  assert.equal(get.status, 200);
  assert.equal(get.headers.get('content-type'), 'image/png');
  assert.equal(get.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(get.buf.equals(p));
  assert.equal((await call('GET', `/api/users/${vic.id}/avatar`)).status, 401, 'no token, no picture');
  assert.equal((await call('GET', `/api/users/${vic.id}/avatar`, { token: bea.token })).status, 403, 'a bookkeeper may not read a viewer\'s picture');
  assert.equal((await call('PUT', `/api/users/${bea.id}/avatar`, { token: vic.token, body: pic(p) })).status, 403);
  assert.equal((await call('DELETE', `/api/users/${bea.id}/avatar`, { token: vic.token })).status, 403);
  assert.equal((await call('PUT', `/api/users/${bea.id}/profile`, { token: vic.token, body: { firstName: 'X', lastName: 'Y' } })).status, 403);
  const bad = await call('PUT', `/api/users/${vic.id}/avatar`, { token: vic.token, body: pic(Buffer.from('<svg/>'), 'image/png') });
  assert.equal(bad.status, 422);
  const name = await call('PUT', `/api/users/${vic.id}/profile`, { token: vic.token, body: { firstName: 'Vic', lastName: 'Viewer' } });
  assert.equal(name.status, 200);
  assert.equal(json(name).name, 'Vic Viewer');
  const me = json(await call('GET', '/api/session', { token: vic.token }));
  assert.equal(me.user.name, 'Vic Viewer');
  assert.equal(me.user.avatarVersion, json(put).avatarVersion);
  assert.ok(!JSON.stringify(me).includes(b64(p)), 'the picture bytes are not sent with the session');
  assert.equal((await call('DELETE', `/api/users/${vic.id}/avatar`, { token: vic.token })).status, 200);
  assert.equal((await call('GET', `/api/users/${vic.id}/avatar`, { token: vic.token })).status, 404);
});
