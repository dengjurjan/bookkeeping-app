// A tax return file's screen (PLAN.md MI-68): who is on the return, which companies feed it, what they add up to, and the facts it rests on.
// The engine does the sums and the rules; this lays them out. Linked companies are read as someone signed in to THAT company (see TaxYear.tsx).
import { Fragment, useCallback, useEffect, useState } from 'react';
import { FILING_STATUSES, hasSpouse, parseAmount, toCanonical } from '@shared';
import { api, savedSignIns, type CompanyFile, type Issue, ApiFailure, type TaxYearReport } from './api.ts';
import { Combobox } from './Combobox.tsx';
import { Field } from './Field.tsx';
import { FitCard } from './FitCard.tsx';
import { Err, type Fmt } from './Sales.tsx';
import { toast } from './Toast.tsx';
import { useCan } from './Auth.tsx';

type Filer = { id: string; role: 'taxpayer' | 'spouse'; name: string };
type Link = { file: string; filerId: string; filerRole: 'taxpayer' | 'spouse'; filerName: string; linkedAt: string };
type Ret = { isReturn: true; taxYear: number; filingStatus: string | null; filers: Filer[]; links: Link[]; facts: number };
type Fact = { key: string; value: string; origin: string; confirmed: boolean; source: string; note: string; setAt: string; setBy: string };
type LinkRead = Link & { name: string | null; status: 'ok' | 'sign_in_needed' | 'not_allowed' | 'not_open'; report?: TaxYearReport };
type Calc = {
  taxYear: number; layoutNote?: string; params: { ok: boolean; verified: boolean; provisional: string | null; unverified: string[]; text: string }; notModeled: string[]; incomplete: string[]; notUsed: string[]; error: string | null;
  lines: { key: string; value: string; how: string }[]; rows: { section: string; line: string; label: string; value: string | null; how: string; status: string }[]; warnings: string[];
};
type ReturnReport = { taxYear: number; filingStatus: string | null; filers: Filer[]; links: LinkRead[]; calculation: Calc; unconfirmed: number };
type Doc = { filename: string; kind: string; facts: number; importedAt: string; importedBy: string };
type Imported = { name: string; read: boolean; stored: string[]; warnings: string[]; failed?: string };
const fileBase64 = (f: File) => new Promise<string>((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result).split(',')[1] ?? ''); r.onerror = () => reject(new Error('Could not read the file')); r.readAsDataURL(f); });
const KIND_NAME: Record<string, string> = { w2: 'W-2', '1098': 'Form 1098' };

export function TaxReturnScreen({ fmt }: { fmt: Fmt }) {
  const w = useCan()('settings.manage');
  const [ret, setRet] = useState<Ret | null>(null);
  const [facts, setFacts] = useState<Fact[]>([]);
  const [read, setRead] = useState<ReturnReport | null>(null);
  const [files, setFiles] = useState<CompanyFile[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [spouse, setSpouse] = useState('');
  const [linkFile, setLinkFile] = useState('');
  const [linkRole, setLinkRole] = useState<'taxpayer' | 'spouse'>('taxpayer');
  const [fact, setFact] = useState({ key: '', value: '', note: '' });
  const [docs, setDocs] = useState<Doc[]>([]);
  const [imported, setImported] = useState<Imported[]>([]);
  const [busy, setBusy] = useState(false);
  const iss = (p: string) => issues.find((i) => i.path === p)?.message;
  const fail = (e: unknown) => { if (e instanceof ApiFailure) { setError(e.message); setIssues(e.issues); } else setError('Unexpected error'); };

  const load = useCallback(async () => {
    try {
      const r = await api<Ret>('GET', '/api/tax-return');
      setRet(r);
      setFacts(await api<Fact[]>('GET', '/api/tax-return/facts'));
      setDocs(await api<Doc[]>('GET', '/api/tax-return/documents'));
      setFiles(await api<CompanyFile[]>('GET', '/api/company/files').catch(() => []));
      setRead(await api<ReturnReport>('POST', '/api/tax/return-report', { signIns: savedSignIns() }));
    } catch (e) { fail(e); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  /** Files picked from the computer, one after another: each is read on the engine and its values come back as proposals to confirm. */
  const pick = async (list: FileList | null) => {
    if (!list?.length) return;
    setBusy(true); setError(null); setIssues([]);
    const out: Imported[] = [];
    for (const f of Array.from(list)) {
      try {
        const r = await api<{ read: boolean; stored: string[]; warnings: string[] }>('POST', '/api/tax-return/documents', { filename: f.name, contentBase64: await fileBase64(f) });
        out.push({ name: f.name, read: r.read, stored: r.stored, warnings: r.warnings });
      } catch (e) { out.push({ name: f.name, read: false, stored: [], warnings: [], failed: e instanceof ApiFailure ? e.message : 'Unexpected error' }); }
    }
    setImported(out); setBusy(false); await load();
  };
  const act = async (fn: () => Promise<unknown>, ok?: string) => { setError(null); setIssues([]); try { await fn(); if (ok) toast(ok); await load(); } catch (e) { fail(e); } };

  if (!ret) return <><Err msg={error} /><span className="muted">Loading…</span></>;
  const married = hasSpouse(ret.filingStatus);
  const taxpayer = ret.filers.find((f) => f.role === 'taxpayer')!;
  const spouseFiler = ret.filers.find((f) => f.role === 'spouse');
  const linkable = files.filter((f) => f.kind === 'books' && !ret.links.some((l) => l.file === f.file));
  const okLinks = (read?.links ?? []).filter((l) => l.status === 'ok' && l.report);
  const currencies = new Set(okLinks.map((l) => l.report!.company.currency));
  const sum = (xs: string[]) => toCanonical(xs.reduce((t, x) => t + parseAmount(x), 0n));

  return (
    <FitCard>
      <div className="row"><b>Tax return {ret.taxYear}</b><span className="spacer" /></div>
      <Err msg={error} />
      <div className="scrolltable">
        <h3 className="setsection" style={{ marginTop: 6 }}>Who is on the return</h3>
        <div className="grid2">
          <div><label className="f">Filing status</label>
            <Combobox value={ret.filingStatus ?? ''} disabled={!w} onChange={(v) => act(() => api('PUT', '/api/tax-return/filing-status', { filingStatus: v }), 'Filing status saved.')}
              options={[{ value: '', label: 'Not chosen yet', disabled: true }, ...FILING_STATUSES.map((s) => ({ value: s.key, label: s.label }))]} />
            {iss('filingStatus') && <div role="alert" style={{ color: 'var(--bad)', fontSize: 12 }}>{iss('filingStatus')}</div>}</div>
          <div><label className="f">Taxpayer</label>
            <Field bare error={iss('name')}><input defaultValue={taxpayer.name} key={taxpayer.name} disabled={!w} style={{ width: '100%' }}
              onBlur={(e) => { const v = e.target.value.trim(); if (v && v !== taxpayer.name) void act(() => api('PUT', '/api/tax-return/filer', { role: 'taxpayer', name: v }), 'Saved.'); }} /></Field></div>
          {married && (
            <div><label className="f">Spouse</label>
              {spouseFiler
                ? <div className="row"><input defaultValue={spouseFiler.name} key={spouseFiler.name} disabled={!w} style={{ flex: 1 }}
                    onBlur={(e) => { const v = e.target.value.trim(); if (v && v !== spouseFiler.name) void act(() => api('PUT', '/api/tax-return/filer', { role: 'spouse', name: v }), 'Saved.'); }} />
                    <button type="button" data-icon="trash" className="btn danger" disabled={!w} title="Remove the spouse (not possible while a company is linked to them)" aria-label="Remove the spouse"
                      onClick={() => act(() => api('DELETE', '/api/tax-return/spouse'))}>Remove</button></div>
                : <div className="row"><input placeholder="Spouse's name" value={spouse} disabled={!w} style={{ flex: 1 }} onChange={(e) => setSpouse(e.target.value)} />
                    <button type="button" className="btn" disabled={!w || !spouse.trim()} onClick={() => act(async () => { await api('PUT', '/api/tax-return/filer', { role: 'spouse', name: spouse }); setSpouse(''); })}>Add spouse</button></div>}
            </div>)}
        </div>

        <h3 className="setsection">Companies that feed this return</h3>
        <p className="muted" style={{ marginTop: 0 }}>Each linked company is read for tax year {ret.taxYear} only when it is open and you are signed in to it in this window. Each is tagged with whose it is.</p>
        <table>
          <thead><tr><th>Company</th><th>Belongs to</th><th>Read</th><th /></tr></thead>
          <tbody>
            {(read?.links ?? ret.links.map((l) => ({ ...l, name: null, status: 'not_open' as const }))).map((l) => (
              <tr key={l.file}><td>{l.name ?? l.file}</td><td>{l.filerName} <span className="muted">({l.filerRole})</span></td>
                <td>{l.status === 'ok' ? <span className="chip posted">read</span>
                  : l.status === 'sign_in_needed' ? <span className="chip draft" title="Switch to this company and sign in, then come back">sign in to include</span>
                  : l.status === 'not_allowed' ? <span className="chip rev">not allowed</span> : <span className="chip draft" title="Open this company from the company list">not open</span>}</td>
                <td><button type="button" data-icon="x" className="btn" disabled={!w} aria-label={`Unlink ${l.name ?? l.file}`} title="Stop using this company for the return" onClick={() => act(() => api('POST', '/api/tax-return/links/remove', { file: l.file }))}>Unlink</button></td></tr>))}
            {ret.links.length === 0 && <tr><td colSpan={4} className="muted">No company is linked yet.</td></tr>}
          </tbody>
        </table>
        {w && (
          <div className="row" style={{ marginTop: 10 }}>
            <Combobox value={linkFile} onChange={setLinkFile} style={{ minWidth: 260 }} options={[{ value: '', label: linkable.length ? 'Choose a company…' : 'No other company to link', disabled: true }, ...linkable.map((f) => ({ value: f.file, label: f.name ?? f.file }))]} />
            <Combobox value={linkRole} onChange={(v) => setLinkRole(v as 'taxpayer' | 'spouse')} style={{ width: 200 }}
              options={[{ value: 'taxpayer', label: `${taxpayer.name} (taxpayer)` }, ...(spouseFiler ? [{ value: 'spouse', label: `${spouseFiler.name} (spouse)` }] : [])]} />
            <button type="button" className="btn" disabled={!linkFile} onClick={() => act(async () => { await api('POST', '/api/tax-return/links', { file: linkFile, role: linkRole }); setLinkFile(''); })}>Link company</button>
          </div>)}

        {okLinks.length > 0 && (<>
          <h3 className="setsection">What the linked companies add up to</h3>
          {currencies.size > 1 && <div className="banner warn">These companies use different currencies, so no total is shown across them.</div>}
          <table>
            <thead><tr><th>Company</th><th>Belongs to</th><th className="num">Business income</th><th className="num">Business expenses</th><th className="num">Business profit</th><th className="num">Other income</th><th className="num">Deductions (Sch. A)</th></tr></thead>
            <tbody>
              {okLinks.map((l) => (
                <tr key={l.file}><td>{l.name}</td><td>{l.filerName}</td>
                  <td className="num">{fmt(l.report!.totals.businessIncome)}</td><td className="num">{fmt(sum([l.report!.totals.cogs, l.report!.totals.businessExpenses]))}</td>
                  <td className="num">{fmt(l.report!.totals.businessNet)}</td><td className="num">{fmt(l.report!.totals.personalIncome)}</td><td className="num">{fmt(l.report!.totals.personalDeductions)}</td></tr>))}
              {currencies.size === 1 && okLinks.length > 1 && (
                <tr><td colSpan={2}><b>Together</b></td>
                  {(['businessIncome', 'businessExpenses', 'businessNet', 'personalIncome', 'personalDeductions'] as const).map((k) =>
                    <td key={k} className="num"><b>{fmt(sum(okLinks.map((l) => k === 'businessExpenses' ? sum([l.report!.totals.cogs, l.report!.totals.businessExpenses]) : l.report!.totals[k])))}</b></td>)}</tr>)}
            </tbody>
          </table>
          {okLinks.flatMap((l) => l.report!.warnings).length > 0 && <ul className="muted">{okLinks.flatMap((l) => l.report!.warnings).map((x) => <li key={x}>{x}</li>)}</ul>}
        </>)}

        {read && <Working calc={read.calculation} fmt={fmt} unconfirmed={read.unconfirmed} />}

        <h3 className="setsection">Documents</h3>
        <p className="muted" style={{ marginTop: 0 }}>Pick tax forms from this computer (PDF). They are read here, on this computer; only the values are kept, each with where on the page it was read, and nothing counts until you confirm it. The documents themselves are not stored in this file.</p>
        {w && <label className="btn" style={{ display: 'inline-block', cursor: busy ? 'wait' : 'pointer' }}>{busy ? 'Reading…' : 'Pick documents…'}
          <input type="file" accept="application/pdf,.pdf" multiple disabled={busy} style={{ display: 'none' }} onChange={(e) => { const l = e.target.files; void pick(l).then(() => { e.target.value = ''; }); }} /></label>}
        {imported.length > 0 && <ul style={{ marginTop: 10 }}>{imported.map((i) => (<li key={i.name}><b>{i.name}</b>: {i.failed ? i.failed : i.read ? `${i.stored.length} value${i.stored.length === 1 ? '' : 's'} read, waiting for your confirmation below` : 'nothing was read'}
          {i.warnings.length > 0 && <ul>{i.warnings.map((x) => <li key={x} className="muted">{x}</li>)}</ul>}</li>))}</ul>}
        {docs.length > 0 && <table style={{ marginTop: 10 }}><thead><tr><th>Document</th><th>Form</th><th className="num">Values</th><th>Read</th></tr></thead>
          <tbody>{docs.map((d) => <tr key={d.filename + d.importedAt}><td>{d.filename}</td><td>{KIND_NAME[d.kind] ?? d.kind}</td><td className="num">{d.facts}</td><td className="muted">{d.importedAt.slice(0, 10)} by {d.importedBy}</td></tr>)}</tbody></table>}

        {facts.some((f) => !f.confirmed) && <div className="banner warn" role="status" style={{ marginTop: 16 }}>
          <b>{facts.filter((f) => !f.confirmed).length} value{facts.filter((f) => !f.confirmed).length === 1 ? '' : 's'} read from documents wait for your confirmation.</b> The calculation above leaves them out until you confirm them. Check each against the document, then confirm it or remove it.
          {w && <div style={{ marginTop: 8 }}><button type="button" className="btn" onClick={() => act(() => api('POST', '/api/tax-return/facts/confirm', { keys: facts.filter((f) => !f.confirmed).map((f) => f.key) }), 'Confirmed')}>Confirm all {facts.filter((f) => !f.confirmed).length}</button></div>}
        </div>}

        <h3 className="setsection">Facts this return rests on</h3>
        <p className="muted" style={{ marginTop: 0 }}>A value you type is confirmed by you, with the note you give. Values read from documents join this list and wait for your confirmation.</p>
        <table>
          <thead><tr><th>Fact</th><th>Value</th><th>Source</th><th>Note</th><th /></tr></thead>
          <tbody>
            {facts.map((f) => (<tr key={f.key}><td><code>{f.key}</code></td><td>{f.value}</td><td>{f.source}{!f.confirmed && <> <span className="chip draft">not confirmed</span></>}</td><td className="muted">{f.note}</td>
              <td>{!f.confirmed && <button type="button" className="btn" disabled={!w} aria-label={`Confirm ${f.key}`} onClick={() => act(() => api('POST', '/api/tax-return/facts/confirm', { keys: [f.key] }))}>Confirm</button>} <button type="button" data-icon="trash" className="btn danger" disabled={!w} aria-label={`Remove ${f.key}`} title="Remove this fact" onClick={() => act(() => api('POST', '/api/tax-return/facts/remove', { key: f.key }))}>Remove</button></td></tr>))}
            {facts.length === 0 && <tr><td colSpan={5} className="muted">No facts yet.</td></tr>}
          </tbody>
        </table>
        {w && (
          <div className="row" style={{ marginTop: 10, alignItems: 'flex-start' }}>
            <Field bare error={iss('key')}><input placeholder="taxpayer.dob" aria-label="Fact" value={fact.key} onChange={(e) => setFact({ ...fact, key: e.target.value })} style={{ width: 200 }} /></Field>
            <Field bare error={iss('value')}><input placeholder="Value" aria-label="Value" value={fact.value} onChange={(e) => setFact({ ...fact, value: e.target.value })} style={{ width: 200 }} /></Field>
            <Field bare error={iss('note')}><input placeholder="Note (where it comes from)" aria-label="Note" value={fact.note} onChange={(e) => setFact({ ...fact, note: e.target.value })} style={{ width: 260 }} /></Field>
            <button type="button" className="btn" disabled={!fact.key.trim() || !fact.value.trim()} onClick={() => act(async () => { await api('PUT', '/api/tax-return/facts', fact); setFact({ key: '', value: '', note: '' }); })}>Save fact</button>
          </div>)}
      </div>
    </FitCard>
  );
}

/** The Form 1040 working view. It is never shown without what it is not: unverified parameters, rules left out, companies not read. */
function Working({ calc, fmt, unconfirmed }: { calc: Calc; fmt: Fmt; unconfirmed: number }) {
  const sections = [...new Set(calc.rows.map((r) => r.section))];
  return (
    <>
      <h3 className="setsection">Form 1040 working view</h3>
      <div className="banner warn"><b>Not a filing-ready return.</b> This is a working calculation. {calc.params.text}
        {calc.params.provisional && <> <b>Provisional figures:</b> {calc.params.provisional}</>}
        {calc.params.unverified.length > 0 && <> The tax figures it uses (brackets, deductions, limits) have not yet been checked against the IRS sources, so do not rely on any amount below until they have been. Unverified: {calc.params.unverified.join(', ')}.</>}</div>
      {unconfirmed > 0 && <div className="banner warn" role="alert"><b>{unconfirmed} value{unconfirmed === 1 ? '' : 's'} read from documents {unconfirmed === 1 ? 'is' : 'are'} not confirmed and left out of this calculation.</b> The amounts below are incomplete until you confirm them (see Documents below).</div>}
      {calc.incomplete.map((m) => <div key={m} className="banner warn">{m}</div>)}
      {calc.error && <div className="banner warn" role="alert">{calc.error}</div>}
      {!calc.error && (
        <table>
          <thead><tr><th>Line</th><th>Description</th><th className="num">Amount</th><th>How it was worked out</th></tr></thead>
          <tbody>
            {sections.map((sec) => (<Fragment key={sec}>
              <tr><td colSpan={4}><b>{sec}</b></td></tr>
              {calc.rows.filter((r) => r.section === sec).map((r) => (
                <tr key={r.line + r.label}><td>{r.line}</td><td>{r.label}</td>
                  <td className="num">{r.value === null ? <span className="muted" title="Outside what this calculation supports. This is not zero.">not computed</span> : fmt(r.value)}</td>
                  <td className="muted" style={{ fontSize: 12 }}>{r.how}</td></tr>))}
            </Fragment>))}
          </tbody>
        </table>)}
      {!calc.error && calc.layoutNote && <p className="muted" style={{ fontSize: 12 }}>{calc.layoutNote}</p>}
      {calc.notUsed.map((m) => <div key={m} className="banner warn">{m}</div>)}
      {calc.warnings.length > 0 && <><b>Warnings</b><ul>{calc.warnings.map((w) => <li key={w}>{w}</li>)}</ul></>}
      <details style={{ marginTop: 8 }}><summary>Rules of the tax law this calculation does not apply ({calc.notModeled.length})</summary>
        <ul>{calc.notModeled.map((m) => <li key={m}>{m}</li>)}</ul></details>
    </>
  );
}
