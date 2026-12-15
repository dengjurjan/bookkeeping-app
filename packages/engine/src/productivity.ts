// Attachments and recurring templates (M7). Same principles as the other modules (PLAN.md section 12): the engine checks
// everything and says why in plain language, the database refuses the same things on its own, and the health check proves the result.
import { createHash, randomUUID } from 'node:crypto';
import type { ZodType } from 'zod';
import type { Db } from './db.ts';
import { ApiError } from './errors.ts';
import { addDays, attachmentInput, recurringInput, type RecurringInput } from '../../shared/src/index.ts';

type Row = Record<string, any>;
type Perm = 'read' | 'data.export' | 'entries.write' | 'sales.write';
type Issue = { path: string; message: string };

export type ProductivityCtx = {
  db: Db;
  tx: <T>(fn: () => T) => T;
  validate: <T>(schema: ZodType<T>, input: unknown) => T;
  log: (table: string, recordId: string, action: string, detail: unknown) => void;
  actor: () => string;
  requirePerm: (p: Perm) => void;
  now: () => string;
  today: () => string;
  /** The document functions recurring templates call: the same ones a person uses. */
  ops: () => {
    previewEntry: (i: unknown) => { valid: boolean; issues: Issue[]; balanced: boolean };
    createDraft: (i: unknown) => { id: string };
    postEntry: (id: string) => unknown;
    previewInvoice: (i: unknown) => { valid: boolean; issues: Issue[] };
    createInvoiceDraft: (i: unknown) => { id: string };
    postInvoice: (id: string) => unknown;
    previewBill: (i: unknown) => { valid: boolean; issues: Issue[] };
    createBillDraft: (i: unknown) => { id: string };
    postBill: (id: string) => unknown;
  };
};

const refuse = (status: number, code: string, message: string, issues: Issue[] = []) => new ApiError(status, code, message, issues);

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
/** Only these are accepted, and they are only ever served back as downloads. */
const TYPES: Record<string, string> = {
  pdf: 'application/pdf', heic: 'image/heic', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  txt: 'text/plain', csv: 'text/csv', json: 'application/json',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};
const MAGIC: Record<string, (b: Buffer) => boolean> = {
  pdf: (b) => b.subarray(0, 5).toString('latin1') === '%PDF-',
  png: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  jpg: (b) => b[0] === 0xff && b[1] === 0xd8, jpeg: (b) => b[0] === 0xff && b[1] === 0xd8,
  heic: (b) => b.length >= 12 && b.subarray(4, 8).toString('latin1') === 'ftyp',
  gif: (b) => b.subarray(0, 4).toString('latin1') === 'GIF8',
  webp: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
  docx: (b) => b[0] === 0x50 && b[1] === 0x4b, xlsx: (b) => b[0] === 0x50 && b[1] === 0x4b,
};

const PARENT_TABLES: Record<string, string> = {
  journal_entry: 'journal_entries', invoice: 'invoices', credit_memo: 'credit_memos', payment: 'payments', bill: 'bills',
  vendor_credit: 'vendor_credits', bill_payment: 'bill_payments', customer: 'customers', vendor: 'vendors',
};
/** The table of a parent kind, or undefined. Only the list's own keys count (not "constructor" or "__proto__"): the name goes into SQL text. */
const parentTable = (kind: string): string | undefined => (Object.hasOwn(PARENT_TABLES, kind) ? PARENT_TABLES[kind] : undefined);
const PARENT_PERM = (kind: string): Perm => (kind === 'journal_entry' ? 'entries.write' : 'sales.write');
const HAS_STATUS = (kind: string) => kind !== 'customer' && kind !== 'vendor';

// ---- dates for the schedule ----
const pad = (n: number) => String(n).padStart(2, '0');
function addMonthsClamped(date: string, months: number): string {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7)) - 1 + months;
  const day = Number(date.slice(8, 10));
  const ny = y + Math.floor(m / 12);
  const nm = ((m % 12) + 12) % 12;
  const last = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  return `${ny}-${pad(nm + 1)}-${pad(Math.min(day, last))}`;
}
/** The date of occurrence number `n` (0 is the start date). Always counted from the start date, so a 31st never drifts to the 28th. */
export function occurrenceDate(start: string, frequency: string, n: number): string {
  if (frequency === 'weekly') return addDays(start, 7 * n);
  const step = frequency === 'monthly' ? 1 : frequency === 'quarterly' ? 3 : 12;
  return addMonthsClamped(start, step * n);
}
const MAX_PER_RUN = 24;

export function createProductivity(ctx: ProductivityCtx) {
  const { db, tx, log, actor, requirePerm, now, today } = ctx;

  // ================================================================= attachments
  const attDto = (r: Row) => ({
    id: r.id as string, parentKind: r.parent_kind as string, parentId: r.parent_id as string, filename: r.filename as string, contentType: r.content_type as string,
    size: Number(r.size), sha256: r.sha256 as string, createdAt: r.created_at as string, createdBy: (r.created_by_name ?? r.created_by) as string,
    canDelete: attachmentDeleteProblem(r.id as string) === null,
  });
  function requireParent(kind: string, id: string): Row {
    const table = parentTable(kind);
    if (!table) throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'parentKind', message: 'You cannot attach files to that' }]);
    const r = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as Row | undefined;
    if (!r) throw refuse(404, 'not_found', 'The record you are attaching to was not found');
    return r;
  }
  function cleanFilename(raw: string): string {
    const base = raw.split(/[\\/]/).pop() ?? '';
    return base.replace(/[\u0000-\u001F\u007F"<>:*?|]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 200);
  }
  function addAttachment(input: unknown) {
    const a = ctx.validate(attachmentInput, input);
    requirePerm(PARENT_PERM(a.parentKind));
    requireParent(a.parentKind, a.parentId);
    const filename = cleanFilename(a.filename);
    const ext = (filename.match(/\.([A-Za-z0-9]{1,5})$/)?.[1] ?? '').toLowerCase();
    if (!filename || !TYPES[ext])
      throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'filename', message: `Files of this kind cannot be attached. Allowed: ${Object.keys(TYPES).join(', ')}` }]);
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(a.contentBase64) || a.contentBase64.length % 4 !== 0)
      throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'contentBase64', message: 'The file data is not valid' }]);
    const bytes = Buffer.from(a.contentBase64, 'base64');
    if (bytes.length === 0) throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'contentBase64', message: 'The file is empty' }]);
    if (bytes.length > MAX_ATTACHMENT_BYTES) throw refuse(422, 'file_too_large', 'Files can be at most 10 MB.', [{ path: 'contentBase64', message: 'The file is larger than 10 MB' }]);
    if (MAGIC[ext] && !MAGIC[ext](bytes))
      throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'filename', message: `This does not look like a real .${ext} file` }]);
    const sha = createHash('sha256').update(bytes).digest('hex');
    if (db.prepare('SELECT 1 FROM attachments WHERE parent_kind = ? AND parent_id = ? AND sha256 = ?').get(a.parentKind, a.parentId, sha))
      throw refuse(409, 'already_attached', 'This exact file is already attached here.');
    return tx(() => {
      const id = randomUUID();
      db.prepare('INSERT INTO attachments(id, parent_kind, parent_id, filename, content_type, size, sha256, data, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(id, a.parentKind, a.parentId, filename, TYPES[ext], bytes.length, sha, bytes, actor(), now());
      log('attachments', id, 'add', { parentKind: a.parentKind, parentId: a.parentId, filename, size: bytes.length, sha256: sha });
      return getAttachmentInfo(id);
    });
  }
  const ATT_COLS = `a.id, a.parent_kind, a.parent_id, a.filename, a.content_type, a.size, a.sha256, a.created_at, a.created_by, u.name AS created_by_name`;
  function getAttachmentInfo(id: string) {
    const r = db.prepare(`SELECT ${ATT_COLS} FROM attachments a LEFT JOIN users u ON u.id = a.created_by WHERE a.id = ?`).get(id) as Row | undefined;
    if (!r) throw refuse(404, 'not_found', 'Attachment not found');
    return attDto(r);
  }
  function listAttachments(parentKind: string, parentId: string) {
    requirePerm('read');
    requireParent(parentKind, parentId);
    return (db.prepare(`SELECT ${ATT_COLS} FROM attachments a LEFT JOIN users u ON u.id = a.created_by WHERE a.parent_kind = ? AND a.parent_id = ? ORDER BY a.created_at, a.filename`)
      .all(parentKind, parentId) as Row[]).map(attDto);
  }
  /** Bytes for download, re-checked against the stored hash every time. */
  function readAttachment(id: string) {
    requirePerm('data.export'); // taking a file out is like exporting: bookkeepers and owners, not people who only look at screens
    const r = db.prepare('SELECT filename, content_type, size, sha256, data FROM attachments WHERE id = ?').get(id) as Row | undefined;
    if (!r) throw refuse(404, 'not_found', 'Attachment not found');
    const bytes = Buffer.from(r.data as Buffer);
    if (bytes.length !== Number(r.size) || createHash('sha256').update(bytes).digest('hex') !== r.sha256)
      throw refuse(500, 'attachment_corrupt', 'This file no longer matches what was stored. Restore a backup to recover it.');
    return { filename: r.filename as string, contentType: r.content_type as string, bytes };
  }
  /** Why this attachment cannot be deleted (shared by the action and the screen), or null. */
  function attachmentDeleteProblem(id: string): string | null {
    const a = db.prepare('SELECT parent_kind, parent_id FROM attachments WHERE id = ?').get(id) as Row | undefined;
    if (!a) return 'Attachment not found';
    if (!HAS_STATUS(a.parent_kind)) return null;
    const p = db.prepare(`SELECT status FROM ${parentTable(a.parent_kind)} WHERE id = ?`).get(a.parent_id) as Row | undefined;
    return p && p.status !== 'draft' ? 'Files on a posted record are kept as evidence and cannot be deleted.' : null;
  }
  function deleteAttachment(id: string) {
    const a = db.prepare('SELECT parent_kind, filename FROM attachments WHERE id = ?').get(id) as Row | undefined;
    if (!a) throw refuse(404, 'not_found', 'Attachment not found');
    requirePerm(PARENT_PERM(a.parent_kind));
    const problem = attachmentDeleteProblem(id);
    if (problem) throw refuse(409, 'attachment_kept', problem);
    tx(() => { db.prepare('DELETE FROM attachments WHERE id = ?').run(id); log('attachments', id, 'delete', { filename: a.filename }); });
    return { deleted: true };
  }

  // ================================================================= recurring templates
  const permFor = (kind: string): Perm => (kind === 'journal_entry' ? 'entries.write' : 'sales.write');
  const subst = (text: unknown, occ: string) => (typeof text === 'string' ? text.replaceAll('{date}', occ).replaceAll('{month}', occ.slice(0, 7)).replaceAll('{year}', occ.slice(0, 4)) : text);

  /** The exact input a person would have typed for this occurrence. */
  function inputFor(kind: string, payload: Row, occ: string): Row {
    if (kind === 'invoice') return { ...payload, issueDate: occ, memo: subst(payload.memo, occ), reference: subst(payload.reference, occ) };
    if (kind === 'bill') return { ...payload, billDate: occ, memo: subst(payload.memo, occ), vendorRef: subst(payload.vendorRef, occ) };
    return { ...payload, date: occ, memo: subst(payload.memo, occ) };
  }
  function checkSample(kind: string, payload: Row, start: string): Issue[] {
    const input = inputFor(kind, payload, start);
    const ops = ctx.ops();
    if (kind === 'journal_entry') {
      const r = ops.previewEntry(input);
      return r.valid ? (r.balanced ? [] : [{ path: 'payload.lines', message: 'Debits and credits must be equal' }]) : r.issues;
    }
    return (kind === 'invoice' ? ops.previewInvoice(input) : ops.previewBill(input)).issues;
  }

  const tDto = (r: Row) => {
    const next = r.next_date as string;
    const end = (r.end_date ?? null) as string | null;
    const finished = end !== null && next > end;
    const active = r.active === 1;
    let due = 0;
    if (active && !finished) for (let k = Number(r.occurrences); k < Number(r.occurrences) + MAX_PER_RUN; k++) {
      const d = occurrenceDate(r.start_date, r.frequency, k);
      if (d > today() || (end !== null && d > end)) break;
      due++;
    }
    return {
      id: r.id as string, kind: r.kind as string, name: r.name as string, frequency: r.frequency as string, startDate: r.start_date as string, nextDate: next, endDate: end,
      mode: r.mode as string, active, status: finished ? 'finished' : active ? 'active' : 'paused', payload: JSON.parse(r.payload as string) as Row,
      occurrences: Number(r.occurrences), lastError: (r.last_error ?? null) as string | null, due, hasRuns: db.prepare('SELECT 1 FROM recurring_runs WHERE template_id = ?').get(r.id) !== undefined,
    };
  }
  function requireTemplate(id: string): Row {
    const r = db.prepare('SELECT * FROM recurring_templates WHERE id = ?').get(id) as Row | undefined;
    if (!r) throw refuse(404, 'not_found', 'Recurring template not found');
    return r;
  }
  const listTemplates = () => { requirePerm('read'); return (db.prepare('SELECT * FROM recurring_templates ORDER BY lower(name)').all() as Row[]).map(tDto); };
  const getTemplate = (id: string) => { requirePerm('read'); return tDto(requireTemplate(id)); };

  function validateTemplate(input: unknown, existing?: Row) {
    const t = ctx.validate(recurringInput, input);
    requirePerm(permFor(t.kind));
    if (db.prepare('SELECT 1 FROM recurring_templates WHERE lower(name) = lower(?) AND id <> ?').get(t.name, existing?.id ?? '')) throw refuse(409, 'duplicate_name', 'A recurring template with this name already exists.');
    if (t.endDate && t.endDate < t.startDate) throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'endDate', message: 'The end date cannot be before the start date' }]);
    const bad = checkSample(t.kind, t.payload, t.startDate);
    if (bad.length) throw refuse(422, 'validation_failed', 'The document this template would create is not valid', bad.map((i) => ({ path: i.path.startsWith('payload') ? i.path : `payload.${i.path}`, message: i.message })));
    return t;
  }
  function createTemplate(input: unknown) {
    const t = validateTemplate(input);
    return tx(() => {
      const id = randomUUID();
      db.prepare(`INSERT INTO recurring_templates(id, kind, name, frequency, start_date, next_date, end_date, mode, active, payload, occurrences, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,1,?,0,?,?,?)`)
        .run(id, t.kind, t.name, t.frequency, t.startDate, t.startDate, t.endDate ?? null, t.mode, JSON.stringify(t.payload), actor(), now(), now());
      log('recurring_templates', id, 'create', { kind: t.kind, name: t.name, frequency: t.frequency, startDate: t.startDate, mode: t.mode });
      return tDto(requireTemplate(id));
    });
  }
  function updateTemplate(id: string, input: unknown) {
    const cur = requireTemplate(id);
    const t = validateTemplate(input, cur);
    if (t.kind !== cur.kind) throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'kind', message: 'The kind of a template cannot change' }]);
    if (Number(cur.occurrences) > 0 && (t.frequency !== cur.frequency || t.startDate !== cur.start_date))
      throw refuse(409, 'template_in_use', 'This template has already created documents, so its start date and frequency are fixed. Pause it and create a new one.');
    return tx(() => {
      db.prepare('UPDATE recurring_templates SET name=?, frequency=?, start_date=?, next_date=?, end_date=?, mode=?, payload=?, last_error=NULL, updated_at=? WHERE id=?')
        .run(t.name, t.frequency, t.startDate, Number(cur.occurrences) > 0 ? cur.next_date : t.startDate, t.endDate ?? null, t.mode, JSON.stringify(t.payload), now(), id);
      log('recurring_templates', id, 'update', { name: t.name, frequency: t.frequency, mode: t.mode });
      return tDto(requireTemplate(id));
    });
  }
  function setTemplateActive(id: string, active: boolean) {
    const cur = requireTemplate(id);
    requirePerm(permFor(cur.kind));
    tx(() => { db.prepare('UPDATE recurring_templates SET active = ?, updated_at = ? WHERE id = ?').run(active ? 1 : 0, now(), id); log('recurring_templates', id, active ? 'resume' : 'pause', {}); });
    return tDto(requireTemplate(id));
  }
  function deleteTemplate(id: string) {
    const cur = requireTemplate(id);
    requirePerm(permFor(cur.kind));
    if (db.prepare('SELECT 1 FROM recurring_runs WHERE template_id = ?').get(id)) throw refuse(409, 'template_in_use', 'A template that has created documents cannot be deleted. Pause it instead.');
    tx(() => { db.prepare('DELETE FROM recurring_templates WHERE id = ?').run(id); log('recurring_templates', id, 'delete', { name: cur.name }); });
    return { deleted: true };
  }
  function listRuns(id: string) {
    requirePerm('read');
    requireTemplate(id);
    return (db.prepare('SELECT id, occurrence_date, doc_kind, doc_id, status, note, created_at FROM recurring_runs WHERE template_id = ? ORDER BY occurrence_date DESC').all(id) as Row[])
      .map((r) => ({ id: r.id as string, date: r.occurrence_date as string, docKind: r.doc_kind as string, docId: r.doc_id as string, status: r.status as string, note: r.note as string,
        docExists: db.prepare(`SELECT 1 FROM ${parentTable(r.doc_kind)} WHERE id = ?`).get(r.doc_id) !== undefined }));
  }

  /**
   * Creates what is due, oldest first, up to today. A template that cannot create an occurrence stops there and says why,
   * so no date is ever silently skipped; fix the cause and run again.
   */
  function runDue(only?: string) {
    const created: { templateId: string; name: string; date: string; docKind: string; docId: string; status: string; note: string }[] = [];
    const errors: { templateId: string; name: string; date: string; message: string }[] = [];
    // Running creates documents, so a person who can create none of them is refused up front, not only once there happens to be a template.
    try { requirePerm('sales.write'); } catch (e) { requirePerm('entries.write'); void e; }
    const rows = (only ? [requireTemplate(only)] : (db.prepare('SELECT * FROM recurring_templates WHERE active = 1 ORDER BY created_at').all() as Row[]));
    const ops = ctx.ops();
    for (const tpl of rows) {
      if (tpl.active !== 1) continue;
      requirePerm(permFor(tpl.kind));
      const payload = JSON.parse(tpl.payload) as Row;
      let n = Number(tpl.occurrences);
      for (let i = 0; i < MAX_PER_RUN; i++) {
        const occ = occurrenceDate(tpl.start_date, tpl.frequency, n);
        if (occ > today() || (tpl.end_date && occ > tpl.end_date)) break;
        if (db.prepare('SELECT 1 FROM recurring_runs WHERE template_id = ? AND occurrence_date = ?').get(tpl.id, occ)) { n++; continue; }
        try {
          const made = tx(() => {
            const input = inputFor(tpl.kind, payload, occ);
            const doc = tpl.kind === 'invoice' ? ops.createInvoiceDraft(input) : tpl.kind === 'bill' ? ops.createBillDraft(input) : ops.createDraft(input);
            let status = 'drafted';
            let note = '';
            if (tpl.mode === 'post') {
              try {
                tx(() => { if (tpl.kind === 'invoice') ops.postInvoice(doc.id); else if (tpl.kind === 'bill') ops.postBill(doc.id); else ops.postEntry(doc.id); });
                status = 'posted';
              } catch (e) { note = `Created as a draft because it could not be posted: ${e instanceof Error ? e.message : 'unknown reason'}`; }
            }
            db.prepare('INSERT INTO recurring_runs(id, template_id, occurrence_date, doc_kind, doc_id, status, note, created_at) VALUES (?,?,?,?,?,?,?,?)').run(randomUUID(), tpl.id, occ, tpl.kind, doc.id, status, note, now());
            db.prepare('UPDATE recurring_templates SET occurrences = ?, next_date = ?, last_error = NULL, updated_at = ? WHERE id = ?').run(n + 1, occurrenceDate(tpl.start_date, tpl.frequency, n + 1), now(), tpl.id);
            log('recurring_templates', tpl.id, 'run', { date: occ, docKind: tpl.kind, docId: doc.id, status });
            return { docId: doc.id, status, note };
          });
          created.push({ templateId: tpl.id, name: tpl.name, date: occ, docKind: tpl.kind, docId: made.docId, status: made.status, note: made.note });
          n++;
        } catch (e) {
          const message = e instanceof Error ? e.message : 'Unknown problem';
          db.prepare('UPDATE recurring_templates SET last_error = ?, updated_at = ? WHERE id = ?').run(`${occ}: ${message}`, now(), tpl.id);
          errors.push({ templateId: tpl.id, name: tpl.name, date: occ, message });
          break;
        }
      }
    }
    return { created, errors };
  }

  // ================================================================= health checks
  function addChecks(add: (id: string, name: string, ok: boolean, detail: string) => void) {
    let bad = 0;
    let count = 0;
    for (const { id } of db.prepare('SELECT id FROM attachments').all() as Row[]) { // one at a time, so a big file never piles up in memory
      const r = db.prepare('SELECT size, sha256, data FROM attachments WHERE id = ?').get(id) as Row;
      count++;
      const b = Buffer.from(r.data as Buffer);
      if (b.length !== Number(r.size) || createHash('sha256').update(b).digest('hex') !== r.sha256) bad++;
    }
    add('attachments_intact', 'Attached files are unchanged', bad === 0, bad === 0 ? `${count} attached file(s) match their stored fingerprint.` : `${bad} attached file(s) no longer match what was stored.`);
    const lost = db.prepare("SELECT COUNT(*) AS n FROM recurring_runs r WHERE r.status = 'posted' AND NOT EXISTS (SELECT 1 FROM journal_entries WHERE r.doc_kind = 'journal_entry' AND id = r.doc_id UNION ALL SELECT 1 FROM invoices WHERE r.doc_kind = 'invoice' AND id = r.doc_id UNION ALL SELECT 1 FROM bills WHERE r.doc_kind = 'bill' AND id = r.doc_id)").get() as Row;
    const off = (db.prepare('SELECT id, start_date, frequency, occurrences, next_date FROM recurring_templates').all() as Row[]).filter((t) => occurrenceDate(t.start_date, t.frequency, Number(t.occurrences)) !== t.next_date);
    const counts = (db.prepare('SELECT t.id, t.occurrences, (SELECT COUNT(*) FROM recurring_runs WHERE template_id = t.id) AS n FROM recurring_templates t').all() as Row[]).filter((t) => Number(t.occurrences) !== Number(t.n));
    const ok = Number(lost.n) === 0 && off.length === 0 && counts.length === 0;
    add('recurring_consistent', 'Recurring templates agree with what they created', ok, ok ? 'Every template\'s next date and count match its record of created documents.' : `${lost.n} posted document(s) are missing, ${off.length} template(s) have a wrong next date, ${counts.length} have a wrong count.`);
  }

  return {
    api: {
      addAttachment, listAttachments, readAttachment, deleteAttachment, attachmentDeleteProblem,
      listRecurring: listTemplates, getRecurring: getTemplate, createRecurring: createTemplate, updateRecurring: updateTemplate,
      pauseRecurring: (id: string) => setTemplateActive(id, false), resumeRecurring: (id: string) => setTemplateActive(id, true),
      deleteRecurring: deleteTemplate, listRecurringRuns: listRuns, runRecurring: (id?: string) => runDue(id),
    },
    addChecks,
  };
}
export type { RecurringInput };
