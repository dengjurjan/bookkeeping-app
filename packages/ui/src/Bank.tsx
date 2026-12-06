// M10a: bank and card statements. Nothing here decides anything: the engine reads the file, proves the statement adds up, and refuses
// every decision it should refuse. These screens show what it says, in the order a person works: choose, check, import, decide.
import { Fragment, useMemo, useState } from 'react';
import {
  api, downloadFile,
  type Account, type BankLine, type BankMappingInput, type BankPreview, type BankStatement, type BankSuggestion, type Issue,
} from './api.ts';
import { toast } from './Toast.tsx';
import { useCan } from './Auth.tsx';
import { Err, fail, useGet, type Fmt, type Go } from './Sales.tsx';

const STATE_LABEL: Record<BankLine['state'], string> = { new: 'Waiting', matched: 'Matched', drafted: 'Draft made', ignored: 'Ignored' };
const stateChip = (s: BankLine['state']) => <span className={'chip ' + (s === 'new' ? 'draft' : s === 'ignored' ? 'rev' : 'posted')}>{STATE_LABEL[s]}</span>;
const fileText = (f: File) => f.text();

/** A plain table of cells for showing the first rows of the file. Display only: the engine does the real reading. */
function splitRows(text: string, delimiter: string, max: number): string[][] {
  const rows: string[][] = [];
  let row: string[] = []; let cell = ''; let q = false;
  const t = text.replace(/^﻿/, '');
  for (let i = 0; i < t.length && rows.length < max; i++) {
    const c = t[i]!;
    if (q) { if (c === '"') { if (t[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === delimiter) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && t[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if ((cell !== '' || row.length) && rows.length < max) { row.push(cell); rows.push(row); }
  return rows;
}
const guessDelimiter = (text: string) => {
  const first = text.split(/\r?\n/).slice(0, 5).join('\n');
  return ([',', ';', '\t'] as const).map((d) => [d, first.split(d).length] as const).sort((a, b) => b[1] - a[1])[0]![0];
};

/** Suggests columns from the header words. Only a starting point the person confirms; the statement's totals prove it. */
function guessMapping(rows: string[][]): BankMappingInput {
  const head = (rows[0] ?? []).map((h) => h.toLowerCase());
  const find = (...w: string[]) => head.findIndex((h) => w.some((x) => h.includes(x)));
  const date = find('date', 'datum', 'fecha');
  const desc = find('descr', 'text', 'detail', 'memo', 'payee', 'merchant', 'narrat', 'reference');
  const bal = find('balance', 'saldo');
  const out = find('debit', 'withdraw', 'paid out', 'money out', 'ausgang', 'out');
  const inn = find('credit', 'deposit', 'paid in', 'money in', 'eingang', 'in');
  const amt = find('amount', 'betrag', 'value');
  return {
    skipRows: 1, dateColumn: Math.max(date, 0), dateFormat: 'ymd', descriptionColumns: [desc >= 0 ? desc : 1],
    amount: out >= 0 && inn >= 0 && out !== inn && amt < 0 ? { kind: 'split', outColumn: out, inColumn: inn } : { kind: 'signed', column: Math.max(amt, 2), positiveIs: 'in' },
    balanceColumn: bal >= 0 ? bal : null, numberStyle: 'us',
  };
}

export function BankScreen({ fmt, accounts, go, params }: { fmt: Fmt; accounts: Account[]; go: Go; params?: { statementId?: string; view?: string } }) {
  const [mode, setMode] = useState<'list' | 'import'>('list');
  const [open, setOpen] = useState<string | null>(params?.statementId ?? null);
  const [onlyWaiting, setOnlyWaiting] = useState(params?.view === 'waiting');
  const can = useCan();
  const statements = useGet<BankStatement[]>('/api/bank/statements');
  const [error, setError] = useState<string | null>(null);
  if (mode === 'import') return <ImportWizard fmt={fmt} accounts={accounts} onCancel={() => setMode('list')} onDone={(id) => { setMode('list'); setOpen(id); statements.reload(); }} />;
  const remove = async (s: BankStatement) => {
    if (!window.confirm(`Remove “${s.filename}”? Its ${s.lineCount} lines go away and the file can be imported again. Nothing in your books changes.`)) return;
    try { await api('DELETE', `/api/bank/statements/${s.id}`); toast('Statement removed.'); if (open === s.id) setOpen(null); statements.reload(); } catch (e) { fail(e, setError); }
  };
  const current = statements.data?.find((s) => s.id === open) ?? null;
  return (
    <>
      <div className="row"><h1>Bank</h1><span className="spacer" />
        <button className="btn" onClick={() => { setOpen(null); setOnlyWaiting(true); }}>Lines waiting</button>
        <button className="btn primary" disabled={!can('bank.write')} title={can('bank.write') ? '' : 'Your role cannot import statements'} onClick={() => setMode('import')}>Import a statement</button></div>
      <p className="sub">Bring in what the bank says happened, then match each line to what is already in your books, turn it into a draft entry, or set it aside with a reason. Nothing posts by itself.</p>
      <Err msg={error ?? statements.error} />
      <div className="card">
        {!statements.data ? <span className="muted">Loading…</span> : statements.data.length === 0
          ? <p className="muted" style={{ margin: 0 }}>No statements yet. Export a CSV file from your bank’s website and import it here.</p>
          : <table><thead><tr><th>Account</th><th>File</th><th>Period</th><th className="num">Opening</th><th className="num">Closing</th><th className="num">Lines</th><th>Waiting</th><th /></tr></thead><tbody>
            {statements.data.map((s) => (
              <tr key={s.id} style={open === s.id ? { background: 'var(--hover, rgba(0,0,0,.04))' } : undefined}>
                <td>{s.account}</td><td>{s.filename}</td><td>{s.periodFrom} → {s.periodTo}</td>
                <td className="num">{fmt(s.opening)}</td><td className="num">{fmt(s.closing)}</td><td className="num">{s.lineCount}{s.skippedCount ? ` (+${s.skippedCount} repeated)` : ''}</td>
                <td>{s.counts.new > 0 ? <span className="chip draft">{s.counts.new} waiting</span> : <span className="chip posted">all decided</span>}</td>
                <td className="row" style={{ justifyContent: 'flex-end' }}>
                  <button className="btn" onClick={() => { setOnlyWaiting(false); setOpen(open === s.id ? null : s.id); }}>{open === s.id ? 'Close' : 'Lines'}</button>
                  <button className="btn" onClick={() => downloadFile(`/api/bank/statements/${s.id}/file`, s.filename).catch((e) => fail(e, setError))}>Original</button>
                  <button className="btn" disabled={!can('bank.write') || !s.removable} title={!s.removable ? 'Undo the decisions on its lines first' : can('bank.write') ? '' : 'Your role cannot remove statements'} onClick={() => void remove(s)}>Remove</button>
                </td></tr>))}
          </tbody></table>}
      </div>
      {(current || onlyWaiting) && <Lines key={(current?.id ?? 'waiting') + String(onlyWaiting)} statement={current} fmt={fmt} accounts={accounts} go={go} onChanged={statements.reload} />}
    </>
  );
}

// ================================================================== deciding about lines
function Lines({ statement, fmt, accounts, go, onChanged }: { statement: BankStatement | null; fmt: Fmt; accounts: Account[]; go: Go; onChanged: () => void }) {
  const can = useCan()('bank.write');
  const q = statement ? `statementId=${statement.id}` : 'state=new';
  const lines = useGet<{ total: number; lines: BankLine[] }>(`/api/bank/lines?${q}&limit=500`);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState<{ id: string; how: 'match' | 'code' | 'ignore' } | null>(null);
  const done = (msg: string) => { toast(msg); setActive(null); lines.reload(); onChanged(); };
  const undo = async (l: BankLine) => { try { await api('POST', `/api/bank/lines/${l.id}/undo`); done('Undone.'); } catch (e) { fail(e, setError); } };
  return (
    <div className="card">
      <b>{statement ? `Lines of ${statement.filename}` : 'Lines waiting for a decision'}</b>
      <Err msg={error ?? lines.error} />
      {!lines.data ? <p className="muted">Loading…</p> : lines.data.lines.length === 0 ? <p className="muted">Nothing here.</p> :
        <table style={{ marginTop: 8 }}><thead><tr><th>Date</th><th>Description</th><th className="num">Amount</th><th>Decision</th><th /></tr></thead><tbody>
          {lines.data.lines.map((l) => (
            <Fragment key={l.id}>
              <tr>
                <td>{l.date}</td><td>{l.description}</td><td className="num">{fmt(l.amount)}</td>
                <td>{stateChip(l.state)}{' '}
                  {l.match && <span className="muted">{l.match.kind === 'payment' ? 'payment' : 'bill payment'} #{l.match.number} · {l.match.party}</span>}
                  {l.entry && <button className="btn" style={{ marginLeft: 4 }} onClick={() => go('journal', { entryId: l.entry!.id })}>Entry #{l.entry.number ?? 'draft'} ({l.entry.status})</button>}
                  {l.note && <span className="muted"> {l.note}</span>}</td>
                <td className="row" style={{ justifyContent: 'flex-end' }}>
                  {l.state === 'new' && <>
                    <button className="btn" disabled={!can} onClick={() => setActive({ id: l.id, how: 'match' })}>Match</button>
                    <button className="btn" disabled={!can} onClick={() => setActive({ id: l.id, how: 'code' })}>Make entry</button>
                    <button className="btn" disabled={!can} onClick={() => setActive({ id: l.id, how: 'ignore' })}>Ignore</button></>}
                  {l.state !== 'new' && <button className="btn" disabled={!can || l.entry?.status === 'posted'} title={l.entry?.status === 'posted' ? 'The entry is posted; reverse it in the journal instead' : ''} onClick={() => void undo(l)}>Undo</button>}
                </td></tr>
              {active?.id === l.id && <tr><td colSpan={5}>
                {active.how === 'match' && <MatchPanel line={l} fmt={fmt} onDone={done} onCancel={() => setActive(null)} />}
                {active.how === 'code' && <CodePanel line={l} accounts={accounts} onDone={done} onCancel={() => setActive(null)} />}
                {active.how === 'ignore' && <IgnorePanel line={l} onDone={done} onCancel={() => setActive(null)} />}
              </td></tr>}
            </Fragment>))}
        </tbody></table>}
      {lines.data && lines.data.total > lines.data.lines.length && <div className="muted">Showing the first {lines.data.lines.length} of {lines.data.total}.</div>}
    </div>
  );
}

function MatchPanel({ line, fmt, onDone, onCancel }: { line: BankLine; fmt: Fmt; onDone: (m: string) => void; onCancel: () => void }) {
  const sug = useGet<BankSuggestion[]>(`/api/bank/lines/${line.id}/suggestions`);
  const [error, setError] = useState<string | null>(null);
  const pick = async (s: BankSuggestion) => {
    try { await api('POST', `/api/bank/lines/${line.id}/match`, s.kind === 'payment' ? { paymentId: s.id } : { billPaymentId: s.id }); onDone('Matched.'); } catch (e) { fail(e, setError); }
  };
  return (
    <div style={{ padding: '6px 0' }}>
      <Err msg={error ?? sug.error} />
      <div className="muted" style={{ marginBottom: 6 }}>Posted {line.amount.startsWith('-') ? 'bill payments' : 'customer payments'} for exactly {fmt(line.amount.replace('-', ''))} in this account, within 30 days of {line.date}, not matched yet.</div>
      {!sug.data ? <span className="muted">Looking…</span> : sug.data.length === 0 ? <p className="muted">Nothing in the books fits. Make an entry for this line instead.</p> :
        <table><tbody>{sug.data.map((s) => <tr key={s.id}><td>{s.kind === 'payment' ? 'Payment' : 'Bill payment'} #{s.number}</td><td>{s.party}</td><td>{s.date} ({s.daysApart} day{s.daysApart === 1 ? '' : 's'} apart)</td><td>{s.reference}</td><td><button className="btn primary" onClick={() => void pick(s)}>Match</button></td></tr>)}</tbody></table>}
      <button className="btn" style={{ marginTop: 6 }} onClick={onCancel}>Cancel</button>
    </div>
  );
}

function CodePanel({ line, accounts, onDone, onCancel }: { line: BankLine; accounts: Account[]; onDone: (m: string) => void; onCancel: () => void }) {
  const [accountId, setAccountId] = useState('');
  const [memo, setMemo] = useState(line.description.slice(0, 200));
  const [error, setError] = useState<string | null>(null);
  const choices = accounts.filter((a) => !a.archived && !a.isControl && a.id !== line.accountId);
  const go = async () => { try { await api('POST', `/api/bank/lines/${line.id}/code`, { accountId, memo }); onDone('Draft entry made. Review and post it in the Journal.'); } catch (e) { fail(e, setError); } };
  return (
    <div style={{ padding: '6px 0' }}>
      <Err msg={error} />
      <div className="muted" style={{ marginBottom: 6 }}>Makes a <b>draft</b> entry for {line.amount} on this account against the account you choose. It posts only when you post it.</div>
      <div className="row" style={{ alignItems: 'flex-end' }}>
        <div><label className="f">The other side</label><select value={accountId} onChange={(e) => setAccountId(e.target.value)}><option value="">Choose an account…</option>{choices.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}</select></div>
        <div style={{ flex: 1 }}><label className="f">Memo</label><input style={{ width: '100%' }} value={memo} maxLength={200} onChange={(e) => setMemo(e.target.value)} /></div>
        <button className="btn primary" disabled={!accountId} onClick={() => void go()}>Make the draft</button><button className="btn" onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

function IgnorePanel({ line, onDone, onCancel }: { line: BankLine; onDone: (m: string) => void; onCancel: () => void }) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const go = async () => { try { await api('POST', `/api/bank/lines/${line.id}/ignore`, { reason }); onDone('Ignored.'); } catch (e) { fail(e, setError); } };
  return (
    <div style={{ padding: '6px 0' }}>
      <Err msg={error} />
      <div className="row" style={{ alignItems: 'flex-end' }}>
        <div style={{ flex: 1 }}><label className="f">Why is this line not for the books?</label><input style={{ width: '100%' }} value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} /></div>
        <button className="btn primary" disabled={!reason.trim()} onClick={() => void go()}>Ignore</button><button className="btn" onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

// ================================================================== importing
function ImportWizard({ fmt, accounts, onCancel, onDone }: { fmt: Fmt; accounts: Account[]; onCancel: () => void; onDone: (statementId: string) => void }) {
  const choices = accounts.filter((a) => !a.archived && !a.isControl && (a.type === 'asset' || a.type === 'liability'));
  const [accountId, setAccountId] = useState('');
  const [filename, setFilename] = useState('');
  const [csv, setCsv] = useState('');
  const [mapping, setMapping] = useState<BankMappingInput | null>(null);
  const [opening, setOpening] = useState('');
  const [closing, setClosing] = useState('');
  const [skipDuplicates, setSkipDuplicates] = useState(false);
  const [gapReason, setGapReason] = useState('');
  const [preview, setPreview] = useState<BankPreview | null>(null);
  const [checked, setChecked] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [problems, setProblems] = useState<Issue[]>([]);
  const [busy, setBusy] = useState(false);
  const delimiter = useMemo(() => guessDelimiter(csv), [csv]);
  const rows = useMemo(() => (csv ? splitRows(csv, delimiter, 12) : []), [csv, delimiter]);
  const width = Math.max(0, ...rows.map((r) => r.length));
  const account = choices.find((a) => a.id === accountId);
  const request = () => ({ accountId, filename, csv, mapping: mapping!, openingBalance: opening.trim() || null, closingBalance: closing.trim() || null, skipDuplicates, gapReason: gapReason.trim() || null });
  const key = JSON.stringify(mapping) + accountId + csv.length + opening + closing + skipDuplicates + gapReason;
  const pick = async (f: File | undefined) => {
    if (!f) return;
    setPreview(null); setError(null); setProblems([]);
    if (f.size > 5 * 1024 * 1024) { setError('The file is larger than 5 MB. Export a shorter period.'); return; }
    const text = await fileText(f);
    setCsv(text); setFilename(f.name);
    setMapping(guessMapping(splitRows(text, guessDelimiter(text), 3)));
  };
  const check = async () => {
    setBusy(true); setError(null); setProblems([]);
    try { const r = await api<BankPreview>('POST', '/api/bank/statements/preview', request()); setPreview(r); setChecked(key); } catch (e) { fail(e, setError, setProblems); setPreview(null); } finally { setBusy(false); }
  };
  const run = async () => {
    setBusy(true); setError(null);
    try { const s = await api<BankStatement>('POST', '/api/bank/statements', request()); toast(`Imported ${s.lineCount} lines.`); onDone(s.id); } catch (e) { fail(e, setError, setProblems); } finally { setBusy(false); }
  };
  const ready = !!preview && preview.ok && checked === key;
  const col = (v: number | null, set: (n: number | null) => void, none?: boolean) => (
    <select value={v ?? ''} onChange={(e) => set(e.target.value === '' ? null : Number(e.target.value))}>
      {none && <option value="">(none)</option>}
      {Array.from({ length: width }, (_, i) => <option key={i} value={i}>Column {i + 1}{rows[mapping?.skipRows ? mapping.skipRows - 1 : 0]?.[i] ? ` · ${rows[mapping?.skipRows ? mapping.skipRows - 1 : 0]![i]}` : ''}</option>)}
    </select>);
  const setM = (p: Partial<BankMappingInput>) => setMapping((m) => (m ? { ...m, ...p } : m));
  const gapIssue = preview?.issues.some((i) => i.path === 'gap');
  const dupIssue = preview?.issues.some((i) => /already in the books/.test(i.message));
  return (
    <>
      <div className="row"><h1>Import a statement</h1><span className="spacer" /><button className="btn" onClick={onCancel}>Back</button></div>
      <p className="sub">The file is read with the columns you confirm, and the statement must add up to the cent before anything is saved: opening balance plus every line equals the closing balance.</p>
      <Err msg={error} />
      {problems.length > 0 && <div className="banner err">{problems.map((p, i) => <div key={i}>{p.message}</div>)}</div>}
      <div className="card">
        <b>1. Which account, and which file?</b>
        <div className="row" style={{ alignItems: 'flex-end', marginTop: 8 }}>
          <div><label className="f">Account</label><select value={accountId} onChange={(e) => { setAccountId(e.target.value); setPreview(null); }}><option value="">Choose…</option>{choices.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}{a.type === 'liability' ? ' (card)' : ''}</option>)}</select></div>
          <div><label className="f">CSV file</label><input type="file" accept=".csv,.txt,text/csv" onChange={(e) => void pick(e.target.files?.[0])} /></div>
        </div>
      </div>
      {mapping && rows.length > 0 && (
        <div className="card">
          <b>2. Tell it what the columns are</b>
          <div style={{ overflowX: 'auto', margin: '8px 0' }}><table><thead><tr><th>#</th>{Array.from({ length: width }, (_, i) => <th key={i}>Column {i + 1}</th>)}</tr></thead><tbody>
            {rows.map((r, i) => <tr key={i} className={i < mapping.skipRows ? 'muted' : undefined}><td>{i + 1}</td>{Array.from({ length: width }, (_, c) => <td key={c}>{r[c] ?? ''}</td>)}</tr>)}
          </tbody></table></div>
          <div className="row" style={{ flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <div><label className="f">Rows to skip (titles and header)</label><input type="number" min={0} max={200} style={{ width: 70 }} value={mapping.skipRows} onChange={(e) => setM({ skipRows: Math.max(0, Number(e.target.value) || 0) })} /></div>
            <div><label className="f">Date</label>{col(mapping.dateColumn, (n) => setM({ dateColumn: n ?? 0 }))}</div>
            <div><label className="f">Date order</label><select value={mapping.dateFormat} onChange={(e) => setM({ dateFormat: e.target.value as BankMappingInput['dateFormat'] })}><option value="ymd">year-month-day (2026-05-09)</option><option value="dmy">day-month-year (09/05/2026)</option><option value="mdy">month-day-year (05/09/2026)</option></select></div>
            <div><label className="f">Description</label>{col(mapping.descriptionColumns[0] ?? 0, (n) => setM({ descriptionColumns: [n ?? 0] }))}</div>
            <div><label className="f">Numbers written like</label><select value={mapping.numberStyle} onChange={(e) => setM({ numberStyle: e.target.value as BankMappingInput['numberStyle'] })}><option value="us">1,234.56</option><option value="eu">1.234,56</option><option value="plain">1234.56</option></select></div>
          </div>
          <div className="row" style={{ flexWrap: 'wrap', alignItems: 'flex-end', marginTop: 10 }}>
            <div><label className="f">Amounts are in</label><select value={mapping.amount.kind} onChange={(e) => setM({ amount: e.target.value === 'signed' ? { kind: 'signed', column: 2, positiveIs: 'in' } : { kind: 'split', outColumn: 2, inColumn: 3 } })}><option value="signed">one column with a sign</option><option value="split">two columns: money out, money in</option></select></div>
            {mapping.amount.kind === 'signed' ? <>
              <div><label className="f">Amount</label>{col(mapping.amount.column, (n) => setM({ amount: { kind: 'signed', column: n ?? 0, positiveIs: (mapping.amount as { positiveIs: 'in' | 'out' }).positiveIs } }))}</div>
              <div><label className="f">A plus means money…</label><select value={mapping.amount.positiveIs} onChange={(e) => setM({ amount: { kind: 'signed', column: (mapping.amount as { column: number }).column, positiveIs: e.target.value as 'in' | 'out' } })}><option value="in">in (deposits are plus)</option><option value="out">out (charges are plus, usual for cards)</option></select></div></>
              : <>
                <div><label className="f">Money out</label>{col(mapping.amount.outColumn, (n) => setM({ amount: { kind: 'split', outColumn: n ?? 0, inColumn: (mapping.amount as { inColumn: number }).inColumn } }))}</div>
                <div><label className="f">Money in</label>{col(mapping.amount.inColumn, (n) => setM({ amount: { kind: 'split', outColumn: (mapping.amount as { outColumn: number }).outColumn, inColumn: n ?? 0 } }))}</div></>}
            <div><label className="f">Running balance</label>{col(mapping.balanceColumn, (n) => setM({ balanceColumn: n }), true)}</div>
          </div>
        </div>
      )}
      {mapping && (
        <div className="card">
          <b>3. The balances on the statement</b>
          <p className="muted" style={{ margin: '4px 0 8px' }}>{account?.type === 'liability' ? 'For a card, type what you owed, as printed.' : 'As printed on the statement.'} {mapping.balanceColumn !== null ? 'The file has a running balance, so these can be left empty; typing them is the strongest proof.' : 'This file has no running balance, so both are needed.'}</p>
          <div className="row" style={{ alignItems: 'flex-end', flexWrap: 'wrap' }}>
            <div><label className="f">Opening balance</label><input value={opening} onChange={(e) => setOpening(e.target.value)} inputMode="decimal" style={{ width: 130 }} /></div>
            <div><label className="f">Closing balance</label><input value={closing} onChange={(e) => setClosing(e.target.value)} inputMode="decimal" style={{ width: 130 }} /></div>
            {(dupIssue || skipDuplicates) && <label className="muted"><input type="checkbox" checked={skipDuplicates} onChange={(e) => setSkipDuplicates(e.target.checked)} /> Skip lines already imported from an overlapping statement</label>}
          </div>
          {(gapIssue || gapReason) && <div style={{ marginTop: 8 }}><label className="f">This statement does not start where the last one ended. Why?</label><input style={{ width: '100%' }} maxLength={300} value={gapReason} onChange={(e) => setGapReason(e.target.value)} /></div>}
          <div className="row" style={{ marginTop: 12 }}>
            <button className="btn" disabled={busy || !accountId || !csv} onClick={() => void check()}>Check the file</button>
            <button className="btn primary" disabled={busy || !ready} title={ready ? '' : 'Check the file first; it must have no problems'} onClick={() => void run()}>Import {ready && preview ? `${preview.lineCount} lines` : ''}</button>
          </div>
        </div>
      )}
      {preview && (
        <div className="card">
          {preview.ok ? <div className="banner ok">The statement adds up: {fmt(preview.opening ?? '0')} + {preview.lineCount} lines = {fmt(preview.closing ?? '0')}, {preview.periodFrom} to {preview.periodTo}. Nothing has been saved yet.</div>
            : <div className="banner err">This statement cannot be imported yet.{preview.issues.map((i, k) => <div key={k}>• {i.message}</div>)}</div>}
          {preview.notes.map((n, i) => <div key={i} className="muted">ℹ {n}</div>)}
          {preview.lines.length > 0 && <table style={{ marginTop: 8 }}><thead><tr><th>#</th><th>Date</th><th>Description</th><th className="num">Amount</th><th className="num">Balance</th><th /></tr></thead><tbody>
            {preview.lines.map((l) => <tr key={l.seq}><td>{l.seq}</td><td>{l.date}</td><td>{l.description}</td><td className="num">{fmt(l.amount)}</td><td className="num">{l.balance === null ? '' : fmt(l.balance)}</td><td>{l.duplicate && <span className="chip rev">already imported</span>}</td></tr>)}
          </tbody></table>}
          {preview.lineCount > preview.linesShown && <div className="muted">Showing the first {preview.linesShown} of {preview.lineCount}.</div>}
          <div className="muted" style={{ marginTop: 6 }}>Amounts are shown from the account’s point of view: money in is plus, money out is minus (for a card, a purchase is minus because it raises what you owe).</div>
        </div>
      )}
    </>
  );
}
