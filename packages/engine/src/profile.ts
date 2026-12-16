// A person's profile: first name, last name and picture. Same principles as the other modules (PLAN.md section 12): the engine checks
// everything and says why in plain language, the database refuses the same things on its own, and the health check proves the result.
import { createHash } from 'node:crypto';
import type { ZodType } from 'zod';
import type { Db } from './db.ts';
import { ApiError } from './errors.ts';
import { avatarInput, profileInput } from '../../shared/src/index.ts';
import { MAX_AVATAR_BYTES, MAX_AVATAR_PIXELS } from './profile-schema.ts';

type Row = Record<string, any>;
type Issue = { path: string; message: string };

export type ProfileCtx = {
  db: Db;
  tx: <T>(fn: () => T) => T;
  validate: <T>(schema: ZodType<T>, input: unknown) => T;
  log: (table: string, recordId: string, action: string, detail: unknown) => void;
  actor: () => string;
  requirePerm: (p: 'read') => void;
  /** True when the signed-in person may manage other people (owners). */
  canManageUsers: () => boolean;
  /** The person as the API shows them. */
  userDto: (id: string) => unknown;
};

const refuse = (status: number, code: string, message: string, issues: Issue[] = []) => new ApiError(status, code, message, issues);

/** The one rule for the name shown everywhere: "First Last" when both are filled in, the username otherwise. */
export const shownName = (first: string | null, last: string | null, username: string) => (first && last ? `${first} ${last}` : username);

/** Initials for the round picture shown when there is no image. */
export function initialsOf(first: string | null, last: string | null, username: string): string {
  const letter = (s: string) => (Array.from(s)[0] ?? '').toUpperCase();
  if (first && last) return letter(first) + letter(last);
  const parts = username.split(/[._-]+/).filter(Boolean);
  return parts.length >= 2 ? letter(parts[0]) + letter(parts[1]) : letter(parts[0] ?? username);
}

// ---------------------------------------------------------------- reading the size of an image without decoding it
// A small file can still describe a gigantic picture that freezes a browser when drawn, so the size is read from the header and limited.
export type Size = { width: number; height: number };

export function pngSize(b: Buffer): Size | null {
  if (b.length < 24 || b.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}
export function jpegSize(b: Buffer): Size | null {
  let i = 2;
  for (let n = 0; n < 200 && i + 4 <= b.length; n++) {
    if (b[i] !== 0xff) return null;
    let marker = b[i + 1];
    while (marker === 0xff && i + 2 < b.length) { i++; marker = b[i + 1]; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    if (marker === 0xd9 || marker === 0xda) return null; // reached the picture data without finding a size
    const len = b.readUInt16BE(i + 2);
    if (len < 2) return null;
    const sof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (sof) return i + 9 <= b.length ? { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) } : null;
    i += 2 + len;
  }
  return null;
}
function webpSize(b: Buffer): Size | null {
  if (b.length < 30) return null;
  const kind = b.toString('latin1', 12, 16);
  if (kind === 'VP8X') return { width: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), height: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) };
  if (kind === 'VP8 ') return b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a ? { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff } : null;
  if (kind === 'VP8L') { if (b[20] !== 0x2f) return null; const v = b.readUInt32LE(21); return { width: (v & 0x3fff) + 1, height: ((v >>> 14) & 0x3fff) + 1 }; }
  return null;
}

const SIGNATURE: Record<string, (b: Buffer) => boolean> = {
  'image/png': (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/jpeg': (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/webp': (b) => b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP',
};
const SIZE: Record<string, (b: Buffer) => Size | null> = { 'image/png': pngSize, 'image/jpeg': jpegSize, 'image/webp': webpSize };

/** Why these bytes are not an acceptable picture of the stated type, or null when they are. */
export function avatarProblem(contentType: string, bytes: Buffer): string | null {
  if (bytes.length === 0) return 'The picture is empty.';
  if (bytes.length > MAX_AVATAR_BYTES) return `The picture is larger than ${MAX_AVATAR_BYTES / 1024} KB. Choose a smaller one.`;
  const sig = SIGNATURE[contentType];
  if (!sig) return 'Use a PNG, JPEG or WebP picture.';
  if (!sig(bytes)) return 'The file is not really that kind of picture.';
  const size = SIZE[contentType](bytes);
  if (!size || size.width < 1 || size.height < 1) return 'The size of the picture could not be read.';
  if (size.width > MAX_AVATAR_PIXELS || size.height > MAX_AVATAR_PIXELS) return `The picture is ${size.width} by ${size.height} pixels. At most ${MAX_AVATAR_PIXELS} by ${MAX_AVATAR_PIXELS}.`;
  return null;
}

export function createProfile(ctx: ProfileCtx) {
  const { db, tx, validate, log, actor, requirePerm, canManageUsers, userDto } = ctx;

  /** Everyone may change their own profile; owners may change anyone's. Anyone else is refused, whatever the screen shows. */
  function target(id: string): Row {
    requirePerm('read');
    const row = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Row | undefined;
    if (id !== actor() && !canManageUsers()) throw refuse(403, 'forbidden', 'You can only change your own profile.');
    if (!row) throw refuse(404, 'not_found', 'User not found');
    return row;
  }

  function updateProfile(id: string, input: unknown) {
    const before = target(id);
    const p = validate(profileInput, input);
    const shown = shownName(p.firstName, p.lastName, before.username);
    return tx(() => {
      db.prepare('UPDATE users SET first_name = ?, last_name = ?, name = ? WHERE id = ?').run(p.firstName, p.lastName, shown, id);
      log('users', id, 'profile_update', {
        before: { firstName: before.first_name ?? null, lastName: before.last_name ?? null },
        after: { firstName: p.firstName, lastName: p.lastName },
        by: actor(),
      });
      return userDto(id);
    });
  }

  function setAvatar(id: string, input: unknown) {
    target(id);
    const a = validate(avatarInput, input);
    const encoded = a.contentBase64.replace(/^data:[^;]+;base64,/, '');
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 === 1) throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'contentBase64', message: 'The picture could not be read.' }]);
    const bytes = Buffer.from(encoded, 'base64');
    const problem = avatarProblem(a.contentType, bytes);
    if (problem) throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'contentBase64', message: problem }]);
    const sha = createHash('sha256').update(bytes).digest('hex');
    return tx(() => {
      const old = db.prepare('SELECT avatar_sha256 FROM users WHERE id = ?').get(id) as Row;
      db.prepare('UPDATE users SET avatar = ?, avatar_type = ?, avatar_sha256 = ? WHERE id = ?').run(bytes, a.contentType, sha, id);
      // the picture itself never goes into the audit trail, only its fingerprint
      log('users', id, 'avatar_set', { contentType: a.contentType, size: bytes.length, sha256: sha, replaced: old.avatar_sha256 ?? null, by: actor() });
      return userDto(id);
    });
  }

  function removeAvatar(id: string) {
    const before = target(id);
    if (before.avatar === null || before.avatar === undefined) return userDto(id);
    return tx(() => {
      db.prepare('UPDATE users SET avatar = NULL, avatar_type = NULL, avatar_sha256 = NULL WHERE id = ?').run(id);
      log('users', id, 'avatar_removed', { sha256: before.avatar_sha256, by: actor() });
      return userDto(id);
    });
  }

  function readAvatar(id: string): { bytes: Buffer; contentType: string; sha256: string } {
    const row = target(id);
    if (row.avatar === null || row.avatar === undefined) throw refuse(404, 'not_found', 'This person has no picture.');
    const bytes = Buffer.from(row.avatar as Buffer);
    if (createHash('sha256').update(bytes).digest('hex') !== row.avatar_sha256) throw refuse(500, 'avatar_damaged', 'The stored picture no longer matches its fingerprint.');
    return { bytes, contentType: row.avatar_type as string, sha256: row.avatar_sha256 as string };
  }

  function addChecks(add: (id: string, name: string, ok: boolean, detail: string) => void) {
    let badName = 0;
    let badPicture = 0;
    let pictures = 0;
    for (const { id } of db.prepare('SELECT id FROM users').all() as Row[]) { // one at a time, so pictures never pile up in memory
      const r = db.prepare('SELECT username, first_name, last_name, name, avatar, avatar_type, avatar_sha256 FROM users WHERE id = ?').get(id) as Row;
      if (r.name !== shownName(r.first_name ?? null, r.last_name ?? null, r.username)) badName++;
      if (r.avatar !== null && r.avatar !== undefined) {
        pictures++;
        const b = Buffer.from(r.avatar as Buffer);
        if (createHash('sha256').update(b).digest('hex') !== r.avatar_sha256 || avatarProblem(String(r.avatar_type), b) !== null) badPicture++;
      }
    }
    const ok = badName === 0 && badPicture === 0;
    add('profiles_valid', 'People\'s names and pictures are consistent', ok,
      ok ? `Every person's shown name follows the rule, and ${pictures} picture(s) match their stored fingerprint.`
        : `${badName} person(s) are shown under the wrong name and ${badPicture} picture(s) are damaged or not acceptable.`);
  }

  return { api: { updateProfile, setAvatar, removeAvatar, readAvatar }, addChecks };
}
