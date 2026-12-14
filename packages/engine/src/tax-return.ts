// A tax return file's own work (PLAN.md MI-68): the return, its filers, the companies linked to it and the facts it rests on.
// Every change is recorded in the audit trail, needs the owner's right to manage settings, and is refused in a file that is books.
import { randomUUID } from 'node:crypto';
import type { ZodType } from 'zod';
import { ApiError } from './errors.ts';
import { factProblem } from './tax-calc/facts.ts';
import { confirmFactsInput, hasSpouse, filerInput, filingStatusInput, linkCompanyInput, removeFactInput, setFactInput, unlinkCompanyInput } from '../../shared/src/index.ts';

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
      return listFacts();
    });
  }

  function removeFact(input: unknown) {
    requirePerm('settings.manage'); needReturn();
    const { key } = validate(removeFactInput, input);
    const before = db.prepare('SELECT value FROM tax_facts WHERE key = ?').get(key) as Row | undefined;
    if (!before) throw new ApiError(404, 'not_found', 'That fact is not on this return.');
    return tx(() => { db.prepare('DELETE FROM tax_facts WHERE key = ?').run(key); log('tax_facts', key, 'remove', { key, value: before.value }); return listFacts(); });
  }

  /**
   * Values read from a document, stored as proposals: not confirmed, so the calculation ignores them until a person confirms each one. The reader
   * numbers from zero; here the numbers continue after the ones already on the return, so a second W-2 becomes w2.1. A file already read in (same
   * fingerprint) is refused. A single-valued key that already holds a different value is left alone and said so.
   */
  function recordDocument(input: { filename: string; sha256: string; kind: 'w2' | '1098'; facts: { key: string; value: string; source: string }[]; warnings: string[] }) {
    requirePerm('settings.manage'); needReturn();
    if (db.prepare('SELECT 1 FROM tax_documents WHERE sha256 = ?').get(input.sha256)) throw new ApiError(409, 'already_read', 'This exact file was already read into this return.');
    const family = (key: string) => (/^(1098|mortgage)\./.test(key) ? '1098' : key.split('.')[0]);
    const taken = new Map<string, number>();
    for (const r of db.prepare("SELECT key FROM tax_facts WHERE key GLOB 'w2.[0-9]*' OR key GLOB '1098.[0-9]*' OR key GLOB 'mortgage.[0-9]*'").all() as Row[]) {
      const m = /^(w2|1098|mortgage)\.(\d+)\./.exec(String(r.key));
      if (m) taken.set(family(String(r.key)), Math.max(taken.get(family(String(r.key))) ?? -1, Number(m[2])));
    }
    const warnings = [...input.warnings];
    const stored: string[] = [];
    return tx(() => {
      const at = now(), by = actor();
      for (const f of input.facts) {
        const m = /^(w2|1098|mortgage)\.(\d+)\.(.+)$/.exec(f.key);
        const key = m ? `${m[1]}.${Number(m[2]) + (taken.get(family(f.key)) ?? -1) + 1}.${m[3]}` : f.key;
        const problem = factProblem(key, f.value);
        if (problem) { warnings.push(`${key}: not stored (${problem})`); continue; }
        const have = db.prepare('SELECT value FROM tax_facts WHERE key = ?').get(key) as Row | undefined;
        if (have) { if (have.value !== f.value) warnings.push(`${key}: the return already holds ${have.value}; the document says ${f.value}, which was not stored`); continue; }
        db.prepare("INSERT INTO tax_facts(key, value, origin, confirmed, source, note, set_by, set_at) VALUES (?,?, 'extracted', 0, ?, '', ?, ?)").run(key, f.value, f.source.slice(0, 300), by, at);
        stored.push(key);
      }
      db.prepare('INSERT INTO tax_documents(id, filename, sha256, kind, facts, imported_at, imported_by) VALUES (?,?,?,?,?,?,?)').run(randomUUID(), input.filename.slice(0, 200), input.sha256, input.kind, stored.length, at, by);
      log('tax_documents', input.sha256.slice(0, 12), 'read', { filename: input.filename, kind: input.kind, keys: stored });
      return { stored, warnings, facts: listFacts() };
    });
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
    return (db.prepare('SELECT d.filename, d.kind, d.facts, d.imported_at, COALESCE(u.name, d.imported_by) AS by FROM tax_documents d LEFT JOIN users u ON u.id = d.imported_by ORDER BY d.imported_at, d.filename').all() as Row[])
      .map((d) => ({ filename: d.filename as string, kind: d.kind as string, facts: Number(d.facts), importedAt: d.imported_at as string, importedBy: d.by as string }));
  }

  return { read, start, setFilingStatus, recordDocument, requireDocumentAccess, confirmFacts, listDocuments, setFiler, removeSpouse, linkCompany, unlinkCompany, listFacts, setFact, removeFact, isReturn };
}
