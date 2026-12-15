// The folder of company files, and the one that is currently open. One company is one file.
// Everything that touches the file system for company files lives here, and file names are
// validated so a request can never reach outside the company folder.
import { ownerOnlyDatabase, ownerOnlyDir, syncedFolderName, tightenFolder } from './private-files.ts';
import { accessSync, constants, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  EncryptedFileError, FileTooNewError, WrongPasswordError, changeKey, copyDatabase, isEncryptedFile, openDb, peekCompanyKind, peekCompanyName, verifyFile, inspectCompanyFile, type Db,
} from './db.ts';
import { createCheckpointStore } from './checkpoints.ts';
import { createAutoBackups } from './auto-backup.ts';
import { acquireLock, lockHolder, type HeldLock, type LockOptions } from './lock.ts';
import { createSecretStore, type SecretStore } from './secrets.ts';
import { createRecovery, newSeed, normalizeSeed, openWith, seal, unseal, type Recovery } from './recovery.ts';
import { ApiError, createService, hashPassword, verifyPassword, type Service } from './service.ts';
import {
  companyFileName, companyFolderName, confirmSeedInput, newSeedInput, deleteCompanyInput, filePasswordInput, newCompanyInput, openCompanyInput, restoreInput, passwordField, recoverInput, appLoginInput, autoUnlockInput,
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
  // D2: what the program keeps for itself is for its owner only. The program's own folders are closed at once (a folder the person chose is only closed if the
  // program makes it), and company files and backups already lying there are tightened once, so files made by older versions are covered too.
  if (!existsSync(dataDir)) { mkdirSync(dataDir, { recursive: true, mode: 0o700 }); ownerOnlyDir(dataDir); }
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  tightenFolder(backupDir);
  try { for (const n of readdirSync(dataDir)) if (n.endsWith('.books')) ownerOnlyDatabase(join(dataDir, n)); } catch { /* unreadable folder: nothing to tighten */ }
  /** Every company that is open (MI-45): the active one and the ones watching in the background. Each holds its file, its lock and, when encrypted, its key. */
  const opened = new Map<string, Current>();
  /** The active company: what the window and the connected computers see. Always one of `opened`, or null. */
  let cur: Current | null = null;
  /** True while this computer serves other computers: every company opened must be fit for it (see service.prepareForHub). */
  let hub = false;
  const nowMs = () => (opts.clock ? opts.clock() : new Date()).getTime();
  /** Wrong file passwords, per file: after a few the file refuses every try for a while, longer each time. The count lives only as long as the program. */
  type Lock = { fails: number; until: number; rounds: number };
  // The counts and waits are kept in a small private file, so quitting and starting the program does not give a guesser a clean slate.
  const locksPath = join(dataDir, 'private', 'locks.json');
  const lockMap = new Map<string, Lock>();
  try {
    const raw = JSON.parse(readFileSync(locksPath, 'utf8')) as Record<string, Lock>;
    for (const [k, v] of Object.entries(raw)) if (v && Number.isFinite(v.fails) && Number.isFinite(v.until) && Number.isFinite(v.rounds)) lockMap.set(k, { fails: v.fails, until: v.until, rounds: v.rounds });
  } catch { /* none yet, or damaged: start clean */ }
  const saveLocks = () => {
    try {
      mkdirSync(join(dataDir, 'private'), { recursive: true, mode: 0o700 });
      const tmp = `${locksPath}.tmp`;
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(lockMap)), { mode: 0o600 });
      renameSync(tmp, locksPath);
    } catch { /* the wait still holds in memory */ }
  };
  const tries = {
    get: (k: string) => lockMap.get(k),
    set: (k: string, v: Lock) => { lockMap.set(k, v); saveLocks(); },
    delete: (k: string) => { if (lockMap.delete(k)) saveLocks(); },
  };
  /** Paths the person has just chosen in the system's file chooser. Only the desktop shell can add one, and each is good once. */
  /** A choice made in the file chooser counts for a minute, then lapses: a path approved and left alone cannot be used later by something else. */
  const APPROVAL_MS = 60_000;
  const timed = () => {
    const m = new Map<string, number>();
    return {
      add: (p: string) => { m.set(p, nowMs() + APPROVAL_MS); },
      has: (p: string) => { const t = m.get(p); if (t !== undefined && t < nowMs()) { m.delete(p); return false; } return t !== undefined; },
      delete: (p: string) => { const t = m.get(p); m.delete(p); return t !== undefined && t >= nowMs(); },
    };
  };
  const approvedPaths = timed();
  /** Folders the person has just chosen in the system's folder chooser, each good for one new company. */
  const approvedFolders = timed();
  const approvedBackupFolders = timed(); // folders chosen in the chooser as a second place for automatic backups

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
    writeFileSync(`${registryPath}.tmp`, JSON.stringify({ companies: r }, null, 1), { mode: 0o600 });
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
      sizeBytes: statSync(cur.path).size, folder: cur.folder, syncedFolder: syncedFolderName(cur.folder),
      autoUnlock: hasStoredKey(cur.file), keychain: secrets.protection() === 'keychain',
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
      if (!existsSync(path)) return { file, folder, syncedFolder: syncedFolderName(folder), missing: true, sizeBytes: 0, modified: '', encrypted: false, current: false, open: false, name: null as string | null, kind: null as 'books' | 'return' | null };
      const st = statSync(path);
      const encrypted = isEncryptedFile(path);
      const isCurrent = cur?.file === file;
      const isOpen = opened.has(file);
      return {
        file, folder, syncedFolder: syncedFolderName(folder), missing: false, sizeBytes: st.size, modified: st.mtime.toISOString(), encrypted, current: isCurrent, open: isOpen,
        name: isOpen ? opened.get(file)!.service.getSettings().name : encrypted ? null : peekCompanyName(path),
        kind: isOpen ? opened.get(file)!.service.getSettings().kind : encrypted ? null : peekCompanyKind(path),
      };
    });
  }

  function makeCurrent(file: string, db: Db, key: string | undefined, lock: HeldLock, init?: Parameters<typeof createService>[1] extends infer O ? O : never) {
    const service = createService(db, { hubMode: () => hub, deviceId: opts.deviceId, clock: opts.clock, strictActor: true, checkpoints: createCheckpointStore(dataDir, file, secrets), secrets, isEncrypted: () => !!opened.get(file) && opened.get(file)!.service === service && !!opened.get(file)!.key, ...(init as object) });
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
  function recordWrongPassword(key: string, table: number[] = FILE_LOCK_SECONDS) {
    const n = tries.get(key) ?? { fails: 0, until: 0, rounds: 0 };
    n.fails += 1;
    if (n.fails >= MAX_FILE_PASSWORD_TRIES) { n.until = nowMs() + table[Math.min(n.rounds, table.length - 1)] * 1000; n.fails = 0; n.rounds += 1; }
    tries.set(key, n);
  }

  function open(input: unknown) {
    const parsed = validate(openCompanyInput, input);
    const { file } = parsed;
    let password = parsed.password;
    // The start-up login's password is tried quietly: it is checked as the Administrator's first, and if the file has another password the
    // answer is simply "ask for it", never a wrong guess counted against the file.
    const quiet = !password && parsed.adminPassword !== undefined;
    if (quiet) { checkAdmin(null, parsed.adminPassword!); password = parsed.adminPassword; }
    const already = opened.get(file);
    if (already) {
      // A company that is already open becomes the active one. An encrypted file asks for its password again, so a company left open in the
      // background is not a way round the file password for whoever sits down at the screen.
      if (already.key) {
        if (!password) throw new ApiError(401, 'password_required', 'This company file is encrypted. Enter its password.');
        refuseWhileLocked(file, 'file');
        if (!sameSecret(password, already.key)) { if (quiet) throw new ApiError(401, 'password_required', 'This company file is encrypted. Enter its password.'); recordWrongPassword(file); throw new ApiError(401, 'wrong_password', 'Wrong password for this company file.'); }
        tries.delete(file);
      }
      cur = already;
      return info();
    }
    const path = filePath(file);
    if (!existsSync(path)) throw new ApiError(404, 'not_found', folderOf(file) === dataDir ? 'That company file does not exist' : `That company file is not at ${folderOf(file)} right now. If it is on a drive, connect the drive and try again.`);
    const encrypted = isEncryptedFile(path);
    if (encrypted && !password) throw new ApiError(401, 'password_required', 'This company file is encrypted. Enter its password.');
    if (encrypted && !quiet) refuseWhileLocked(file, 'file');
    // One engine per company file: the lock is taken before the file is opened, and given back if opening fails.
    const lock = takeLock(path);
    try {
      const db = openDb(path, encrypted ? { key: password } : {});
      tries.delete(file);
      try { const out = makeCurrent(file, db, encrypted ? password : undefined, lock); if (encrypted) rememberKey(file, password); return out; } catch (e) { try { db.close(); } catch { /* ignore */ } throw e; }
    } catch (e) {
      lock.release();
      if (e instanceof WrongPasswordError) {
        if (quiet) throw new ApiError(401, 'password_required', 'This company file is encrypted. Enter its password.');
        recordWrongPassword(file);
        throw new ApiError(401, 'wrong_password', 'Wrong password for this company file.');
      }
      if (e instanceof EncryptedFileError) throw new ApiError(401, 'password_required', e.message);
      if (e instanceof FileTooNewError) throw new ApiError(409, 'file_too_new', e.message);
      throw e;
    }
  }

  // The Administrator belongs to the application, not to a file: chosen once (first launch), and every company made afterwards starts with that same account.
  // Only the password's hash is kept, in the program's private folder next to the other secrets.
  const adminPath = join(dataDir, 'private', 'administrator.json');
  type Admin = { username: string; firstName: string | null; lastName: string | null; passwordHash: string };
  const readAdmin = (): Admin | null => {
    try { const a = JSON.parse(readFileSync(adminPath, 'utf8')); return a && typeof a.username === 'string' && typeof a.passwordHash === 'string' ? a : null; } catch { return null; }
  };
  const hasAdministrator = () => readAdmin() !== null;
  function writeAdmin(a: Admin) {
    proofs.clear(); // a changed Administrator ends every proof given for the old one
    mkdirSync(join(dataDir, 'private'), { recursive: true, mode: 0o700 });
    const tmp = `${adminPath}.tmp`;
    writeFileSync(tmp, JSON.stringify(a), { mode: 0o600 });
    renameSync(tmp, adminPath);
  }

  // ---- the Administrator's proof ----
  // The start-up login is not only a screen: it hands out a proof (random, kept here as a hash, in memory only) that the file routes demand
  // from the window (header x-books-admin) as long as an Administrator exists. Idle 2 hours, 12 hours in all, like a sign-in. Without an
  // Administrator (first start) nothing is demanded, because there is nobody to prove.
  const proofs = new Map<string, { born: number; last: number }>();
  const PROOF_IDLE_MS = 2 * 3600_000, PROOF_MAX_MS = 12 * 3600_000;
  const proofHash = (t: string) => createHash('sha256').update(t).digest('hex');
  function issueProof(): string {
    const now = nowMs();
    for (const [h, v] of proofs) if (now - v.last > PROOF_IDLE_MS || now - v.born > PROOF_MAX_MS) proofs.delete(h);
    const t = randomBytes(32).toString('base64url');
    proofs.set(proofHash(t), { born: now, last: now });
    return t;
  }
  /** Throws unless this is a live proof (or there is no Administrator yet). Every file action calls it first. */
  function requireAdminProof(proof: string | null | undefined): void {
    if (!hasAdministrator()) return;
    const h = proof ? proofHash(proof) : null;
    const v = h ? proofs.get(h) : undefined;
    const now = nowMs();
    if (!h || !v || now - v.last > PROOF_IDLE_MS || now - v.born > PROOF_MAX_MS) {
      if (h) proofs.delete(h);
      throw new ApiError(403, 'admin_required', 'Sign in as the Administrator to work with company files.');
    }
    v.last = now;
  }

  // ---- the start-up login ----
  const ADMIN_LOCK_SECONDS = [30, 300, 900];
  /** Is this the Administrator's own password? Throttled, because it is open before anyone has signed in. */
  function checkAdmin(username: string | null, password: string): Admin {
    const a = readAdmin();
    if (!a) throw new ApiError(404, 'no_administrator', 'No Administrator is set up yet.');
    const wait = tries.get('#administrator');
    if (wait && wait.until > nowMs()) throw new ApiError(429, 'locked', `Too many wrong passwords. Try again in ${Math.max(1, Math.ceil((wait.until - nowMs()) / 1000))} seconds.`);
    const ok = (username === null || username.trim().toLowerCase() === a.username.toLowerCase()) && verifyPassword(password, a.passwordHash);
    if (!ok) {
      recordWrongPassword('#administrator', ADMIN_LOCK_SECONDS);
      throw new ApiError(401, 'bad_credentials', 'Wrong username or password');
    }
    tries.delete('#administrator');
    return a;
  }
  function appLogin(input: unknown) {
    const c = validate(appLoginInput, input);
    const a = checkAdmin(c.username, c.password);
    return { username: a.username, name: [a.firstName, a.lastName].filter(Boolean).join(' ') || a.username, proof: issueProof() };
  }

  // ---- recovery seed ----
  const recPath = join(dataDir, 'private', 'recovery.json');
  const readRec = (): Recovery | null => { try { const r = JSON.parse(readFileSync(recPath, 'utf8')); return r && typeof r.publicKey === 'string' && typeof r.privateKey === 'string' ? { wraps: {}, ...r } : null; } catch { return null; } };
  const writeRec = (r: Recovery) => {
    mkdirSync(join(dataDir, 'private'), { recursive: true, mode: 0o700 });
    const tmp = `${recPath}.tmp`;
    writeFileSync(tmp, JSON.stringify(r), { mode: 0o600 });
    renameSync(tmp, recPath);
  };
  /** Makes the seed and returns it, this once. Only before the Administrator exists: after that a seed is never replaced from outside. */
  function startRecovery() {
    if (readAdmin()) throw new ApiError(409, 'administrator_exists', 'The Administrator is already set up.');
    const seed = newSeed();
    writeRec(createRecovery(seed));
    return { seed };
  }
  /** Keeps (or drops) the sealed copy of a file's password, so the seed can open it. Without a seed made yet there is nothing to do. */
  function rememberKey(file: string, key: string | undefined) {
    const r = readRec();
    if (!r) return;
    if (key) r.wraps[file] = seal(r, key); else delete r.wraps[file];
    writeRec(r);
  }
  const SEED_LOCK_SECONDS = [60, 600, 3600];
  /**
   * A new seed for an Administrator who already exists (LP-3, plan addendum E3). Nothing is replaced until the person has typed two groups back from the copy
   * they kept: the new seed waits here, in memory, for ten minutes, and abandoning the screen changes nothing. The file passwords are sealed under the seed's
   * public half, so they are carried over in one of two ways: with the OLD seed (typed now) every sealed password is unsealed and sealed again, so nothing is
   * lost; without it, only files open right now can be sealed again, and the others are named so the person knows they are covered again the next time each is opened.
   */
  let pendingSeed: { seed: string; rec: Recovery; oldPriv: ReturnType<typeof openWith> | null; expires: number } | null = null;
  function encryptedFilesWithoutSeed(wraps: Record<string, string>) {
    return (listFiles() as { file: string; missing: boolean }[]).filter((f) => !f.missing && isEncryptedFile(filePath(f.file)) && !wraps[f.file]).map((f) => f.file);
  }
  function newRecoverySeed(input: unknown) {
    const p = validate(newSeedInput, input);
    if (!readAdmin()) throw new ApiError(409, 'no_administrator', 'There is no Administrator yet. The seed is made during first set-up.');
    const old = readRec();
    let oldPriv: ReturnType<typeof openWith> | null = null;
    if (old && p.oldSeed?.trim()) {
      const seedWait = tries.get('#seed');
      if (seedWait && seedWait.until > nowMs()) throw new ApiError(429, 'locked', `Too many wrong seeds. Try again in ${Math.max(1, Math.ceil((seedWait.until - nowMs()) / 1000))} seconds.`);
      const typed = normalizeSeed(p.oldSeed);
      try { if (!typed) throw new Error('shape'); oldPriv = openWith(old, typed); } catch {
        recordWrongPassword('#seed', SEED_LOCK_SECONDS);
        throw new ApiError(401, 'wrong_seed', 'That is not the current recovery seed for this computer. Check each group of four characters, or leave it empty if it is lost.');
      }
      tries.delete('#seed');
    }
    // what the new seed would cover: carried over with the old seed, plus every encrypted file that is open now
    const wraps = new Set<string>();
    if (old && oldPriv) for (const [file, w] of Object.entries(old.wraps)) { try { unseal(oldPriv, w); wraps.add(file); } catch { /* not openable: left out, and named below */ } }
    for (const [file, o] of opened) if (o.key) wraps.add(file);
    const notCovered = encryptedFilesWithoutSeed(Object.fromEntries([...wraps].map((f) => [f, '1'])));
    if (p.dryRun) return { hadSeed: !!old, withOldSeed: !!oldPriv, notCovered };
    const seed = newSeed();
    pendingSeed = { seed, rec: createRecovery(seed), oldPriv, expires: nowMs() + 10 * 60_000 };
    return { seed, hadSeed: !!old, notCovered, expiresAt: new Date(pendingSeed.expires).toISOString() };
  }
  function confirmRecoverySeed(input: unknown) {
    const p = validate(confirmSeedInput, input);
    if (!pendingSeed || pendingSeed.expires <= nowMs()) { pendingSeed = null; throw new ApiError(409, 'no_pending_seed', 'There is no new seed waiting. Start again.'); }
    const g = pendingSeed.seed.split('-');
    if (p.group3.trim().toUpperCase() !== g[2] || p.group6.trim().toUpperCase() !== g[5]) throw new ApiError(422, 'seed_mismatch', 'Those groups do not match the new seed. Look at your copy again. Nothing has been changed.');
    const { rec: fresh, oldPriv } = pendingSeed;
    const old = readRec();
    fresh.wraps = {};
    if (old && oldPriv) for (const [file, w] of Object.entries(old.wraps)) { try { fresh.wraps[file] = seal(fresh, unseal(oldPriv, w)); } catch { /* left out: named below */ } }
    for (const [file, o] of opened) if (o.key) fresh.wraps[file] = seal(fresh, o.key);
    writeRec(fresh);
    pendingSeed = null;
    return { replaced: !!old, covered: Object.keys(fresh.wraps), notCovered: encryptedFilesWithoutSeed(fresh.wraps) };
  }
  /** Forgot the Administrator password: with the seed, sets a new one in every company and re-encrypts the encrypted files with it. */
  function recover(input: unknown) {
    const p = validate(recoverInput, input);
    const rec = readRec();
    const admin = readAdmin();
    if (!rec || !admin) throw new ApiError(404, 'no_recovery', 'No recovery seed was set up on this computer.');
    const seedWait = tries.get('#seed');
    if (seedWait && seedWait.until > nowMs()) throw new ApiError(429, 'locked', `Too many wrong seeds. Try again in ${Math.max(1, Math.ceil((seedWait.until - nowMs()) / 1000))} seconds.`);
    const typed = normalizeSeed(p.seed);
    let priv;
    try { if (!typed) throw new Error('shape'); priv = openWith(rec, typed); } catch {
      recordWrongPassword('#seed', SEED_LOCK_SECONDS);
      throw new ApiError(401, 'wrong_seed', 'That is not the recovery seed for this computer. Check each group of four characters.');
    }
    tries.delete('#seed');
    if (p.newPassword.toLowerCase().includes(admin.username.toLowerCase()) && admin.username.length >= 3) throw new ApiError(422, 'validation', 'The password must not contain the username.');
    const hash = hashPassword(p.newPassword);
    const reset: string[] = [];
    const rekeyed: string[] = []; // the encrypted ones, locked again with the new password
    const skipped: { file: string; why: string }[] = [];
    const touch = (db: Db) => {
      db.prepare('UPDATE users SET password_hash = ?, failed_logins = 0, locked_until = NULL WHERE id = ?').run(hash, 'user-owner');
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run('user-owner');
    };
    for (const f of listFiles() as { file: string }[]) {
      const open = opened.get(f.file);
      try {
        if (open) { touch(open.db); if (open.key) { changeKey(open.db, p.newPassword); open.key = p.newPassword; rec.wraps[f.file] = seal(rec, p.newPassword); syncStoredKey(f.file, p.newPassword); rekeyed.push(f.file); } reset.push(f.file); continue; }
        const path = filePath(f.file);
        const enc = isEncryptedFile(path);
        const sealed = rec.wraps[f.file];
        if (enc && !sealed) { skipped.push({ file: f.file, why: 'This encrypted file was not covered by the seed. Open it with its own password.' }); continue; }
        const lock = takeLock(path);
        let db: Db | undefined;
        try {
          db = openDb(path, enc ? { key: unseal(priv, sealed!) } : {});
          touch(db);
          if (enc) { changeKey(db, p.newPassword); rec.wraps[f.file] = seal(rec, p.newPassword); syncStoredKey(f.file, p.newPassword); rekeyed.push(f.file); }
          reset.push(f.file);
        } finally { try { db?.close(); } catch { /* ignore */ } lock.release(); }
      } catch (e) { skipped.push({ file: f.file, why: e instanceof ApiError ? e.message : 'The file could not be opened (it may be in use by another program).' }); }
    }
    writeAdmin({ ...admin, passwordHash: hash });
    writeRec(rec);
    for (const f of reset) tries.delete(f);
    return { reset, rekeyed, skipped, username: admin.username };
  }

  function create(input: unknown) {
    const c = validate(newCompanyInput, input);
    const hadAdmin = readAdmin();
    // Without one yet, the Administrator given with this request is hashed now (the new file needs it from its first moment) and kept only once the file exists.
    const admin: Admin | null = hadAdmin ?? (c.owner ? { username: c.owner.username, firstName: c.owner.firstName, lastName: c.owner.lastName, passwordHash: hashPassword(c.owner.password) } : null);
    const { folder: parent, approved } = chosenFolder(c.folder);
    // With a folder given, the company gets a folder of its own inside it, named after the company (<folder>/<Company name>/<file>.books).
    // Without one (the older, flat way) the file goes straight in the main folder.
    const ownFolder = c.folder !== undefined && c.folder !== '';
    const folder = ownFolder ? join(parent, uniqueFolder(parent, companyFolderName(c.name, parent === dataDir))) : parent;
    if (ownFolder) { mkdirSync(folder, { mode: 0o700 }); ownerOnlyDir(folder); }
    const dropFolder = () => { if (ownFolder) { try { rmdirSync(folder); } catch { /* not empty or already gone */ } } };
    const file = uniqueFile(slug(c.name), folder);
    const path = join(folder, file);
    createCheckpointStore(dataDir, file, secrets).clear(); // a brand-new file starts with no history
    // The pointer to a company kept outside the main folder is written first, so the file is never made where nothing knows about it.
    if (folder !== dataDir) writeRegistry({ ...readRegistry(), [file]: folder });
    const unregister = () => { if (folder === dataDir) return; const r = readRegistry(); delete r[file]; writeRegistry(r); };
    // With a password the file is encrypted before the first byte is written, never created readable and locked afterwards.
    let db: Db;
    let lock: HeldLock;
    try { lock = takeLock(path); } catch (e) { unregister(); dropFolder(); throw e; }
    try { db = openDb(path, c.password ? { key: c.password } : {}); } catch (e) { lock.release(); unregister(); dropFolder(); throw e; }
    try {
      const out = makeCurrent(file, db, c.password || undefined, lock, { init: { name: c.name, currency: c.currency, fiscalYearStartMonth: c.fiscalYearStartMonth, template: c.kind === 'return' ? 'empty' : c.template, kind: c.kind, taxYear: c.taxYear, filerName: c.filerName, owner: admin ?? undefined } });
      if (admin && !hadAdmin) writeAdmin(admin);
      rememberKey(file, c.password || undefined);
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
    ownerOnlyDatabase(dest);
    const encrypted = isEncryptedFile(dest);
    // An encrypted file cannot be checked without its password; that check happens when it is restored.
    // An encrypted file looks like random bytes, but is always whole 4096-byte pages, which random junk or a text file is not.
    const problem = encrypted ? (st.size >= 4096 && st.size % 4096 === 0 ? null : 'the size does not fit an encrypted company file') : (verifyFile(dest) ?? inspectCompanyFile(dest));
    if (problem) {
      try { unlinkSync(dest); } catch { /* ignore */ }
      throw new ApiError(422, 'bad_backup', `That file is not a healthy company file, so it was not added: ${problem}`);
    }
    // The fingerprint of exactly what was brought in, for the audit trail: a later question about where a company's books came from has an answer.
    const sha256 = createHash('sha256').update(readFileSync(dest)).digest('hex');
    return { file: name, sizeBytes: st.size, encrypted, verified: !encrypted, sha256 };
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
    createCheckpointStore(dataDir, file, secrets).clear(); // the restored copy is a new file with its own history
    copyFileSync(src, dest);
    ownerOnlyDatabase(dest);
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
      createCheckpointStore(dataDir, r.file, secrets).clear();
      secrets.delete(keyName(r.file));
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
      ownerOnlyDatabase(dest);
      if (statSync(dest).size !== statSync(path).size) { try { unlinkSync(dest); } catch { /* ignore */ } throw new ApiError(500, 'backup_failed', 'The safety copy could not be made, so nothing was deleted.'); }
    }
    for (const extra of [path, `${path}-wal`, `${path}-shm`]) { try { unlinkSync(extra); } catch { /* not there */ } }
    { const placed = readRegistry(); if (r.file in placed) { const folder = placed[r.file]; delete placed[r.file]; writeRegistry(placed); try { if (readdirSync(folder).length === 0) rmdirSync(folder); } catch { /* it holds something else, or is already gone */ } } }
    createCheckpointStore(dataDir, r.file, secrets).clear(); // a new file of the same name must not be judged by the old one's checkpoints
    tries.delete(r.file);
    secrets.delete(keyName(r.file));
    return { file: r.file, name: expected, backup };
  }

  // ---- unlock at start (opt-in, per file) ----
  // The password of a company file is normally held in memory only, so after a restart an encrypted file stays closed until someone types it, and
  // nothing is served and no mail is read for it. The Administrator may choose, per file, to keep the password in the operating system's keychain
  // (Electron's safeStorage) so the app reopens the file by itself. It is refused where there is no keychain: the password is never written to a
  // plain file. The screen still asks for the password when someone switches to the file (the rule for a company open in the background).
  const keyName = (file: string) => `fk-${createHash('sha256').update(file).digest('hex').slice(0, 24)}`;
  const hasStoredKey = (file: string) => secrets.has(keyName(file));
  /** Keeps a stored password in step with the file when it is changed or removed, or forgets it when the file goes. */
  function syncStoredKey(file: string, key: string | undefined) {
    if (!hasStoredKey(file)) return;
    if (key && secrets.protection() === 'keychain') secrets.set(keyName(file), key); else secrets.delete(keyName(file));
  }
  /** A password typed to prove one already known to the open file: counted and limited like a wrong guess at opening it, so these routes are no way to guess. */
  function guardTyped(file: string, typed: string | undefined, key: string, message = 'The password is not right.') {
    refuseWhileLocked(file, 'file');
    if (!typed || !sameSecret(typed, key)) { recordWrongPassword(file); throw new ApiError(401, 'wrong_password', message); }
    tries.delete(file);
  }
  function autoUnlock(input: unknown) {
    if (!cur) throw new ApiError(423, 'no_company', 'Open a company file first.');
    const p = validate(autoUnlockInput, input);
    if (!p.enabled) { secrets.delete(keyName(cur.file)); return { autoUnlock: false }; }
    if (!cur.key) throw new ApiError(409, 'not_encrypted', 'This company file is not encrypted, so there is no password to keep.');
    if (secrets.protection() !== 'keychain') throw new ApiError(409, 'no_keychain', 'This computer has no operating-system keychain available, so the password cannot be kept safely. Nothing was stored.');
    guardTyped(cur.file, p.password, cur.key);
    secrets.set(keyName(cur.file), cur.key);
    return { autoUnlock: true };
  }
  /** At start: opens every company that keeps its password in the keychain (so its mailboxes are watched and others can reach it), then makes `keep` the active one again. A file whose stored password no longer fits is left closed and forgotten; nothing is counted against it. */
  function unlockStored(keep?: string | null): { opened: string[]; failed: { file: string; why: string }[] } {
    const out = { opened: [] as string[], failed: [] as { file: string; why: string }[] };
    if (secrets.protection() !== 'keychain') return out;
    const before = cur;
    for (const f of listFiles()) {
      if (f.missing || !f.encrypted || opened.has(f.file) || !hasStoredKey(f.file)) continue;
      const key = secrets.get(keyName(f.file));
      if (!key) { out.failed.push({ file: f.file, why: 'its stored password cannot be read on this computer or account' }); continue; }
      try { open({ file: f.file, password: key }); out.opened.push(f.file); }
      catch (e) {
        const code = e instanceof ApiError ? e.code : '';
        if (code === 'wrong_password') { secrets.delete(keyName(f.file)); tries.delete(f.file); }
        out.failed.push({ file: f.file, why: e instanceof Error ? e.message : 'could not be opened' });
      }
    }
    const back = keep ? opened.get(keep) : before ? opened.get(before.file) : undefined;
    cur = back ?? before ?? null;
    return out;
  }

  // ---- encryption ----
  function setPassword(input: unknown) {
    if (!cur) throw new ApiError(423, 'no_company', 'Open a company file first.');
    const p = validate(filePasswordInput, input);
    const pw = validate(passwordField, p.newPassword);
    const encrypted = !!cur.key;
    if (encrypted) guardTyped(cur.file, p.currentPassword, cur.key!, 'The current password is not right.');
    changeKey(cur.db, pw);
    cur.key = pw;
    rememberKey(cur.file, pw);
    syncStoredKey(cur.file, pw);
    return { encrypted: true, changed: encrypted };
  }

  function removePassword(input: unknown) {
    if (!cur) throw new ApiError(423, 'no_company', 'Open a company file first.');
    const p = validate(filePasswordInput, input);
    if (!cur.key) throw new ApiError(409, 'not_encrypted', 'This company file is not encrypted.');
    guardTyped(cur.file, p.currentPassword, cur.key, 'The current password is not right.');
    changeKey(cur.db, null);
    cur.key = undefined;
    rememberKey(cur.file, undefined);
    syncStoredKey(cur.file, undefined);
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
    dataDir, secrets, hasAdministrator, appLogin, requireAdminProof, autoUnlock, unlockStored, startRecovery, recover, newRecoverySeed, confirmRecoverySeed, hasRecovery: () => readRec() !== null, info, listFiles, open, create, listBackups, auto, backupNow, readBackup, importBackup, restore, remove, setPassword, removePassword, close, closeBackground,
  };
}

export type Workspace = ReturnType<typeof createWorkspace>;
