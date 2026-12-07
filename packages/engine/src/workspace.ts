// The folder of company files, and the one that is currently open. One company is one file.
// Everything that touches the file system for company files lives here, and file names are
// validated so a request can never reach outside the company folder.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { extname, isAbsolute, join } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import {
  EncryptedFileError, FileTooNewError, WrongPasswordError, changeKey, copyDatabase, isEncryptedFile, openDb, peekCompanyName, verifyFile, inspectCompanyFile, type Db,
} from './db.ts';
import { createCheckpointStore } from './checkpoints.ts';
import { createSecretStore, type SecretStore } from './secrets.ts';
import { ApiError, createService, type Service } from './service.ts';
import {
  companyFileName, deleteCompanyInput, filePasswordInput, newCompanyInput, openCompanyInput, restoreInput, passwordField,
} from '../../shared/src/index.ts';
import type { ZodType } from 'zod';

type Current = { file: string; path: string; db: Db; service: Service; key?: string };

function validate<T>(schema: ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (r.success) return r.data;
  throw new ApiError(422, 'validation_failed', 'Some fields are not valid', r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
}

const sameSecret = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'company';

const MAX_FILE_PASSWORD_TRIES = 5;
const FILE_LOCK_SECONDS = [60, 300, 900];

export function createWorkspace(opts: { dataDir: string; deviceId?: string; clock?: () => Date; requireApprovedPaths?: boolean; /** where this computer keeps its AI keys; the desktop passes one under the operating system's protection */ secrets?: SecretStore }) {
  const dataDir = opts.dataDir;
  const secrets = opts.secrets ?? createSecretStore(join(dataDir, 'private'));
  const backupDir = join(dataDir, 'backups');
  mkdirSync(backupDir, { recursive: true });
  let cur: Current | null = null;
  const nowMs = () => (opts.clock ? opts.clock() : new Date()).getTime();
  /** Wrong file passwords, per file: after a few the file refuses every try for a while, longer each time. The count lives only as long as the program. */
  const tries = new Map<string, { fails: number; until: number; rounds: number }>();
  /** Paths the person has just chosen in the system's file chooser. Only the desktop shell can add one, and each is good once. */
  const approvedPaths = new Set<string>();

  const filePath = (file: string) => join(dataDir, file);
  const isCompanyFile = (f: string) => companyFileName.safeParse(f).success;
  const stamp = () => (opts.clock ? opts.clock() : new Date()).toISOString().replace(/[:.]/g, '-');

  function uniqueFile(base: string, dir: string): string {
    let name = `${base}.books`;
    for (let i = 2; existsSync(join(dir, name)); i++) name = `${base}-${i}.books`;
    return name;
  }

  function info() {
    if (!cur) return { open: false as const, folder: dataDir };
    const settings = cur.service.getSettings();
    return {
      open: true as const, file: cur.file, name: settings.name, encrypted: !!cur.key || isEncryptedFile(cur.path),
      sizeBytes: statSync(cur.path).size, folder: dataDir,
    };
  }

  function listFiles() {
    return readdirSync(dataDir).filter(isCompanyFile).sort().map((file) => {
      const path = filePath(file);
      const st = statSync(path);
      const encrypted = isEncryptedFile(path);
      const isCurrent = cur?.file === file;
      return {
        file, sizeBytes: st.size, modified: st.mtime.toISOString(), encrypted, current: isCurrent,
        name: isCurrent ? cur!.service.getSettings().name : encrypted ? null : peekCompanyName(path),
      };
    });
  }

  function makeCurrent(file: string, db: Db, key: string | undefined, init?: Parameters<typeof createService>[1] extends infer O ? O : never) {
    const service = createService(db, { deviceId: opts.deviceId, clock: opts.clock, strictActor: true, checkpoints: createCheckpointStore(dataDir, file), secrets, ...(init as object) });
    try { service.anchorAudit(true); } catch { /* checkpoints are an extra safeguard; opening still works without them */ }
    const previous = cur;
    cur = { file, path: filePath(file), db, service, key };
    try { previous?.db.close(); } catch { /* ignore */ }
    return info();
  }

  /** Wrong-password limits, shared by opening a file and restoring a backup: after a few misses that file waits, longer each time. */
  function refuseWhileLocked(key: string, what: string) {
    const t = tries.get(key);
    if (t && t.until > nowMs()) {
      const secs = Math.max(1, Math.ceil((t.until - nowMs()) / 1000));
      throw new ApiError(429, 'locked', `Too many wrong passwords for this ${what}. Try again in ${secs} seconds.`);
    }
  }
  function recordWrongPassword(key: string) {
    const n = tries.get(key) ?? { fails: 0, until: 0, rounds: 0 };
    n.fails += 1;
    if (n.fails >= MAX_FILE_PASSWORD_TRIES) { n.until = nowMs() + FILE_LOCK_SECONDS[Math.min(n.rounds, FILE_LOCK_SECONDS.length - 1)] * 1000; n.fails = 0; n.rounds += 1; }
    tries.set(key, n);
  }

  function open(input: unknown) {
    const { file, password } = validate(openCompanyInput, input);
    if (cur?.file === file) return info();
    const path = filePath(file);
    if (!existsSync(path)) throw new ApiError(404, 'not_found', 'That company file does not exist');
    const encrypted = isEncryptedFile(path);
    if (encrypted && !password) throw new ApiError(401, 'password_required', 'This company file is encrypted. Enter its password.');
    if (encrypted) refuseWhileLocked(file, 'file');
    try {
      const db = openDb(path, encrypted ? { key: password } : {});
      tries.delete(file);
      return makeCurrent(file, db, encrypted ? password : undefined);
    } catch (e) {
      if (e instanceof WrongPasswordError) {
        recordWrongPassword(file);
        throw new ApiError(401, 'wrong_password', 'Wrong password for this company file.');
      }
      if (e instanceof EncryptedFileError) throw new ApiError(401, 'password_required', e.message);
      if (e instanceof FileTooNewError) throw new ApiError(409, 'file_too_new', e.message);
      throw e;
    }
  }

  function create(input: unknown) {
    const c = validate(newCompanyInput, input);
    const file = uniqueFile(slug(c.name), dataDir);
    const path = filePath(file);
    createCheckpointStore(dataDir, file).clear(); // a brand-new file starts with no history
    // With a password the file is encrypted before the first byte is written, never created readable and locked afterwards.
    const db = openDb(path, c.password ? { key: c.password } : {});
    try {
      const out = makeCurrent(file, db, c.password || undefined, { init: { name: c.name, currency: c.currency, fiscalYearStartMonth: c.fiscalYearStartMonth, template: c.template } });
      return { ...out, encrypted: !!c.password };
    } catch (e) {
      try { db.close(); } catch { /* ignore */ }
      try { unlinkSync(path); } catch { /* ignore */ }
      throw e;
    }
  }

  // ---- backups ----
  function listBackups() {
    return readdirSync(backupDir).filter(isCompanyFile).sort().reverse().map((file) => {
      const path = join(backupDir, file);
      const st = statSync(path);
      return { file, sizeBytes: st.size, modified: st.mtime.toISOString(), encrypted: isEncryptedFile(path) };
    });
  }

  function backupNow() {
    if (!cur) throw new ApiError(423, 'no_company', 'Open a company file first.');
    const file = `${cur.file.replace(/\.books$/, '')}-${stamp()}.books`;
    const dest = join(backupDir, file);
    try { cur.service.anchorAudit(true); } catch { /* ignore */ }
    copyDatabase(cur.db, cur.path, dest);
    const problem = verifyFile(dest, cur.key);
    if (problem) {
      try { unlinkSync(dest); } catch { /* ignore */ }
      throw new ApiError(500, 'backup_failed', `The backup did not pass its integrity check, so it was discarded: ${problem}`);
    }
    return { file, sizeBytes: statSync(dest).size, verified: true, encrypted: !!cur.key };
  }

  function readBackup(file: string): { bytes: Buffer; file: string } {
    const f = validate(companyFileName, file);
    const path = join(backupDir, f);
    if (!existsSync(path)) throw new ApiError(404, 'not_found', 'That backup does not exist');
    return { bytes: readFileSync(path), file: f };
  }

  /**
   * Brings a backup file from anywhere on this computer (a USB stick, a download) into the backups list. It is only copied;
   * restoring it is a separate step that makes a new company file, so nothing that is open or already saved is touched.
   */
  function importBackup(input: unknown) {
    const path = (input as { path?: unknown } | null)?.path;
    if (typeof path !== 'string' || path.length === 0 || path.length > 1000 || path.includes('\0') || !isAbsolute(path))
      throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'path', message: 'Choose a file' }]);
    // A network path (\\server\share, //server/share) or a device path would make this computer reach out to another one.
    if (/^[\\/]{2}/.test(path) || /^[A-Za-z]:[^\\/]/.test(path))
      throw new ApiError(422, 'bad_backup', 'Choose a file stored on this computer, not on the network.');
    // In the desktop app only a path the person has just picked in the file chooser is accepted (each once).
    if (opts.requireApprovedPaths && !approvedPaths.delete(path))
      throw new ApiError(403, 'path_not_chosen', 'Choose the file with the Choose file button.');
    if (extname(path).toLowerCase() !== '.books') throw new ApiError(422, 'bad_backup', 'That is not a company file. Company files and backups end in .books.');
    let st;
    try { st = statSync(path); } catch { throw new ApiError(404, 'not_found', 'That file could not be found.'); }
    if (!st.isFile()) throw new ApiError(422, 'bad_backup', 'That is not a file.');
    let name = `imported-${stamp()}.books`;
    for (let i = 2; existsSync(join(backupDir, name)); i++) name = `imported-${stamp()}-${i}.books`;
    const dest = join(backupDir, name);
    copyFileSync(path, dest);
    const encrypted = isEncryptedFile(dest);
    // An encrypted file cannot be checked without its password; that check happens when it is restored.
    // An encrypted file looks like random bytes, but is always whole 4096-byte pages, which random junk or a text file is not.
    const problem = encrypted ? (st.size >= 4096 && st.size % 4096 === 0 ? null : 'the size does not fit an encrypted company file') : (verifyFile(dest) ?? inspectCompanyFile(dest));
    if (problem) {
      try { unlinkSync(dest); } catch { /* ignore */ }
      throw new ApiError(422, 'bad_backup', `That file is not a healthy company file, so it was not added: ${problem}`);
    }
    return { file: name, sizeBytes: st.size, encrypted, verified: !encrypted };
  }

  /** Restores a backup as a NEW company file and opens it. The file that was open is never overwritten. */
  function restore(input: unknown) {
    const r = validate(restoreInput, input);
    const src = join(backupDir, r.backup);
    if (!existsSync(src)) throw new ApiError(404, 'not_found', 'That backup does not exist');
    const encrypted = isEncryptedFile(src);
    if (encrypted && !r.password) throw new ApiError(401, 'password_required', 'This backup is encrypted. Enter its password.');
    const lockKey = `backup:${r.backup}`;
    if (encrypted) refuseWhileLocked(lockKey, 'backup');
    const file = uniqueFile(slug(r.name), dataDir);
    const dest = filePath(file);
    createCheckpointStore(dataDir, file).clear(); // the restored copy is a new file with its own history
    copyFileSync(src, dest);
    // Checked as a copy, before anything is opened: it must be a healthy database, one of ours, with a ledger that balances.
    const problem = verifyFile(dest, encrypted ? r.password : undefined) ?? inspectCompanyFile(dest, encrypted ? r.password : undefined);
    if (problem) {
      try { unlinkSync(dest); } catch { /* ignore */ }
      const wrong = encrypted && /not a database|encrypted/i.test(problem);
      if (wrong) recordWrongPassword(lockKey);
      throw new ApiError(422, 'bad_backup', wrong ? 'Wrong password for this backup.' : `This backup is not a healthy company file: ${problem}`);
    }
    if (encrypted) tries.delete(lockKey);
    const out = open({ file, password: encrypted ? r.password : undefined });
    const health = cur!.service.checkBooks();
    return { ...out, restoredFrom: r.backup, healthy: health.ok, failedChecks: health.checks.filter((c) => !c.ok).map((c) => c.name) };
  }

  /**
   * Deletes a company file that is NOT the open one, after the person types its name. By default a verified-by-size copy is first put in the
   * backups list, so a wrong click is recoverable with Restore; without it the file is gone for good. A backup of the company is never touched.
   */
  function remove(input: unknown) {
    const r = validate(deleteCompanyInput, input);
    if (cur?.file === r.file) throw new ApiError(409, 'company_open', 'This company is open. Open another company first, then delete this one.');
    const path = filePath(r.file);
    if (!existsSync(path)) throw new ApiError(404, 'not_found', 'That company file does not exist');
    const expected = (!isEncryptedFile(path) ? peekCompanyName(path) : null) ?? r.file;
    if (r.confirm !== expected)
      throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'confirm', message: `Type ${expected} exactly to confirm` }]);
    let backup: string | null = null;
    if (r.keepBackup) {
      backup = `${r.file.replace(/\.books$/, '')}-deleted-${stamp()}.books`;
      for (let i = 2; existsSync(join(backupDir, backup)); i++) backup = `${r.file.replace(/\.books$/, '')}-deleted-${stamp()}-${i}.books`;
      const dest = join(backupDir, backup);
      copyFileSync(path, dest);
      if (statSync(dest).size !== statSync(path).size) { try { unlinkSync(dest); } catch { /* ignore */ } throw new ApiError(500, 'backup_failed', 'The safety copy could not be made, so nothing was deleted.'); }
    }
    for (const extra of [path, `${path}-wal`, `${path}-shm`]) { try { unlinkSync(extra); } catch { /* not there */ } }
    createCheckpointStore(dataDir, r.file).clear(); // a new file of the same name must not be judged by the old one's checkpoints
    tries.delete(r.file);
    return { file: r.file, name: expected, backup };
  }

  // ---- encryption ----
  function setPassword(input: unknown) {
    if (!cur) throw new ApiError(423, 'no_company', 'Open a company file first.');
    const p = validate(filePasswordInput, input);
    const pw = validate(passwordField, p.newPassword);
    const encrypted = !!cur.key;
    if (encrypted && (!p.currentPassword || !sameSecret(p.currentPassword, cur.key!)))
      throw new ApiError(401, 'wrong_password', 'The current password is not right.');
    changeKey(cur.db, pw);
    cur.key = pw;
    return { encrypted: true, changed: encrypted };
  }

  function removePassword(input: unknown) {
    if (!cur) throw new ApiError(423, 'no_company', 'Open a company file first.');
    const p = validate(filePasswordInput, input);
    if (!cur.key) throw new ApiError(409, 'not_encrypted', 'This company file is not encrypted.');
    if (!p.currentPassword || !sameSecret(p.currentPassword, cur.key)) throw new ApiError(401, 'wrong_password', 'The current password is not right.');
    changeKey(cur.db, null);
    cur.key = undefined;
    return { encrypted: false };
  }

  function close() {
    try { cur?.db.close(); } catch { /* ignore */ }
    cur = null;
  }

  return {
    get service(): Service | null { return cur?.service ?? null; },
    approveImportPath(path: string) { approvedPaths.add(path); },
    dataDir, secrets, info, listFiles, open, create, listBackups, backupNow, readBackup, importBackup, restore, remove, setPassword, removePassword, close,
  };
}

export type Workspace = ReturnType<typeof createWorkspace>;
