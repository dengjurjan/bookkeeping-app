// The company logo (PLAN.md decision 38): a setting. Same principles as a person's picture (profile.ts): the engine checks the bytes by
// content and size, the database refuses anything else, the fingerprint is re-read by Check my books, and the audit trail holds the
// fingerprint, never the picture. Changing it needs the settings right; seeing it needs only a sign-in.
import { createHash } from 'node:crypto';
import type { ZodType } from 'zod';
import type { Db } from './db.ts';
import { ApiError } from './errors.ts';
import { logoInput } from '../../shared/src/index.ts';
import { jpegSize, pngSize, type Size } from './profile.ts';
import { MAX_LOGO_BYTES, MAX_LOGO_PIXELS } from './logo-schema.ts';

type Row = Record<string, unknown>;
type Issue = { path: string; message: string };
const refuse = (status: number, code: string, message: string, issues: Issue[] = []) => new ApiError(status, code, message, issues);

export type LogoCtx = {
  db: Db;
  tx: <T>(fn: () => T) => T;
  validate: <T>(schema: ZodType<T>, input: unknown) => T;
  log: (table: string, recordId: string, action: string, detail: unknown) => void;
  actor: () => string;
  now: () => string;
  requirePerm: (p: 'read' | 'settings.manage') => void;
};

const SIGNATURE: Record<string, (b: Buffer) => boolean> = {
  'image/png': (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/jpeg': (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
};
const SIZE: Record<string, (b: Buffer) => Size | null> = { 'image/png': pngSize, 'image/jpeg': jpegSize };

/** Why these bytes are not an acceptable logo of the stated type, or null when they are. */
export function logoProblem(contentType: string, bytes: Buffer): string | null {
  if (bytes.length === 0) return 'The picture is empty.';
  if (bytes.length > MAX_LOGO_BYTES) return `The picture is larger than ${MAX_LOGO_BYTES / 1024 / 1024} MB. Choose a smaller one.`;
  const sig = SIGNATURE[contentType];
  if (!sig) return 'Use a PNG or JPEG picture.';
  if (!sig(bytes)) return 'The file is not really that kind of picture.';
  const size = SIZE[contentType]!(bytes);
  if (!size || size.width < 1 || size.height < 1) return 'The size of the picture could not be read.';
  if (size.width > MAX_LOGO_PIXELS || size.height > MAX_LOGO_PIXELS) return `The picture is ${size.width} by ${size.height} pixels. At most ${MAX_LOGO_PIXELS} by ${MAX_LOGO_PIXELS}.`;
  return null;
}

export function createLogo(ctx: LogoCtx) {
  const { db, tx, validate, log, actor, now, requirePerm } = ctx;
  const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

  function setLogo(input: unknown) {
    requirePerm('settings.manage');
    const a = validate(logoInput, input);
    const encoded = a.contentBase64.replace(/^data:[^;]+;base64,/, '');
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 === 1) throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'contentBase64', message: 'The picture could not be read.' }]);
    const bytes = Buffer.from(encoded, 'base64');
    const problem = logoProblem(a.contentType, bytes);
    if (problem) throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'contentBase64', message: problem }]);
    const print = sha(bytes);
    return tx(() => {
      const old = db.prepare('SELECT sha256 FROM company_logo WHERE id = 1').get() as Row | undefined;
      db.prepare(`INSERT INTO company_logo (id, image, content_type, sha256, updated_at) VALUES (1, ?, ?, ?, ?)
                  ON CONFLICT(id) DO UPDATE SET image = excluded.image, content_type = excluded.content_type, sha256 = excluded.sha256, updated_at = excluded.updated_at`)
        .run(bytes, a.contentType, print, now());
      log('company_logo', '1', 'logo_set', { contentType: a.contentType, size: bytes.length, sha256: print, replaced: old?.sha256 ?? null, by: actor() });
      return { logoVersion: print };
    });
  }

  function removeLogo() {
    requirePerm('settings.manage');
    const old = db.prepare('SELECT sha256 FROM company_logo WHERE id = 1').get() as Row | undefined;
    if (!old) return { logoVersion: null };
    return tx(() => {
      db.prepare('DELETE FROM company_logo WHERE id = 1').run();
      log('company_logo', '1', 'logo_removed', { sha256: old.sha256, by: actor() });
      return { logoVersion: null };
    });
  }

  /** The stored picture, checked against its fingerprint. Null when there is none. */
  function bytes(): { bytes: Buffer; contentType: string; sha256: string } | null {
    const r = db.prepare('SELECT image, content_type, sha256 FROM company_logo WHERE id = 1').get() as Row | undefined;
    if (!r) return null;
    const b = Buffer.from(r.image as Buffer);
    if (sha(b) !== r.sha256) throw refuse(500, 'logo_damaged', 'The stored logo no longer matches its fingerprint.');
    return { bytes: b, contentType: r.content_type as string, sha256: r.sha256 as string };
  }

  function readLogo() {
    requirePerm('read');
    const l = bytes();
    if (!l) throw refuse(404, 'not_found', 'This company has no logo.');
    return l;
  }

  /** What a PDF may draw: the picture, or nothing. A damaged logo never stops a document from being made. */
  function forPdf(): Buffer | null {
    try { return bytes()?.bytes ?? null; } catch { return null; }
  }

  function version(): string | null {
    return ((db.prepare('SELECT sha256 FROM company_logo WHERE id = 1').get() as Row | undefined)?.sha256 as string | undefined) ?? null;
  }

  function addChecks(add: (id: string, name: string, ok: boolean, detail: string) => void) {
    const r = db.prepare('SELECT image, content_type, sha256 FROM company_logo WHERE id = 1').get() as Row | undefined;
    if (!r) { add('logo_valid', 'The company logo is consistent', true, 'There is no logo.'); return; }
    const b = Buffer.from(r.image as Buffer);
    const ok = sha(b) === r.sha256 && logoProblem(String(r.content_type), b) === null;
    add('logo_valid', 'The company logo is consistent', ok, ok ? 'The logo matches its stored fingerprint.' : 'The logo is damaged or is not an acceptable picture.');
  }

  return { api: { setLogo, removeLogo, readLogo }, forPdf, version, addChecks };
}
