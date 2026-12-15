// Automatic backups (stage 8; the design is "Automatic backups" in docs/HUB-AND-SPOKE-PLAN.md). Only the computer that holds the books makes them.
//
// What it keeps, per company, in a small index beside the backups (`<company>.auto.json`): which files it made (never guessed from names), the
// owner's choices (how many to keep in each tier, an optional second destination), and the safety copies still waiting to be proved unnecessary.
// The safeguards, all in this one place:
//   - only files in the index are ever deleted: manual backups, imported ones and the copy made before a company is deleted are never touched;
//   - nothing is deleted until the new backup has been written and has passed its integrity check, and if it fails nothing is deleted that day;
//   - the newest backup is never deleted (see backup-plan.ts), a backup is never removed because of free space, and a clock that is behind the
//     files stops all removal;
//   - a safety copy (made before a period close, a fiscal-year close or a restore) goes only when "Check my books" passed after the action AND
//     a later day's automatic backup passed its check; otherwise it stays, and says so, until the owner removes it;
//   - every backup made, removed or refused is written to the audit trail.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { checkTiers, DEFAULT_TIERS, planKeep, TIER_LIMITS, type Tiers } from './backup-plan.ts';
import { ApiError, type Service } from './service.ts';
import type { Db } from './db.ts';

export type SafetyReason = 'period_close' | 'year_close' | 'restore';
type Made = { file: string; at: number };
type Safety = { file: string; at: number; reason: SafetyReason; healthOk: boolean | null; healthAt: number | null; failed: string[] };
type Index = {
  v: 1; tiers: Tiers; second: string | null; made: Made[]; secondMade: Made[]; safety: Safety[];
  lastFail: { at: number; message: string } | null; secondProblem: string | null; clockBlocked: boolean;
};
export type BackupKind = 'automatic' | 'safety' | 'manual' | 'imported' | 'company_deleted';
export type KindInfo = { kind: BackupKind; reason?: SafetyReason; healthOk?: boolean | null; company?: string };

export type Deps = {
  backupDir: string;
  now: () => number;
  stamp: () => string;
  current: () => { file: string; path: string; db: Db; key?: string; service: Service } | null;
  copy: (db: Db, from: string, to: string) => void;
  verify: (path: string, key?: string) => string | null;
  /** In the desktop app a destination folder must be one the person just chose in the folder chooser (each once). */
  takeApproved?: (path: string) => boolean;
  /** Free bytes on the disk that holds a folder, or null when it cannot be told (tests stand in for a nearly full disk). */
  freeBytes?: (dir: string) => number | null;
};

const SAFETY_LABEL: Record<SafetyReason, string> = { period_close: 'a period close', year_close: 'a fiscal-year close', restore: 'a restore' };
const dayNo = (ms: number) => { const d = new Date(ms); return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000); };
const baseOf = (file: string) => file.replace(/\.books$/, '');

export function createAutoBackups(d: Deps) {
  const indexPath = (file: string) => join(d.backupDir, `${baseOf(file)}.auto.json`);
  const blank = (): Index => ({ v: 1, tiers: { ...DEFAULT_TIERS }, second: null, made: [], secondMade: [], safety: [], lastFail: null, secondProblem: null, clockBlocked: false });

  function load(file: string): Index {
    try {
      const v = JSON.parse(readFileSync(indexPath(file), 'utf8')) as Partial<Index>;
      const tiers = checkTiers(v.tiers) ?? { ...DEFAULT_TIERS };
      const list = (x: unknown): Made[] => (Array.isArray(x) ? x.filter((m): m is Made => !!m && typeof m.file === 'string' && /^[\w.-]{1,120}\.books$/.test(m.file) && Number.isFinite(m.at)) : []);
      return {
        v: 1, tiers, second: typeof v.second === 'string' ? v.second : null, made: list(v.made), secondMade: list(v.secondMade),
        safety: Array.isArray(v.safety) ? (v.safety as Safety[]).filter((s) => s && typeof s.file === 'string' && /^[\w.-]{1,120}\.books$/.test(s.file) && Number.isFinite(s.at)) : [],
        lastFail: v.lastFail && typeof v.lastFail.message === 'string' ? v.lastFail : null, secondProblem: typeof v.secondProblem === 'string' ? v.secondProblem : null, clockBlocked: v.clockBlocked === true,
      };
    } catch { return blank(); }
  }
  function save(file: string, idx: Index) {
    const p = indexPath(file);
    const tmp = `${p}.tmp`;
    writeFileSync(tmp, JSON.stringify(idx, null, 1), { mode: 0o600 });
    renameSync(tmp, p);
  }
  const audit = (svc: Service, action: string, detail: unknown) => { try { svc.logSecurityEvent(action, detail); } catch { /* the backup is what matters */ } };
  const exists = (dir: string, f: string) => existsSync(join(dir, f));
  const del = (dir: string, f: string) => { try { unlinkSync(join(dir, f)); } catch { /* already gone */ } };

  /** Which files in the backups folder are made by this feature, for the list on the owner's screen. Everything else is manual, imported or a delete-time copy. */
  function kinds(): Map<string, KindInfo> {
    const out = new Map<string, KindInfo>();
    let names: string[] = [];
    try { names = readdirSync(d.backupDir).filter((n) => n.endsWith('.auto.json')); } catch { /* none yet */ }
    for (const n of names) {
      const company = n.replace(/\.auto\.json$/, '');
      const idx = load(`${company}.books`);
      for (const m of idx.made) out.set(m.file, { kind: 'automatic', company });
      for (const s of idx.safety) out.set(s.file, { kind: 'safety', reason: s.reason, healthOk: s.healthOk, company });
    }
    return out;
  }
  const kindOfName = (file: string, k: Map<string, KindInfo>): KindInfo => k.get(file) ?? (file.startsWith('imported-') ? { kind: 'imported' } : /-deleted-/.test(file) ? { kind: 'company_deleted' } : { kind: 'manual' });

  function requireCurrent() {
    const cur = d.current();
    if (!cur) throw new ApiError(423, 'no_company', 'Open a company file first.');
    return cur;
  }
  const fiscalStart = (svc: Service) => { try { return svc.getSettings().fiscalYearStartMonth; } catch { return 1; } };

  function freeBytes(dir: string): number | null {
    if (d.freeBytes) return d.freeBytes(dir);
    try { const s = statfsSync(dir); return Number(s.bavail) * Number(s.bsize); } catch { return null; }
  }

  /** Writes and checks one backup file. Returns the problem, or null when it is whole. A failed file is removed. */
  function write(cur: NonNullable<ReturnType<Deps['current']>>, name: string): string | null {
    const dest = join(d.backupDir, name);
    try { cur.service.anchorAudit(true); } catch { /* ignore */ }
    try { d.copy(cur.db, cur.path, dest); } catch (e: any) { del(d.backupDir, name); return String(e?.message ?? e); }
    const problem = d.verify(dest, cur.key);
    if (problem) del(d.backupDir, name);
    return problem;
  }

  /** Brings the second destination up to date with `idx.made` and cleans it by the same plan. Never throws: a problem is remembered and shown. */
  function mirror(idx: Index, keepSet: Set<string>, newest: Made | null, svc: Service) {
    idx.secondProblem = null;
    if (!idx.second) return;
    try {
      mkdirSync(idx.second, { recursive: true, mode: 0o700 });
      const have = new Set(idx.secondMade.map((m) => m.file));
      if (newest && !have.has(newest.file)) {
        const src = join(d.backupDir, newest.file);
        const dest = join(idx.second, newest.file);
        writeFileSync(dest, readFileSync(src), { mode: 0o600 });
        if (statSync(dest).size !== statSync(src).size) { unlinkSync(dest); throw new Error('the copy is not the same size as the backup'); }
        const problem = d.verify(dest, d.current()?.key);
        if (problem) { unlinkSync(dest); throw new Error(`the copy did not pass its check: ${problem}`); }
        idx.secondMade.push({ file: newest.file, at: newest.at });
      }
      for (const m of [...idx.secondMade]) {
        if (!exists(idx.second, m.file)) { idx.secondMade = idx.secondMade.filter((x) => x !== m); continue; }
        if (!keepSet.has(m.file)) { del(idx.second, m.file); idx.secondMade = idx.secondMade.filter((x) => x !== m); audit(svc, 'backup_auto_removed', { file: m.file, where: 'second destination' }); }
      }
    } catch (e: any) {
      idx.secondProblem = `The second destination could not be written to: ${String(e?.message ?? e).slice(0, 200)}`;
      audit(svc, 'backup_second_failed', { problem: idx.secondProblem });
    }
  }

  /**
   * The automatic backup of the open company: when none was made today (or always, with `force`, which is what quitting does), write it,
   * check it, copy it to the second destination, then and only then remove what no tier wants and the safety copies that are proved unnecessary.
   */
  function run(opts: { force?: boolean } = {}) {
    const cur = d.current();
    if (!cur) return { made: null as string | null, skipped: 'no_company' as string | null, removed: [] as string[] };
    const idx = load(cur.file);
    const now = d.now();
    idx.made = idx.made.filter((m) => exists(d.backupDir, m.file)); // one someone removed by hand is simply not ours any more
    if (!opts.force && idx.made.some((m) => dayNo(m.at) === dayNo(now))) { save(cur.file, idx); return { made: null, skipped: 'already_today', removed: [] }; }
    let size = 0; try { size = statSync(cur.path).size; } catch { /* ignore */ }
    const free = freeBytes(d.backupDir);
    if (free !== null && free < size * 2 + 50_000_000) {
      idx.lastFail = { at: now, message: 'There is not enough free disk space for a backup, so none was made today.' };
      audit(cur.service, 'backup_auto_skipped', { reason: 'disk_space', freeBytes: free });
      save(cur.file, idx);
      return { made: null, skipped: 'disk_space', removed: [] };
    }
    const name = `${baseOf(cur.file)}-auto-${d.stamp()}.books`;
    const problem = write(cur, name);
    if (problem) {
      idx.lastFail = { at: now, message: `The automatic backup did not pass its integrity check and was discarded: ${problem}` };
      audit(cur.service, 'backup_auto_failed', { problem });
      save(cur.file, idx); // nothing is deleted on a day a backup failed
      return { made: null, skipped: 'failed', removed: [] };
    }
    const made: Made = { file: name, at: now };
    idx.made.push(made);
    idx.lastFail = null;
    audit(cur.service, 'backup_auto', { file: name });
    // clean: only now that the new one is whole
    const plan = planKeep(idx.made, now, fiscalStart(cur.service), idx.tiers);
    idx.clockBlocked = plan.blocked === 'clock';
    const removed: string[] = [];
    for (const f of plan.drop) { del(d.backupDir, f); idx.made = idx.made.filter((m) => m.file !== f); removed.push(f); audit(cur.service, 'backup_auto_removed', { file: f }); }
    mirror(idx, new Set(plan.keep), made, cur.service);
    // safety copies: proved unnecessary when the books checked out after the action and a later day's backup is whole
    for (const s of [...idx.safety]) {
      if (s.healthOk === true && dayNo(made.at) > dayNo(s.at)) {
        del(d.backupDir, s.file); idx.safety = idx.safety.filter((x) => x !== s);
        audit(cur.service, 'safety_copy_removed', { file: s.file, reason: SAFETY_LABEL[s.reason], why: 'the books checked out and a later backup was made and checked' });
      }
    }
    save(cur.file, idx);
    return { made: name, skipped: null, removed };
  }

  /**
   * A copy of the open company made before something that cannot be undone (a period or fiscal-year close, a restore). If it cannot be made
   * and checked the caller must not go on. `settle` is called after the action with the service to check; `discard` if the action did not happen.
   */
  function safetyCopy(reason: SafetyReason) {
    const cur = requireCurrent();
    const idx = load(cur.file);
    const name = `${baseOf(cur.file)}-safety-${reason.replace('_', '-')}-${d.stamp()}.books`;
    const problem = write(cur, name);
    if (problem) throw new ApiError(500, 'backup_failed', `A safety copy could not be made before ${SAFETY_LABEL[reason]}, so nothing was done: ${problem}`);
    const entry: Safety = { file: name, at: d.now(), reason, healthOk: null, healthAt: null, failed: [] };
    idx.safety.push(entry);
    save(cur.file, idx);
    audit(cur.service, 'safety_copy_made', { file: name, before: SAFETY_LABEL[reason] });
    const company = cur.file;
    const svc = cur.service;
    return {
      file: name,
      /** The action is done: check the books by themselves, straight away, and record how that went. */
      settle(after: Service = svc) {
        const i = load(company);
        const e = i.safety.find((x) => x.file === name);
        if (!e) return;
        let ok = false; let failed: string[] = [];
        try { const h = after.checkBooks() as { ok: boolean; checks: { name: string; ok: boolean }[] }; ok = h.ok; failed = h.checks.filter((c) => !c.ok).map((c) => c.name); } catch (err: any) { failed = [String(err?.message ?? err)]; }
        e.healthOk = ok; e.healthAt = d.now(); e.failed = failed;
        save(company, i);
        if (!ok) audit(svc, 'safety_copy_kept', { file: name, failedChecks: failed });
      },
      /** The action did not happen (it was refused): the copy is not needed. */
      discard() {
        const i = load(company);
        i.safety = i.safety.filter((x) => x.file !== name);
        save(company, i);
        del(d.backupDir, name);
        audit(svc, 'safety_copy_removed', { file: name, reason: SAFETY_LABEL[reason], why: 'the action did not happen' });
      },
    };
  }

  /** Owner removes a safety copy by hand. Returns what it was, for the audit line. */
  function removeSafety(file: string, by: string) {
    const cur = requireCurrent();
    const idx = load(cur.file);
    const s = idx.safety.find((x) => x.file === file);
    if (!s) throw new ApiError(404, 'not_found', 'That is not a safety copy of this company.');
    del(d.backupDir, s.file);
    idx.safety = idx.safety.filter((x) => x !== s);
    save(cur.file, idx);
    audit(cur.service, 'safety_copy_removed_by_hand', { file: s.file, by, madeBefore: SAFETY_LABEL[s.reason], madeAt: new Date(s.at).toISOString(), checks: s.healthOk === null ? 'not checked yet' : s.healthOk ? 'passed' : `failed: ${s.failed.join(', ')}` });
    return { file: s.file };
  }

  /** What the owner's screen shows: the choices, the last backup, safety copies waiting, the second destination and the disk. */
  function status() {
    const cur = requireCurrent();
    const idx = load(cur.file);
    const now = d.now();
    const live = idx.made.filter((m) => exists(d.backupDir, m.file)).sort((a, b) => b.at - a.at);
    let fileBytes = 0; try { fileBytes = statSync(cur.path).size; } catch { /* ignore */ }
    let usedBytes = 0;
    for (const m of live) { try { usedBytes += statSync(join(d.backupDir, m.file)).size; } catch { /* ignore */ } }
    for (const s of idx.safety) { try { usedBytes += statSync(join(d.backupDir, s.file)).size; } catch { /* ignore */ } }
    const copies = (t: Tiers) => t.daily + t.weekly + t.quarterly + t.annual;
    const second = idx.second ? { path: idx.second, reachable: idx.secondProblem === null && existsSync(idx.second), problem: idx.secondProblem } : null;
    return {
      tiers: idx.tiers, limits: TIER_LIMITS, defaults: DEFAULT_TIERS,
      last: live[0] ? { file: live[0].file, at: new Date(live[0].at).toISOString() } : null,
      today: live.some((m) => dayNo(m.at) === dayNo(now)),
      problem: idx.lastFail ? { at: new Date(idx.lastFail.at).toISOString(), message: idx.lastFail.message } : null,
      clockBlocked: idx.clockBlocked,
      second,
      safety: idx.safety.map((s) => ({ file: s.file, reason: s.reason, madeBefore: SAFETY_LABEL[s.reason], at: new Date(s.at).toISOString(), healthOk: s.healthOk, failedChecks: s.failed })),
      disk: { fileBytes, usedBytes, mostBytes: fileBytes * (copies(idx.tiers) + idx.safety.length), freeBytes: freeBytes(d.backupDir) },
    };
  }

  /** What changing the numbers would remove (nothing is removed by looking, nor by saving: removal waits for the next backup that passes its check). */
  function preview(tiersInput: unknown) {
    const cur = requireCurrent();
    const tiers = checkTiers(tiersInput);
    if (!tiers) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'tiers', message: tierMessage() }]);
    const idx = load(cur.file);
    const live = idx.made.filter((m) => exists(d.backupDir, m.file));
    const plan = planKeep(live, d.now(), fiscalStart(cur.service), tiers);
    return { wouldRemove: plan.drop, keeps: plan.keep.length, blocked: plan.blocked };
  }
  const tierMessage = () => `Choose whole numbers: daily ${TIER_LIMITS.daily.join(' to ')}, weekly ${TIER_LIMITS.weekly.join(' to ')}, quarterly ${TIER_LIMITS.quarterly.join(' to ')}, annual ${TIER_LIMITS.annual.join(' to ')}.`;

  /** Owner changes how many to keep and/or the second destination. Every change is written to the audit trail with the old and new values. */
  function configure(input: unknown, by: string) {
    const cur = requireCurrent();
    const o = (input && typeof input === 'object' ? input : {}) as { tiers?: unknown; second?: unknown };
    const idx = load(cur.file);
    const before = { tiers: idx.tiers, second: idx.second };
    if (o.tiers !== undefined) {
      const t = checkTiers(o.tiers);
      if (!t) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'tiers', message: tierMessage() }]);
      idx.tiers = t;
    }
    if (o.second !== undefined) {
      if (o.second === null || o.second === '') { idx.second = null; idx.secondProblem = null; }
      else {
        const p = o.second;
        if (typeof p !== 'string' || p.length > 1000 || p.includes('\0') || !isAbsolute(p) || /^[\\/]{2}[?.][\\/]/.test(p))
          throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'second', message: 'Choose a folder.' }]);
        if (p === d.backupDir || p.startsWith(`${d.backupDir}/`) || p.startsWith(`${d.backupDir}\\`)) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'second', message: 'Choose a different folder from the one the backups are already in.' }]);
        if (d.takeApproved && !d.takeApproved(p) && p !== idx.second) throw new ApiError(403, 'path_not_chosen', 'Choose the folder with the Choose folder button.');
        try {
          mkdirSync(p, { recursive: true });
          const probe = join(p, `.write-test-${process.pid}`);
          writeFileSync(probe, 'x'); unlinkSync(probe);
        } catch (e: any) { throw new ApiError(422, 'bad_destination', `That folder cannot be written to: ${String(e?.code ?? e?.message ?? e)}`); }
        idx.second = p; idx.secondProblem = null;
      }
    }
    save(cur.file, idx);
    audit(cur.service, 'backup_settings_changed', { by, from: before, to: { tiers: idx.tiers, second: idx.second } });
    return status();
  }

  return { run, safetyCopy, removeSafety, status, preview, configure, kinds, kindOfName, load, baseOf };
}

export type AutoBackups = ReturnType<typeof createAutoBackups>;
