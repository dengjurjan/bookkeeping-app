// A tax return file's own work (PLAN.md MI-68): the return, its filers, the companies linked to it and the facts it rests on.
// Every change is recorded in the audit trail, needs the owner's right to manage settings, and is refused in a file that is books.
import { randomUUID } from 'node:crypto';
import type { ZodType } from 'zod';
import { ApiError } from './errors.ts';
import { factProblem } from './tax-calc/facts.ts';
import { STATES, stateBlockerText } from './tax-calc/states.ts';
import { setAsideBlockerInput, confirmFactsInput, hasSpouse, filerInput, filingStatusInput, linkCompanyInput, removeFactInput, setFactInput, unlinkCompanyInput } from '../../shared/src/index.ts';

type Row = Record<string, any>;
type Db = { prepare(sql: string): { all(...a: any[]): unknown[]; get(...a: any[]): unknown; run(...a: any[]): unknown } };

export function createTaxReturn(ctx: {
  db: Db; tx: <T>(fn: () => T) => T; log: (table: string, id: string, action: string, detail: unknown) => void;
  requirePerm: (p: 'read' | 'settings.manage') => void; now: () => string; actor: () => string;
  validate: <T>(schema: ZodType<T>, input: unknown) => T;
}) {
  const { db, tx, log, requirePerm, now, actor, validate } = ctx;
  const isReturn = () => (db.prepare('SELECT kind FROM company_settings WHERE id = 1').get() as Row | undefined)?.kind === 'return';
  const needReturn = () => { if (!isReturn()) throw new ApiError(409, 'not_a_return', 'This is a company file, not a tax return.'); };

  function read() {
    requirePerm('read');
    if (!isReturn()) return { isReturn: false as const };
    const r = db.prepare('SELECT tax_year, filing_status FROM tax_returns WHERE id = 1').get() as Row;
    const filers = (db.prepare("SELECT id, role, name FROM tax_filers ORDER BY CASE role WHEN 'taxpayer' THEN 0 ELSE 1 END").all() as Row[]).map((f) => ({ id: f.id as string, role: f.role as 'taxpayer' | 'spouse', name: f.name as string }));
    const links = (db.prepare('SELECT l.company_file, l.linked_at, f.id AS filer_id, f.role, f.name FROM tax_links l JOIN tax_filers f ON f.id = l.filer_id ORDER BY l.company_file').all() as Row[])
      .map((l) => ({ file: l.company_file as string, filerId: l.filer_id as string, filerRole: l.role as 'taxpayer' | 'spouse', filerName: l.name as string, linkedAt: l.linked_at as string }));
    return { isReturn: true as const, taxYear: Number(r.tax_year), filingStatus: (r.filing_status ?? null) as string | null, filers, links, facts: Number((db.prepare('SELECT COUNT(*) AS n FROM tax_facts').get() as Row).n) };
  }

  /** Called once when a return file is made: the return itself and its taxpayer. */
  function start(taxYear: number, taxpayer: string) {
    tx(() => {
      db.prepare('INSERT INTO tax_returns(id, tax_year, filing_status, created_at) VALUES (1, ?, NULL, ?)').run(taxYear, now());
      db.prepare("INSERT INTO tax_filers(id, role, name, created_at) VALUES (?, 'taxpayer', ?, ?)").run(randomUUID(), taxpayer, now());
      log('tax_returns', '1', 'create', { taxYear, taxpayer });
    });
  }

  function setFilingStatus(input: unknown) {
    requirePerm('settings.manage'); needReturn();
    const { filingStatus } = validate(filingStatusInput, input);
    const before = (db.prepare('SELECT filing_status FROM tax_returns WHERE id = 1').get() as Row).filing_status;
    if (!hasSpouse(filingStatus) && db.prepare("SELECT 1 FROM tax_filers WHERE role = 'spouse'").get())
      throw new ApiError(409, 'spouse_named', 'A spouse is named on this return. Remove the spouse first, then choose this status.');
    return tx(() => {
      db.prepare('UPDATE tax_returns SET filing_status = ? WHERE id = 1').run(filingStatus);
      log('tax_returns', '1', 'set_filing_status', { before, after: filingStatus });
      return read();
    });
  }

  /** Names the taxpayer, or adds or renames the spouse (only on a married return). */
  function setFiler(input: unknown) {
    requirePerm('settings.manage'); needReturn();
    const f = validate(filerInput, input);
    const have = db.prepare('SELECT id, name FROM tax_filers WHERE role = ?').get(f.role) as Row | undefined;
    if (f.role === 'spouse' && !have) {
      const st = (db.prepare('SELECT filing_status FROM tax_returns WHERE id = 1').get() as Row).filing_status;
      if (!hasSpouse(st)) throw new ApiError(409, 'no_spouse_on_this_status', 'A spouse is named only on a married return. Choose "Married filing jointly" or "Married filing separately" first.');
    }
    return tx(() => {
      if (have) { db.prepare('UPDATE tax_filers SET name = ? WHERE id = ?').run(f.name, have.id); log('tax_filers', have.id as string, 'rename', { role: f.role, before: have.name, after: f.name }); }
      else { const id = randomUUID(); db.prepare('INSERT INTO tax_filers(id, role, name, created_at) VALUES (?,?,?,?)').run(id, f.role, f.name, now()); log('tax_filers', id, 'add', { role: f.role, name: f.name }); }
      return read();
    });
  }

  function removeSpouse() {
    requirePerm('settings.manage'); needReturn();
    const sp = db.prepare("SELECT id, name FROM tax_filers WHERE role = 'spouse'").get() as Row | undefined;
    if (!sp) return read();
    const n = Number((db.prepare('SELECT COUNT(*) AS n FROM tax_links WHERE filer_id = ?').get(sp.id) as Row).n);
    if (n > 0) throw new ApiError(409, 'filer_has_companies', `${n} linked compan${n === 1 ? 'y belongs' : 'ies belong'} to ${sp.name}. Unlink ${n === 1 ? 'it' : 'them'} first.`);
    return tx(() => { db.prepare('DELETE FROM tax_filers WHERE id = ?').run(sp.id); log('tax_filers', sp.id as string, 'remove', { role: 'spouse', name: sp.name }); return read(); });
  }

  function linkCompany(input: unknown) {
    requirePerm('settings.manage'); needReturn();
    const l = validate(linkCompanyInput, input);
    const filer = db.prepare('SELECT id, name FROM tax_filers WHERE role = ?').get(l.role) as Row | undefined;
    if (!filer) throw new ApiError(409, 'no_such_filer', `This return has no ${l.role} yet.`);
    if (db.prepare('SELECT 1 FROM tax_links WHERE company_file = ?').get(l.file)) throw new ApiError(409, 'already_linked', 'That company is already linked to this return.');
    return tx(() => {
      db.prepare('INSERT INTO tax_links(company_file, filer_id, linked_at, linked_by) VALUES (?,?,?,?)').run(l.file, filer.id, now(), actor());
      log('tax_links', l.file, 'link', { file: l.file, filer: filer.name, role: l.role });
      return read();
    });
  }

  function unlinkCompany(input: unknown) {
    requirePerm('settings.manage'); needReturn();
    const { file } = validate(unlinkCompanyInput, input);
    if (!db.prepare('SELECT 1 FROM tax_links WHERE company_file = ?').get(file)) throw new ApiError(404, 'not_linked', 'That company is not linked to this return.');
    return tx(() => { db.prepare('DELETE FROM tax_links WHERE company_file = ?').run(file); log('tax_links', file, 'unlink', { file }); return read(); });
  }

  function listFacts() {
    requirePerm('read');
    needReturn();
    return (db.prepare('SELECT f.key, f.value, f.origin, f.confirmed, f.source, f.note, f.set_at, COALESCE(u.name, f.set_by) AS set_by FROM tax_facts f LEFT JOIN users u ON u.id = f.set_by ORDER BY f.key').all() as Row[])
      .map((f) => ({ key: f.key as string, value: f.value as string, origin: f.origin as 'extracted' | 'user', confirmed: Number(f.confirmed) === 1, source: f.source as string, note: f.note as string, setAt: f.set_at as string, setBy: f.set_by as string }));
  }

  /** A value a person types: confirmed by definition, with where it came from stated as them. */
  function setFact(input: unknown) {
    requirePerm('settings.manage'); needReturn();
    const f = validate(setFactInput, input);
    const problem = factProblem(f.key, f.value);
    if (problem) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'value', message: problem }]);
    const before = db.prepare('SELECT value FROM tax_facts WHERE key = ?').get(f.key) as Row | undefined;
    return tx(() => {
      db.prepare(`INSERT INTO tax_facts(key, value, origin, confirmed, source, note, set_by, set_at) VALUES (?,?, 'user', 1, 'typed in by a person', ?, ?, ?)
                  ON CONFLICT(key) DO UPDATE SET value = excluded.value, origin = 'user', confirmed = 1, source = 'typed in by a person', note = excluded.note, set_by = excluded.set_by, set_at = excluded.set_at`)
        .run(f.key, f.value, f.note, actor(), now());
      log('tax_facts', f.key, before ? 'change' : 'set', { key: f.key, before: before?.value ?? null, after: f.value, note: f.note });
      if (f.key === 'taxpayer.state') followState(f.value);
      return listFacts();
    });
  }

  function removeFact(input: unknown) {
    requirePerm('settings.manage'); needReturn();
    const { key } = validate(removeFactInput, input);
    const before = db.prepare('SELECT value FROM tax_facts WHERE key = ?').get(key) as Row | undefined;
    if (!before) throw new ApiError(404, 'not_found', 'That fact is not on this return.');
    return tx(() => { db.prepare('DELETE FROM tax_facts WHERE key = ?').run(key); log('tax_facts', key, 'remove', { key, value: before.value }); if (key === 'taxpayer.state') followState(null); return listFacts(); });
  }

  /** The family a numbered key belongs to: a mortgage's keys come under 1098. Keys outside these families are single-valued. */
  const FAMILY = /^(w2|1098|mortgage|int|div|r|b|donation)\.(\d+)\.(.+)$/;
  const familyOf = (prefix: string) => (prefix === 'mortgage' ? '1098' : prefix);

  /**
   * Values read from a document, stored as proposals: not confirmed, so the calculation ignores them until a person confirms each one. The reader
   * numbers from zero; here the numbers continue after the ones already on the return, so a second W-2 becomes w2.1. A file already read in (same
   * fingerprint) is refused. A single-valued key that already holds a different value is left alone and said so. Blockers the reader found are recorded
   * with the document; what the reading said (warnings, failed checks) is kept with it so the review step can show it later.
   */
  function recordDocument(input: { filename: string; sha256: string; kind: string; readBy?: 'text' | 'scan'; facts: { key: string; value: string; source: string }[]; warnings: string[]; blockers?: { kind: 'form' | 'amount' | 'state'; form: string; detail: string; source: string }[] }) {
    requirePerm('settings.manage'); needReturn();
    if (db.prepare('SELECT 1 FROM tax_documents WHERE sha256 = ?').get(input.sha256)) throw new ApiError(409, 'already_read', 'This exact file was already read into this return.');
    const taken = new Map<string, number>();
    const groups = new Map<string, Map<string, string>>(); // "int.2" -> box values already on the return, to spot the same form read twice
    for (const r of db.prepare('SELECT key, value FROM tax_facts').all() as Row[]) {
      const m = FAMILY.exec(String(r.key));
      if (!m) continue;
      const fam = familyOf(m[1]);
      taken.set(fam, Math.max(taken.get(fam) ?? -1, Number(m[2])));
      if (/^(int|div|r)$/.test(m[1]) && /^box/.test(m[3])) { const g = `${m[1]}.${m[2]}`; (groups.get(g) ?? groups.set(g, new Map()).get(g)!).set(m[3], String(r.value)); }
    }
    const warnings = [...input.warnings];
    const stored: string[] = [];
    const placed = new Map<string, Map<string, string>>();
    return tx(() => {
      const at = now(), by = actor();
      for (const f of input.facts) {
        const m = FAMILY.exec(f.key);
        const key = m ? `${m[1]}.${Number(m[2]) + (taken.get(familyOf(m[1])) ?? -1) + 1}.${m[3]}` : f.key;
        const problem = factProblem(key, f.value);
        if (problem) { warnings.push(`${key}: not stored (${problem})`); continue; }
        const have = db.prepare('SELECT value FROM tax_facts WHERE key = ?').get(key) as Row | undefined;
        if (have) { if (have.value !== f.value) warnings.push(`${key}: the return already holds ${have.value}; the document says ${f.value}, which was not stored`); continue; }
        db.prepare("INSERT INTO tax_facts(key, value, origin, confirmed, source, note, set_by, set_at) VALUES (?,?, 'extracted', 0, ?, '', ?, ?)").run(key, f.value, f.source.slice(0, 300), by, at);
        stored.push(key);
        const mm = FAMILY.exec(key);
        if (mm && /^(int|div|r)$/.test(mm[1]) && /^box/.test(mm[3])) { const g = `${mm[1]}.${mm[2]}`; (placed.get(g) ?? placed.set(g, new Map()).get(g)!).set(mm[3], f.value); }
      }
      // the same form can arrive twice (alone and inside a broker's statement): say so, and let the person remove one
      for (const [g, boxes] of placed) {
        const sig = [...boxes].map(([k, v]) => `${k}=${Number(v)}`).sort().join(',');
        for (const [og, ob] of groups) {
          if (og.split('.')[0] !== g.split('.')[0]) continue;
          if ([...ob].map(([k, v]) => `${k}=${Number(v)}`).sort().join(',') === sig) { warnings.push(`${g}: shows the same amounts as ${og}, which was already on the return. If this is another copy of the same form, remove one of them so the income is not counted twice.`); break; }
        }
      }
      const blocked: string[] = [];
      for (const b of input.blockers ?? []) {
        if (db.prepare('SELECT 1 FROM tax_blockers WHERE form = ? AND detail = ? AND source = ?').get(b.form.slice(0, 80), b.detail.slice(0, 400), b.source.slice(0, 300))) continue;
        const id = randomUUID();
        db.prepare('INSERT INTO tax_blockers(id, kind, form, detail, source, recorded_at, recorded_by) VALUES (?,?,?,?,?,?,?)').run(id, b.kind, b.form.slice(0, 80), b.detail.slice(0, 400), b.source.slice(0, 300), at, by);
        log('tax_blockers', id, 'record', { form: b.form, source: b.source });
        blocked.push(id);
      }
      const notes = warnings.join('\n').slice(0, 4000);
      db.prepare('INSERT INTO tax_documents(id, filename, sha256, kind, facts, imported_at, imported_by, read_by, notes) VALUES (?,?,?,?,?,?,?,?,?)').run(randomUUID(), input.filename.slice(0, 200), input.sha256, input.kind, stored.length, at, by, input.readBy ?? 'text', notes);
      log('tax_documents', input.sha256.slice(0, 12), 'read', { filename: input.filename, kind: input.kind, keys: stored, blockers: blocked.length });
      return { stored, warnings, blockers: blocked.length, facts: listFacts() };
    });
  }

  function listBlockers() {
    requirePerm('read'); needReturn();
    return (db.prepare(`SELECT b.id, b.kind, b.form, b.detail, b.source, b.recorded_at, b.closed_at, b.closed_how, b.closed_reason, COALESCE(u.name, b.closed_by) AS closed_by
        FROM tax_blockers b LEFT JOIN users u ON u.id = b.closed_by ORDER BY b.recorded_at, b.form, b.id`).all() as Row[])
      .map((b) => ({ id: b.id as string, kind: b.kind as 'form' | 'amount' | 'state', form: b.form as string, detail: b.detail as string, source: b.source as string, recordedAt: b.recorded_at as string,
        open: b.closed_at === null, closedAt: (b.closed_at ?? null) as string | null, closedHow: (b.closed_how ?? null) as 'set_aside' | 'withdrawn' | null, closedReason: (b.closed_reason ?? null) as string | null, closedBy: (b.closed_by ?? null) as string | null }));
  }

  /** A person sets a blocker aside, with the reason in their own words. It stays on record and in every report; it is never deleted. */
  function setAsideBlocker(input: unknown) {
    requirePerm('settings.manage'); needReturn();
    const { id, reason } = validate(setAsideBlockerInput, input);
    const row = db.prepare('SELECT form, closed_at FROM tax_blockers WHERE id = ?').get(id) as Row | undefined;
    if (!row) throw new ApiError(404, 'not_found', 'That blocker is not on this return.');
    if (row.closed_at) throw new ApiError(409, 'already_closed', 'That blocker was already set aside.');
    return tx(() => {
      db.prepare("UPDATE tax_blockers SET closed_at = ?, closed_by = ?, closed_how = 'set_aside', closed_reason = ? WHERE id = ?").run(now(), actor(), reason.trim(), id);
      log('tax_blockers', id, 'set_aside', { form: row.form, reason: reason.trim() });
      return listBlockers();
    });
  }

  /** The state blocker follows the residence state: a new answer withdraws the old state's open blocker and records the new one. */
  function followState(code: string | null) {
    const open = db.prepare("SELECT id, form FROM tax_blockers WHERE kind = 'state' AND closed_at IS NULL").all() as Row[];
    const want = code && STATES[code] ? stateBlockerText(code) : null;
    for (const o of open) {
      if (want && o.form === want.form) continue;
      db.prepare("UPDATE tax_blockers SET closed_at = ?, closed_by = ?, closed_how = 'withdrawn', closed_reason = ? WHERE id = ?").run(now(), actor(), code ? 'the residence state was changed' : 'the residence state was removed', o.id);
      log('tax_blockers', o.id as string, 'withdraw', { form: o.form });
    }
    if (want && !open.some((o) => o.form === want.form)) {
      const id = randomUUID();
      db.prepare("INSERT INTO tax_blockers(id, kind, form, detail, source, recorded_at, recorded_by) VALUES (?, 'state', ?, ?, ?, ?, ?)").run(id, want.form, want.detail, `taxpayer.state set ${now()} #${id.slice(0, 8)}`, now(), actor());
      log('tax_blockers', id, 'record', { form: want.form });
    }
  }

  /** A person confirms values read from documents; each is then used by the calculation. A value they typed is confirmed already. */
  function confirmFacts(input: unknown) {
    requirePerm('settings.manage'); needReturn();
    const { keys } = validate(confirmFactsInput, input);
    return tx(() => {
      const done: string[] = [];
      for (const key of keys) {
        const row = db.prepare('SELECT confirmed FROM tax_facts WHERE key = ?').get(key) as Row | undefined;
        if (!row) throw new ApiError(404, 'not_found', `${key} is not on this return.`);
        if (Number(row.confirmed) === 1) continue;
        db.prepare('UPDATE tax_facts SET confirmed = 1, set_by = ?, set_at = ? WHERE key = ?').run(actor(), now(), key);
        done.push(key);
      }
      if (done.length) log('tax_facts', done.length === 1 ? done[0] : `${done.length} facts`, 'confirm', { keys: done });
      return listFacts();
    });
  }

  /** Refuses, before anything is read, someone who may not change the return or a file that is not a return. */
  function requireDocumentAccess() { requirePerm('settings.manage'); needReturn(); }

  function listDocuments() {
    requirePerm('read'); needReturn();
    return (db.prepare('SELECT d.filename, d.kind, d.facts, d.imported_at, d.read_by, d.notes, COALESCE(u.name, d.imported_by) AS by FROM tax_documents d LEFT JOIN users u ON u.id = d.imported_by ORDER BY d.imported_at, d.filename').all() as Row[])
      .map((d) => ({ filename: d.filename as string, kind: d.kind as string, facts: Number(d.facts), importedAt: d.imported_at as string, importedBy: d.by as string, readBy: d.read_by as 'text' | 'scan', notes: (d.notes as string) ? (d.notes as string).split('\n') : [] }));
  }

  return { read, start, setFilingStatus, recordDocument, listBlockers, setAsideBlocker, requireDocumentAccess, confirmFacts, listDocuments, setFiler, removeSpouse, linkCompany, unlinkCompany, listFacts, setFact, removeFact, isReturn };
}
