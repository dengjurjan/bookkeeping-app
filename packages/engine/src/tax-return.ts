// A tax return file's own work (PLAN.md MI-68): the return, its filers, the companies linked to it and the facts it rests on.
// Every change is recorded in the audit trail, needs the owner's right to manage settings, and is refused in a file that is books.
import { randomUUID } from 'node:crypto';
import type { ZodType } from 'zod';
import { ApiError } from './errors.ts';
import { factProblem } from './tax-calc/facts.ts';
import { hasSpouse, filerInput, filingStatusInput, linkCompanyInput, removeFactInput, setFactInput, unlinkCompanyInput } from '../../shared/src/index.ts';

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

  return { read, start, setFilingStatus, setFiler, removeSpouse, linkCompany, unlinkCompany, listFacts, setFact, removeFact, isReturn };
}
