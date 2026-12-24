// The tax-year report across every company that is open (PLAN.md MI-66). The engine does the sums; this only lays them out.
// Each company is read as someone who is signed in to THAT company: the sign-ins this browser tab remembers go with the request, and a
// company without one is listed as not included instead of being read.
import { SortTable } from './SortTable.tsx';
import { DataList } from './DataTable.tsx';
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { TAX_CATEGORIES, TAX_GROUPS, parseAmount, toCanonical } from '@shared';
import { api, downloadFilePost, openFilePost, savedSignIns, type TaxCompany, type TaxDocument, type TaxEntries } from './api.ts';
import { Combobox } from './Combobox.tsx';
import { FitCard } from './FitCard.tsx';
import { fd } from './dates.tsx';
import { Err, type Fmt } from './Sales.tsx';

const sum = (xs: string[]) => toCanonical(xs.reduce((t, x) => t + parseAmount(x), 0n));

/** The entries of one account in the tax year, each with the documents behind it. */
function Entries({ company, year, accountId, fmt }: { company: TaxCompany; year: number; accountId: string; fmt: Fmt }) {
  const [data, setData] = useState<TaxEntries | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api<TaxEntries>('POST', '/api/tax/entries', { file: company.file, year, accountId, signIns: savedSignIns() })
      .then((d) => { if (live) setData(d); }).catch((e) => { if (live) setError(e instanceof Error ? e.message : 'Failed'); });
    return () => { live = false; };
  }, [company.file, year, accountId]);
  const open = async (d: TaxDocument) => { try { await openFilePost('/api/tax/document', { file: company.file, kind: d.kind, id: d.id, signIns: savedSignIns() }); } catch (e) { setError(e instanceof Error ? e.message : 'Failed'); } };
  if (error) return <Err msg={error} />;
  if (!data) return <span className="muted">Loading…</span>;
  return (
    <SortTable>
      <thead><tr><th>Date</th><th>No.</th><th>Memo</th><th>Documents</th><th className="num">Amount</th></tr></thead>
      <tbody>
        {data.entries.map((e) => (
          <tr key={e.entryId}>
            <td>{fd(e.date)}</td><td>{e.number}</td><td>{e.memo}</td>
            <td>{e.documents.length === 0 ? <span className="muted">none attached</span> : e.documents.map((d) => (
              <button key={d.kind + d.id} type="button" className="crumblink" style={{ marginRight: 10 }} title={`From ${d.from}`} onClick={() => void open(d)}>{d.filename}</button>))}</td>
            <td className="num">{fmt(e.amount)}</td>
          </tr>))}
        {data.entries.length === 0 && <tr><td colSpan={5} className="muted">No entries in this year.</td></tr>}
        <tr><td colSpan={4} className="muted">These entries come to</td><td className="num"><b>{fmt(sum(data.entries.map((e) => e.amount)))}</b></td></tr>
      </tbody>
    </SortTable>
  );
}

export function TaxYearView({ fmt }: { fmt: Fmt }) {
  const thisYear = new Date().getFullYear();
  const [year, setYear] = useState(String(thisYear - 1));
  const [companies, setCompanies] = useState<TaxCompany[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [openCat, setOpenCat] = useState<Set<string>>(new Set());
  const [openAcc, setOpenAcc] = useState<string | null>(null);
  const reload = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    let live = true;
    setError(null);
    api<{ companies: TaxCompany[] }>('POST', '/api/tax/report', { year: Number(year), signIns: savedSignIns() })
      .then((r) => { if (live) setCompanies(r.companies); }).catch((e) => { if (live) setError(e instanceof Error ? e.message : 'Failed'); });
    return () => { live = false; };
  }, [year, tick]);

  const ok = useMemo(() => (companies ?? []).filter((c) => c.status === 'ok' && c.report), [companies]);
  const currencies = new Set(ok.map((c) => c.report!.company.currency));
  const combine = ok.length > 1 && currencies.size === 1;
  const years = [thisYear, thisYear - 1, thisYear - 2, thisYear - 3, thisYear - 4].map(String);
  const warnings = ok.flatMap((c) => c.report!.warnings);
  const toggleCat = (k: string) => setOpenCat((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const cols = ok.length + (combine ? 1 : 0);

  const amountIn = (c: TaxCompany, key: string) => c.report!.groups.flatMap((g) => g.categories).find((x) => x.key === key)?.total;
  const groupTotal = (c: TaxCompany, group: string) => c.report!.groups.find((g) => g.group === group)?.total;

  return (
    <FitCard>
      <div className="row">
        <b>Tax year</b><span className="spacer" />
        <label className="muted">Year <Combobox value={year} onChange={setYear} style={{ width: 90 }}>{years.map((y) => <option key={y}>{y}</option>)}</Combobox></label>
        <button data-icon="refresh" title="Refresh" aria-label="Refresh" className="btn" onClick={reload}>Refresh</button>
      </div>
      <Err msg={error} />
      {companies && (
        <div className="scrolltable">
          <p className="muted" style={{ margin: '8px 0' }}>
            Posted figures of every company that is open, by the tax category set on each income and expense account. A company's year is its own fiscal year starting in {year}.
            Companies you have not signed in to in this window are not read: switch to one and sign in, then come back.
          </p>
          <div className="row" style={{ marginBottom: 8, flexWrap: 'wrap' }}>
            {companies.map((c) => (
              <span key={c.file} style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                <b>{c.name}</b>
                {c.status === 'ok' ? <span className="chip posted">included</span>
                  : c.status === 'sign_in_needed' ? <span className="chip draft" title="Switch to this company and sign in, then come back here">sign in to include</span>
                  : <span className="chip rev" title="Your role in this company cannot read its reports">not allowed</span>}
                {c.status === 'ok' && <button type="button" data-icon="download" className="btn" aria-label={`Profit and Loss for ${c.name} as a spreadsheet taxapp can read`}
                  title="Download this company's year as a Profit and Loss spreadsheet (carries each account's tax line)"
                  onClick={() => void downloadFilePost('/api/tax/export', { file: c.file, year: Number(year), signIns: savedSignIns() }, 'profit-and-loss.csv').catch((e) => setError(e instanceof Error ? e.message : 'Failed'))}>Download</button>}
              </span>))}
          </div>
          {ok.length === 0 && <p className="muted">No company can be read yet.</p>}
          {ok.length > 1 && !combine && <div className="banner warn">These companies use different currencies, so their figures are shown side by side and not added together.</div>}
          {ok.length > 0 && (
            <SortTable>
              <thead><tr><th>Tax category</th>{ok.map((c) => <th key={c.file} className="num">{c.name}</th>)}{combine && <th className="num">Combined</th>}</tr></thead>
              <tbody>
                {TAX_GROUPS.map(({ group, label }) => {
                  const cats = TAX_CATEGORIES.filter((c) => c.group === group && ok.some((co) => amountIn(co, c.key) !== undefined));
                  if (cats.length === 0) return null;
                  return (
                    <Fragment key={group}>
                      <tr><td style={{ paddingTop: 14 }}><b>{label}</b></td>
                        {ok.map((c) => <td key={c.file} className="num" style={{ paddingTop: 14 }}><b>{fmt(groupTotal(c, group) ?? '0')}</b></td>)}
                        {combine && <td className="num" style={{ paddingTop: 14 }}><b>{fmt(sum(ok.map((c) => groupTotal(c, group) ?? '0')))}</b></td>}</tr>
                      {cats.map((cat) => {
                        const open = openCat.has(cat.key);
                        return (
                          <Fragment key={cat.key}>
                            <tr>
                              <td><button type="button" className="crumblink rowtoggle" aria-expanded={open} title={open ? 'Hide the accounts' : 'Show the accounts and entries behind this line'} onClick={() => toggleCat(cat.key)}>
                                <span aria-hidden="true" className="rowchev">{open ? '▾' : '▸'}</span> {cat.label}</button></td>
                              {ok.map((c) => <td key={c.file} className="num">{amountIn(c, cat.key) === undefined ? '' : fmt(amountIn(c, cat.key)!)}</td>)}
                              {combine && <td className="num">{fmt(sum(ok.map((c) => amountIn(c, cat.key) ?? '0')))}</td>}
                            </tr>
                            {open && ok.flatMap((c) => (c.report!.groups.flatMap((g) => g.categories).find((x) => x.key === cat.key)?.accounts ?? []).map((a) => {
                              const id = c.file + a.accountId;
                              return (
                                <Fragment key={id}>
                                  <tr><td style={{ paddingLeft: 28 }}>
                                    <button type="button" className="crumblink rowtoggle" aria-expanded={openAcc === id} title="Show the entries and documents behind this figure" onClick={() => setOpenAcc(openAcc === id ? null : id)}>
                                      <span aria-hidden="true" className="rowchev">{openAcc === id ? '▾' : '▸'}</span> {a.code} {a.name}{ok.length > 1 && <span className="muted"> · {c.name}</span>}</button></td>
                                    {ok.map((co) => <td key={co.file} className="num">{co === c ? fmt(a.amount) : ''}</td>)}{combine && <td />}</tr>
                                  {openAcc === id && <tr><td colSpan={cols + 1} className="inline-ledger"><Entries company={c} year={Number(year)} accountId={a.accountId} fmt={fmt} /></td></tr>}
                                </Fragment>);
                            }))}
                          </Fragment>);
                      })}
                    </Fragment>);
                })}
                <tr><td style={{ paddingTop: 14 }}><b>Business profit (income − cost of goods − expenses)</b></td>
                  {ok.map((c) => <td key={c.file} className="num" style={{ paddingTop: 14 }}><b>{fmt(c.report!.totals.businessNet)}</b></td>)}
                  {combine && <td className="num" style={{ paddingTop: 14 }}><b>{fmt(sum(ok.map((c) => c.report!.totals.businessNet)))}</b></td>}</tr>
              </tbody>
            </SortTable>
          )}
          {ok.some((c) => c.report!.uncategorised.length > 0) && (
            <>
              <h3 style={{ marginBottom: 4 }}>Not categorised</h3>
              <p className="muted" style={{ marginTop: 0 }}>These accounts moved in the year but have no tax category, so they are in none of the lines above. Set one on the Accounts screen of that company.</p>
              <DataList inline rowKey={(u) => u.key} rows={ok.flatMap((c) => c.report!.uncategorised.map((u) => ({ ...u, key: c.file + u.accountId, company: c.name })))}
                columns={[
                  { key: 'c0', header: 'Company', cell: (u) => <>{u.company}</> },
                  { key: 'c1', header: 'Account', cell: (u) => <>{u.code} {u.name}</> },
                  { key: 'c2', header: 'Type', cell: (u) => <>{u.type}</> },
                  { key: 'c3', header: 'Amount', align: 'right', cell: (u) => <>{fmt(u.amount)}</> },
                ]} />
            </>
          )}
          {warnings.length > 0 && <ul className="muted" style={{ marginBottom: 0 }}>{warnings.map((w) => <li key={w}>{w}</li>)}</ul>}
        </div>
      )}
    </FitCard>
  );
}
