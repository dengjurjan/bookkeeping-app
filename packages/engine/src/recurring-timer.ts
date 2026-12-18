// The recurring timer (KP-9). Recurring templates used to run only when someone pressed "Run what is due". With the timer switched on, the
// engine host looks once an hour at every open company file and runs the same function the button runs, so nothing here decides what a
// template creates: drafts stay drafts, "post" templates post, a closed period keeps a draft with its reason, a template that fails stops
// at the failed date and says why, and the guard that records each occurrence once (recurring_runs) makes a second run create nothing.
//
// What this module adds, and the database (recurring-timer-schema.ts) holds to the same rules:
//   - OFF unless an owner switched it on, per company file; only an active owner can (checked here, and again by a trigger);
//   - the work is done as the owner who switched it on (so the documents' "created by" is a real person with the right to make them), but
//     every line it writes to the change log is signed "system:recurring-timer", never as a person;
//   - if that owner is no longer an active owner, nothing runs and the screen says so;
//   - what it did is kept (recurring_timer_runs, append only) and shown on the Recurring screen: the last run, what it made, what failed.
import { randomUUID } from 'node:crypto';
import type { ZodType } from 'zod';
import type { Db } from './db.ts';
import { recurringTimerInput } from '../../shared/src/index.ts';

type Row = Record<string, any>;
/** The name every change log line made by the timer carries. */
export const TIMER_ACTOR = 'system:recurring-timer';
export type Created = { templateId: string; name: string; date: string; docKind: string; docId: string; status: string; note: string };
export type Failed = { templateId: string; name: string; date: string; message: string };

export type TimerCtx = {
  db: Db;
  tx: <T>(fn: () => T) => T;
  validate: <T>(schema: ZodType<T>, input: unknown) => T;
  log: (table: string, recordId: string, action: string, detail: unknown, asUser?: string) => void;
  actor: () => string;
  requirePerm: (p: 'read' | 'settings.manage') => void;
  now: () => string;
  /** Runs the work as this user, with every change log line signed by the given name instead of the user's. */
  runAsSystem: <T>(userId: string, label: string, fn: () => T) => T;
  /** The function the "Run what is due" button runs. */
  runDue: () => { created: Created[]; errors: Failed[] };
};

const MAX_ITEMS = 50;
export function createRecurringTimer(ctx: TimerCtx) {
  const { db, tx, validate, log, actor, requirePerm, now } = ctx;
  const timerRow = () => db.prepare('SELECT * FROM recurring_timer WHERE id = 1').get() as Row | undefined;
  const userRow = (id: string | null) => (id ? db.prepare('SELECT id, name, role, active FROM users WHERE id = ?').get(id) as Row | undefined : undefined);
  const activeOwner = (u: Row | undefined) => !!u && u.role === 'owner' && u.active === 1;
  const lastRunRow = () => db.prepare('SELECT * FROM recurring_timer_runs ORDER BY at DESC, rowid DESC LIMIT 1').get() as Row | undefined;

  const runDto = (r: Row) => {
    const d = JSON.parse(r.detail as string) as { items?: Created[]; errors?: Failed[]; more?: number };
    return { id: r.id as string, at: r.at as string, status: r.status as string, created: Number(r.created), posted: Number(r.posted), drafted: Number(r.drafted), failed: Number(r.failed), message: r.message as string,
      items: d.items ?? [], errors: d.errors ?? [], more: d.more ?? 0 };
  };

  function get() {
    requirePerm('read');
    const t = timerRow();
    const enabled = t?.enabled === 1;
    const by = enabled ? userRow(t!.enabled_by) : undefined;
    const stopped = enabled && !activeOwner(by) ? `${by?.name ?? 'The owner who switched this on'} is no longer an active owner, so nothing runs by itself. An owner must switch it off and on again.` : null;
    const last = lastRunRow();
    return {
      enabled, enabledBy: enabled ? { id: t!.enabled_by as string, name: (by?.name ?? 'unknown') as string } : null, enabledAt: enabled ? (t!.enabled_at as string) : null,
      lastCheckedAt: (t?.last_checked_at ?? null) as string | null, stopped, lastRun: last ? runDto(last) : null,
      recent: (db.prepare('SELECT * FROM recurring_timer_runs ORDER BY at DESC, rowid DESC LIMIT 10').all() as Row[]).map(runDto),
    };
  }

  function set(input: unknown) {
    requirePerm('settings.manage');
    const v = validate(recurringTimerInput, input);
    tx(() => {
      const cur = timerRow();
      const stamp = now();
      if (v.enabled) {
        db.prepare(`INSERT INTO recurring_timer(id, enabled, enabled_by, enabled_at, updated_at) VALUES (1, 1, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET enabled = 1, enabled_by = excluded.enabled_by, enabled_at = excluded.enabled_at, updated_at = excluded.updated_at`).run(actor(), stamp, stamp);
        if (cur?.enabled !== 1 || cur.enabled_by !== actor()) log('recurring_timer', '1', 'enable', { by: actor() });
      } else if (cur && cur.enabled === 1) {
        db.prepare('UPDATE recurring_timer SET enabled = 0, enabled_by = NULL, enabled_at = NULL, updated_at = ? WHERE id = 1').run(stamp);
        log('recurring_timer', '1', 'disable', {});
      }
    });
    return get();
  }

  /**
   * One look at this company file, made by the engine host (never by a request). Does nothing at all when the timer is off. Returns what it did,
   * for the host's log and for tests. A failure of one template is recorded and does not stop the others (the function it calls guarantees that).
   */
  function tick(): { ran: boolean; reason?: 'off' | 'stopped'; created?: number; failed?: number } {
    const t = timerRow();
    if (!t || t.enabled !== 1) return { ran: false, reason: 'off' };
    const by = userRow(t.enabled_by);
    const stamp = now();
    if (!by || !activeOwner(by)) {
      const message = `The automatic run is on, but ${by?.name ?? 'the owner who switched it on'} is no longer an active owner, so nothing was created. An owner must switch it off and on again.`;
      tx(() => {
        db.prepare('UPDATE recurring_timer SET last_checked_at = ? WHERE id = 1').run(stamp);
        const last = lastRunRow();
        if (last?.status !== 'stopped' || last.message !== message) {
          db.prepare("INSERT INTO recurring_timer_runs(id, at, authorized_by, status, created, posted, drafted, failed, message, detail) VALUES (?,?,?, 'stopped', 0,0,0,0, ?, '{}')").run(randomUUID(), stamp, t.enabled_by, message);
          log('recurring_timer', '1', 'run_stopped', { authorizedBy: t.enabled_by, why: 'not an active owner' }, TIMER_ACTOR);
        }
      });
      return { ran: false, reason: 'stopped' };
    }
    let out: { created: Created[]; errors: Failed[] };
    try { out = ctx.runAsSystem(by.id as string, TIMER_ACTOR, () => ctx.runDue()); }
    catch (e) { out = { created: [], errors: [{ templateId: '', name: 'Recurring templates', date: '', message: e instanceof Error ? e.message : 'Unknown problem' }] }; }
    const posted = out.created.filter((c) => c.status === 'posted').length;
    const drafted = out.created.length - posted;
    const fellBack = out.created.filter((c) => c.note);
    const signature = JSON.stringify(out.errors.map((e) => [e.templateId, e.date, e.message]));
    tx(() => {
      db.prepare('UPDATE recurring_timer SET last_checked_at = ? WHERE id = 1').run(stamp);
      if (out.created.length === 0 && out.errors.length === 0) return;
      // a template that keeps failing the same way is recorded once, not every hour
      const last = lastRunRow();
      if (out.created.length === 0 && last && (JSON.parse(last.detail as string) as { signature?: string }).signature === signature) return;
      const problems = out.errors.length > 0 || fellBack.length > 0;
      const parts = [`${out.created.length} created (${posted} posted, ${drafted} saved as drafts)`];
      if (out.errors.length) parts.push(`${out.errors.length} could not be created`);
      if (fellBack.length) parts.push(`${fellBack.length} could not be posted and were kept as drafts`);
      const detail = { items: out.created.slice(0, MAX_ITEMS), errors: out.errors.slice(0, MAX_ITEMS), more: Math.max(0, out.created.length - MAX_ITEMS) + Math.max(0, out.errors.length - MAX_ITEMS), signature };
      const id = randomUUID();
      db.prepare('INSERT INTO recurring_timer_runs(id, at, authorized_by, status, created, posted, drafted, failed, message, detail) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(id, stamp, by.id, problems ? 'problems' : 'ok', out.created.length, posted, drafted, out.errors.length, parts.join('; ').slice(0, 1000), JSON.stringify(detail));
      log('recurring_timer', id, 'run', { authorizedBy: by.id, created: out.created.length, posted, drafted, failed: out.errors.length }, TIMER_ACTOR);
    });
    return { ran: true, created: out.created.length, failed: out.errors.length };
  }

  return { api: { getRecurringTimer: get, setRecurringTimer: set }, tick };
}
