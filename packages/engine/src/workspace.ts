// The folder of company files, and the one that is currently open. One company is one file.
// Everything that touches the file system for company files lives here, and file names are
// validated so a request can never reach outside the company folder.
import { accessSync, constants, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import {
  EncryptedFileError, FileTooNewError, WrongPasswordError, changeKey, copyDatabase, isEncryptedFile, openDb, peekCompanyKind, peekCompanyName, verifyFile, inspectCompanyFile, type Db,
} from './db.ts';
import { createCheckpointStore } from './checkpoints.ts';
import { createAutoBackups } from './auto-backup.ts';
import { acquireLock, lockHolder, type HeldLock, type LockOptions } from './lock.ts';
import { createSecretStore, type SecretStore } from './secrets.ts';
import { ApiError, createService, type Service } from './service.ts';
import {
  companyFileName, companyFolderName, deleteCompanyInput, filePasswordInput, newCompanyInput, openCompanyInput, restoreInput, passwordField,
} from '../../shared/src/index.ts';
import type { ZodType } from 'zod';

type Current = { file: string; path: string; folder: string; db: Db; service: Service; key?: string; lock: HeldLock };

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

export function createWorkspace(opts: { dataDir: string; deviceId?: string; clock?: () => Date; requireApprovedPaths?: boolean; /** how the company-file lock decides who holds a file; tests stand in for a second computer */ lock?: LockOptions; /** where this computer keeps its AI keys; the desktop passes one under the operating system's protection */ secrets?: SecretStore; /** where the list of companies kept outside the main folder is written; the desktop passes one in the program's own data */ registryPath?: string }) {
  const dataDir = opts.dataDir;
  const registryPath = opts.registryPath ?? join(dataDir, 'companies.json');
  const secrets = opts.secrets ?? createSecretStore(join(dataDir, 'private'));
  const backupDir = join(dataDir, 'backups');
  mkdirSync(backupDir, { recursive: true });
  /** Every company that is open (MI-45): the active one and the ones watching in the background. Each holds its file, its lock and, when encrypted, its key. */
  const opened = new Map<string, Current>();
  /** The active company: what the window and the connected computers see. Always one of `opened`, or null. */
  let cur: Current | null = null;
  /** True while this computer serves other computers: every company opened must be fit for it (see service.prepareForHub). */
  let hub = false;
  const nowMs = () => (opts.clock ? opts.clock() : new Date()).getTime();
  /** Wrong file passwords, per file: after a few the file refuses every try for a while, longer each time. The count lives only as long as the program. */
  const tries = new Map<string, { fails: number; until: number; rounds: number }>();
  /** Paths the person has just chosen in the system's file chooser. Only the desktop shell can add one, and each is good once. */
  const approvedPaths = new Set<string>();
  /** Folders the person has just chosen in the system's folder chooser, each good for one new company. */
  const approvedFolders = new Set<string>();
  const approvedBackupFolders = new Set<string>(); // folders chosen in the chooser as a second place for automatic backups

  /**
   * Companies kept outside the main folder: file name -> the folder that holds it. A company in the main folder is not listed here.
   * The list is only a pointer: it never holds company data, and a damaged or edited one can only lose or misplace a pointer (the file is
   * always still where it was saved), never expose or change a company.
   */
  const readRegistry = (): Record<string, string> => {
    try {
      const v = JSON.parse(readFileSync(registryPath, 'utf8')) as { companies?: Record<string, unknown> };
      const out: Record<string, string> = {};
      for (const [file, folder] of Object.entries(v.companies ?? {}))
        if (companyFileName.safeParse(file).success && typeof folder === 'string' && isAbsolute(folder) && !folder.includes('\0')) out[file] = folder;
      return out;
    } catch { return {}; }
  };
  const writeRegistry = (r: Record<string, string>) => {
    mkdirSync(join(registryPath, '..'), { recursive: true });
    writeFileSync(`${registryPath}.tmp`, JSON.stringify({ companies: r }, null, 1));
    renameSync(`${registryPath}.tmp`, registryPath);
  };
  const folderOf = (file: string) => readRegistry()[file] ?? dataDir;

  const filePath = (file: string) => join(folderOf(file), file);
  const isCompanyFile = (f: string) => companyFileName.safeParse(f).success;
  const stamp = () => (opts.clock ? opts.clock() : new Date()).toISOString().replace(/[:.]/g, '-');

  /** A folder name that does not exist yet inside `parent`: the company's name, or with -2, -3 ... when that is taken. */
  function uniqueFolder(parent: string, base: string): string {
    let name = base;
    for (let i = 2; existsSync(join(parent, name)); i++) name = `${base.slice(0, 76)}-${i}`;
    return name;
  }

  /** A file name that is free in the main folder, in the chosen folder and among the companies kept elsewhere (a name identifies one company everywhere). */
  function uniqueFile(base: string, dir: string, also: string = dataDir): string {
    const placed = readRegistry();
    const taken = (n: string) => existsSync(join(dir, n)) || existsSync(join(also, n)) || n in placed;
    let name = `${base}.books`;
    for (let i = 2; taken(name); i++) name = `${base}-${i}.books`;
    return name;
  }

  /**
   * Checks a folder chosen for a new company. It must be a real folder on this computer that already exists and can be written to, not a
   * network or device path, and not one of the program's own folders (backups, checkpoints, keys), where a company file would be mistaken for
   * something else. In the desktop app only a folder just picked in the system chooser is accepted.
   */
  function chosenFolder(input: string | undefined): { folder: string; approved: boolean } {
    if (input === undefined || input === '') return { folder: dataDir, approved: false };
    // The program's own main folder is always a fine place and needs no pick.
    if (typeof input === 'string' && isAbsolute(input) && resolve(input) === resolve(dataDir)) return { folder: dataDir, approved: false };
    const bad = (message: string, code = 'bad_folder') => new ApiError(422, code, message);
    if (typeof input !== 'string' || input.length > 1000 || input.includes('\0') || !isAbsolute(input)) throw bad('Choose a folder.', 'validation_failed');
    if (/^[\\/]{2}/.test(input) || /^[A-Za-z]:[^\\/]/.test(input)) throw bad('Choose a folder stored on this computer, not on the network.');
    const approved = approvedFolders.has(input);
    if (opts.requireApprovedPaths && !approved) throw new ApiError(403, 'path_not_chosen', 'Choose the folder with the Choose folder button.');
    let real: string;
    try {
      if (!statSync(input).isDirectory()) throw bad('That is not a folder.');
      real = realpathSync(input);
      accessSync(real, constants.W_OK);
    } catch (e) {
      if (e instanceof ApiError) throw e;
      throw bad('That folder does not exist or cannot be written to. Choose another one.');
    }
    const home = (() => { try { return realpathSync(dataDir); } catch { return resolve(dataDir); } })();
    if (real === home) return { folder: dataDir, approved };
    for (const own of ['backups', 'checkpoints', 'private']) {
      const rel = relative(join(home, own), real);
      if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) throw bad(`Choose another folder: ${own} is used by the program itself.`);
    }
    return { folder: real, approved };
  }

  function info() {
    if (!cur) return { open: false as const, folder: dataDir };
    const settings = cur.service.getSettings();
    return {
      open: true as const, file: cur.file, name: settings.name, kind: settings.kind, encrypted: !!cur.key || isEncryptedFile(cur.path),
      sizeBytes: statSync(cur.path).size, folder: cur.folder,
    };
  }

  function listFiles() {
    const placed = readRegistry();
    const home = readdirSync(dataDir).filter(isCompanyFile);
    const names = [...new Set([...home, ...Object.keys(placed)])].sort();
    return names.map((file) => {
      const folder = home.includes(file) ? dataDir : placed[file];
      const path = join(folder, file);
      // A company kept on a drive that is not connected right now is still listed, so it is not mistaken for lost.
      if (!existsSync(path)) return { file, folder, missing: true, sizeBytes: 0, modified: '', encrypted: false, current: false, open: false, name: null as string | null, kind: null as 'books' | 'return' | null };
      const st = statSync(path);
      const encrypted = isEncryptedFile(path);
      const isCurrent = cur?.file === file;
      const isOpen = opened.has(file);
      return {
        file, folder, missing: false, sizeBytes: st.size, modified: st.mtime.toISOString(), encrypted, current: isCurrent, open: isOpen,
        name: isOpen ? opened.get(file)!.service.getSettings().name : encrypted ? null : peekCompanyName(path),
        kind: isOpen ? opened.get(file)!.service.getSettings().kind : encrypted ? null : peekCompanyKind(path),
      };
    });
  }

  function makeCurrent(file: string, db: Db, key: string | undefined, lock: HeldLock, init?: Parameters<typeof createService>[1] extends infer O ? O : never) {
    const service = createService(db, { hubMode: () => hub, deviceId: opts.deviceId, clock: opts.clock, strictActor: true, checkpoints: createCheckpointStore(dataDir, file), secrets, isEncrypted: () => !!opened.get(file) && opened.get(file)!.service === service && !!opened.get(file)!.key, ...(init as object) });
    if (hub) service.prepareForHub();
    try { service.anchorAudit(true); } catch { /* checkpoints are an extra safeguard; opening still works without them */ }
    // The company that was active stays open and keeps watching (MI-45); it is only closed by the person, or if its lock is lost.
    cur = { file, path: filePath(file), folder: folderOf(file), db, service, key, lock };
    opened.set(file, cur);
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
    const already = opened.get(file);
    if (already) {
      // A company that is already open becomes the active one. An encrypted file asks for its password again, so a company left open in the
      // background is not a way round the file password for whoever sits down at the screen.
      if (already.key) {
        if (!password) throw new ApiError(401, 'password_required', 'This company file is encrypted. Enter its password.');
        refuseWhileLocked(file, 'file');
        if (!sameSecret(password, already.key)) { recordWrongPassword(file); throw new ApiError(401, 'wrong_password', 'Wrong password for this company file.'); }
        tries.delete(file);
      }
      cur = already;
      return info();
    }
    const path = filePath(file);
    if (!existsSync(path)) throw new ApiError(404, 'not_found', folderOf(file) === dataDir ? 'That company file does not exist' : `That company file is not at ${folderOf(file)} right now. If it is on a drive, connect the drive and try again.`);
    const encrypted = isEncryptedFile(path);
    if (encrypted && !password) throw new ApiError(401, 'password_required', 'This company file is encrypted. Enter its password.');
    if (encrypted) refuseWhileLocked(file, 'file');
    // One engine per company file: the lock is taken before the file is opened, and given back if opening fails.
    const lock = takeLock(path);
    try {
      const db = openDb(path, encrypted ? { key: password } : {});
      tries.delete(file);
      try { return makeCurrent(file, db, encrypted ? password : undefined, lock); } catch (e) { try { db.close(); } catch { /* ignore */ } throw e; }
    } catch (e) {
      lock.release();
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
    const { folder: parent, approved } = chosenFolder(c.folder);
    // With a folder given, the company gets a folder of its own inside it, named after the company (<folder>/<Company name>/<file>.books).
    // Without one (the older, flat way) the file goes straight in the main folder.
    const ownFolder = c.folder !== undefined && c.folder !== '';
    const folder = ownFolder ? join(parent, uniqueFolder(parent, companyFolderName(c.name, parent === dataDir))) : parent;
    if (ownFolder) mkdirSync(folder);
    const dropFolder = () => { if (ownFolder) { try { rmdirSync(folder); } catch { /* not empty or already gone */ } } };
    const file = uniqueFile(slug(c.name), folder);
    const path = join(folder, file);
    createCheckpointStore(dataDir, file).clear(); // a brand-new file starts with no history
    // The pointer to a company kept outside the main folder is written first, so the file is never made where nothing knows about it.
    if (folder !== dataDir) writeRegistry({ ...readRegistry(), [file]: folder });
    const unregister = () => { if (folder === dataDir) return; const r = readRegistry(); delete r[file]; writeRegistry(r); };
    // With a password the file is encrypted before the first byte is written, never created readable and locked afterwards.
    let db: Db;
    let lock: HeldLock;
    try { lock = takeLock(path); } catch (e) { unregister(); dropFolder(); throw e; }
    try { db = openDb(path, c.password ? { key: c.password } : {}); } catch (e) { lock.release(); unregister(); dropFolder(); throw e; }
    try {
      const out = makeCurrent(file, db, c.password || undefined, lock, { init: { name: c.name, currency: c.currency, fiscalYearStartMonth: c.fiscalYearStartMonth, template: c.kind === 'return' ? 'empty' : c.template, kind: c.kind, taxYear: c.taxYear, filerName: c.filerName } });
      if (approved) approvedFolders.delete(c.folder as string);
      return { ...out, encrypted: !!c.password };
    } catch (e) {
      try { db.close(); } catch { /* ignore */ }
      lock.release();
      for (const extra of [path, `${path}-wal`, `${path}-shm`]) { try { unlinkSync(extra); } catch { /* ignore */ } }
      unregister();
      dropFolder();
      throw e;
    }
  }

  // ---- backups ----
  /** Automatic backups and safety copies of the open company (see auto-backup.ts). */
  const auto = createAutoBackups({
    backupDir, now: nowMs, stamp,
    current: () => (cur ? { file: cur.file, path: cur.path, db: cur.db, key: cur.key, service: cur.service } : null),
    copy: copyDatabase, verify: verifyFile,
    takeApproved: opts.requireApprovedPaths ? (p) => approvedBackupFolders.delete(p) : undefined,
  });

  function listBackups() {
    const kinds = auto.kinds();
    return readdirSync(backupDir).filter(isCompanyFile).sort().reverse().map((file) => {
      const path = join(backupDir, file);
      const st = statSync(path);
      const k = auto.kindOfName(file, kinds);
      return { file, sizeBytes: st.size, modified: st.mtime.toISOString(), encrypted: isEncryptedFile(path), kind: k.kind, ...(k.reason ? { reason: k.reason } : {}), ...(k.healthOk !== undefined ? { healthOk: k.healthOk } : {}) };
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
    const safety = cur ? auto.safetyCopy('restore') : null; // the company that is open now is kept as it is, in case the restore was a mistake
    let out: ReturnType<typeof open>;
    try { out = open({ file, password: encrypted ? r.password : undefined }); } catch (e) { safety?.discard(); throw e; }
    const health = cur!.service.checkBooks();
    safety?.settle(cur!.service);
    return { ...out, restoredFrom: r.backup, healthy: health.ok, failedChecks: health.checks.filter((c) => !c.ok).map((c) => c.name) };
  }

  /**
   * Deletes a company file that is NOT the open one, after the person types its name. By default a verified-by-size copy is first put in the
   * backups list, so a wrong click is recoverable with Restore; without it the file is gone for good. A backup of the company is never touched.
   */
  function remove(input: unknown) {
    const r = validate(deleteCompanyInput, input);
    if (opened.has(r.file)) throw new ApiError(409, 'company_open', cur?.file === r.file ? 'This company is open. Open another company first, then close this one and delete it.' : 'This company is open in the background. Close it first, then delete it.');
    const path = filePath(r.file);
    if (!existsSync(path)) {
      // A company on a drive that is gone can be taken off the list (typing its file name); there is no file to delete.
      const placed = readRegistry();
      if (!(r.file in placed)) throw new ApiError(404, 'not_found', 'That company file does not exist');
      if (r.confirm !== r.file) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'confirm', message: `Type ${r.file} exactly to confirm` }]);
      delete placed[r.file]; writeRegistry(placed);
      createCheckpointStore(dataDir, r.file).clear();
      return { file: r.file, name: r.file, backup: null };
    }
    // Never delete a file another engine has open (here or on another computer).
    const holder = lockHolder(path, opts.lock);
    if (holder) throw new ApiError(409, 'file_in_use', `This company file is open ${holder.machine ? `on ${holder.machine}` : 'elsewhere'} right now, so it cannot be deleted. Close it there first.`);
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
    { const placed = readRegistry(); if (r.file in placed) { const folder = placed[r.file]; delete placed[r.file]; writeRegistry(placed); try { if (readdirSync(folder).length === 0) rmdirSync(folder); } catch { /* it holds something else, or is already gone */ } } }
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

  /** Takes the lock on a company file. If it is later found taken over (see lock.ts), this company is closed at once rather than written to. */
  function takeLock(path: string): HeldLock {
    const mine: { lock?: HeldLock } = {};
    mine.lock = acquireLock(path, { ...opts.lock, onLost: () => { opts.lock?.onLost?.(); for (const c of opened.values()) if (c.lock === mine.lock) closeFile(c.file); } });
    return mine.lock;
  }

  /** Closes one open company: its database, its lock and its key. If it was the active one, no company is active until one is chosen. */
  function closeFile(file: string) {
    const c = opened.get(file); if (!c) return;
    try { c.db.close(); } catch { /* ignore */ }
    c.lock.release();
    opened.delete(file);
    if (cur === c) cur = null;
  }

  /** Closes the active company (kept for callers that mean "the one that is open"). */
  function close() { if (cur) closeFile(cur.file); }

  /** Closes a company that is only watching. The active company is never closed this way: switch to another first. */
  function closeBackground(input: unknown) {
    const file = validate(companyFileName, (input as { file?: unknown } | null)?.file);
    if (!opened.has(file)) throw new ApiError(404, 'not_open', 'That company is not open.');
    if (cur?.file === file) throw new ApiError(409, 'company_active', 'This is the company you are working in. Open another company first, then close this one.');
    closeFile(file);
    return { file };
  }

  return {
    get service(): Service | null { return cur?.service ?? null; },
    approveImportPath(path: string) { approvedPaths.add(path); },
    approveFolder(path: string) { approvedFolders.add(path); },
    approveBackupFolder(path: string) { approvedBackupFolders.add(path); },
    /** Turns hub mode on or off. Turning it on refuses (and changes nothing) when the open company is not fit for it. */
    setHubMode(on: boolean) { if (on) for (const c of opened.values()) c.service.prepareForHub(); hub = on; },
    /** Every open company's engine, the active one first: the mail monitor looks after all of them (MI-45). */
    openServices(): { file: string; service: Service }[] { return [...opened.values()].sort((a, b) => Number(b === cur) - Number(a === cur)).map((c) => ({ file: c.file, service: c.service })); },
    get hubMode() { return hub; },
    dataDir, secrets, info, listFiles, open, create, listBackups, auto, backupNow, readBackup, importBackup, restore, remove, setPassword, removePassword, close, closeBackground,
  };
}

export type Workspace = ReturnType<typeof createWorkspace>;
