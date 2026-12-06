// M10a: bank and card statements. Nothing here decides anything: the engine reads the file, proves the statement adds up, and refuses
// every decision it should refuse. These screens show what it says, in the order a person works: choose, check, import, decide.
import { confirmBox } from './Confirm';
import { Fragment, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
const fileBase64 = (f: File) => new Promise<string>((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result).split(',')[1] ?? ''); r.onerror = () => reject(new Error('Could not read the file')); r.readAsDataURL(f); });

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

/** For a PDF's rows: the first row that starts with a date is where transactions begin, and the row above it is the header. */
function guessPdfMapping(rows: string[][]): BankMappingInput {
  const dateLike = /^(\d{1,4})[-/.](\d{1,2})[-/.](\d{1,4})/;
  const first = rows.findIndex((r) => r.length > 1 && dateLike.test(r[0] ?? ''));
  if (first < 0) return guessMapping(rows.slice(0, 3));
  const m = guessMapping([rows[first - 1] ?? [], ...rows.slice(first, first + 2)]);
  const d = dateLike.exec(rows[first]![0]!)!;
  return { ...m, skipRows: first, dateFormat: d[1]!.length === 4 ? 'ymd' : Number(d[2]) > 12 ? 'mdy' : 'dmy' };
}

export function BankScreen({ fmt, accounts, go, params }: { fmt: Fmt; accounts: Account[]; go: Go; params?: { statementId?: string; view?: string; create?: number } }) {
  const [mode, setMode] = useState<'list' | 'import'>(params?.create ? 'import' : 'list');
  const [open, setOpen] = useState<string | null>(params?.statementId ?? null);
  const [onlyWaiting, setOnlyWaiting] = useState(params?.view === 'waiting');
  const can = useCan();
  const statements = useGet<BankStatement[]>('/api/bank/statements');
  const [error, setError] = useState<string | null>(null);
  if (mode === 'import') return <ImportWizard fmt={fmt} accounts={accounts} onCancel={() => setMode('list')} onDone={(id) => { setMode('list'); setOpen(id); statements.reload(); }} />;
  const remove = async (s: BankStatement) => {
    if (!await confirmBox(`Remove “${s.filename}”? Its ${s.lineCount} lines go away and the file can be imported again. Nothing in your books changes.`)) return;
    try { await api('DELETE', `/api/bank/statements/${s.id}`); toast('Statement removed.'); if (open === s.id) setOpen(null); statements.reload(); } catch (e) { fail(e, setError); }
  };
  const current = statements.data?.find((s) => s.id === open) ?? null;
  if (current || onlyWaiting) return <LinesPage statement={current} fmt={fmt} accounts={accounts} go={go} onChanged={statements.reload} onBack={() => { setOpen(null); setOnlyWaiting(false); }} />;
  return (
    <>
      <div className="row"><h1>Bank</h1><span className="spacer" />
        </div>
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
                <td style={{ whiteSpace: 'nowrap', textAlign: 'right' }}><div style={{ display: 'inline-flex', gap: 6 }}>
                  <button className="btn" onClick={() => { setOnlyWaiting(false); setOpen(s.id); }}>Lines</button>
                  <button className="btn" onClick={() => downloadFile(`/api/bank/statements/${s.id}/file`, s.filename).catch((e) => fail(e, setError))}>Original</button>
                  <button className="btn" disabled={!can('bank.write') || !s.removable} title={!s.removable ? 'Undo the decisions on its lines first' : can('bank.write') ? '' : 'Your role cannot remove statements'} onClick={() => void remove(s)}>Remove</button>
                </div></td></tr>))}
          </tbody></table>}
      </div>
    </>
  );
}

// ================================================================== deciding about lines
/** Sizes an element to the space left below it, so a table inside can scroll while everything around it stays put. */
export function useFit(ref: React.RefObject<HTMLDivElement | null>) {
  useLayoutEffect(() => {
    const fit = () => {
      const el = ref.current; if (!el) return;
      const bottomMargin = parseFloat(getComputedStyle(el.closest('main') ?? document.body).paddingBottom) || 0;
      el.style.height = `${Math.max(320, window.innerHeight - (el.getBoundingClientRect().top + window.scrollY) - bottomMargin)}px`; // from the page's own top, not from wherever it happens to be scrolled
    };
    window.scrollTo(0, 0); fit(); window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [ref]);
}

/** The lines of one statement, or every line still waiting, as a page of their own with the table filling the height. */
function LinesPage({ statement, fmt, accounts, go, onChanged, onBack }: { statement: BankStatement | null; fmt: Fmt; accounts: Account[]; go: Go; onChanged: () => void; onBack: () => void }) {
  const frame = useRef<HTMLDivElement>(null);
  useFit(frame);
  return (
    <div ref={frame} style={{ display: 'flex', flexDirection: 'column' }}>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr auto 1fr', alignItems: 'center', gap: 12, marginBottom: 12 }}>
        <div><button className="btn" onClick={onBack}>← Back to statements</button></div>
        <h1 style={{ margin: 0, minWidth: 0, maxWidth: '65vw', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'center' }} title={statement?.filename}>{statement ? `Lines of ${statement.filename}` : 'Lines waiting for a decision'}</h1>
        <span />
      </div>
      <Lines statement={statement} fmt={fmt} accounts={accounts} go={go} onChanged={onChanged} />
    </div>
  );
}

function Lines({ statement, fmt, accounts, go, onChanged }: { statement: BankStatement | null; fmt: Fmt; accounts: Account[]; go: Go; onChanged: () => void }) {
  const can = useCan()('bank.write');
  const q = statement ? `statementId=${statement.id}` : 'state=new';
  const lines = useGet<{ total: number; lines: BankLine[] }>(`/api/bank/lines?${q}&limit=500`);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState<{ id: string; how: 'match' | 'code' | 'ignore' } | null>(null);
  const done = (msg: string) => { toast(msg); setActive(null); lines.reload(); onChanged(); };
  const undo = async (l: BankLine) => { try { await api('POST', `/api/bank/lines/${l.id}/undo`); done('Undone.'); } catch (e) { fail(e, setError); } };
  return (
    <div className="card" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', marginBottom: 0 }}>
      <Err msg={error ?? lines.error} />
      {!lines.data ? <p className="muted">Loading…</p> : lines.data.lines.length === 0 ? <p className="muted">Nothing here.</p> :
        <div className="scrolltable" style={{ marginTop: 0 }}><table><thead><tr><th>Date</th><th>Description</th><th className="num">Amount</th><th>Decision</th><th /></tr></thead><tbody>
          {lines.data.lines.map((l) => (
            <Fragment key={l.id}>
              <tr>
                <td style={{ whiteSpace: 'nowrap' }}>{l.date}</td><td>{l.description}</td><td className="num" style={{ whiteSpace: 'nowrap' }}>{fmt(l.amount)}</td>
                <td style={{ whiteSpace: 'nowrap' }}>{stateChip(l.state)}{' '}
                  {l.match && <span className="muted">{l.match.kind === 'payment' ? 'payment' : 'bill payment'} #{l.match.number} · {l.match.party}</span>}
                  {l.entry && <button className="btn" style={{ marginLeft: 4 }} onClick={() => go('journal', { entryId: l.entry!.id })}>{l.entry.number ? `Entry #${l.entry.number} (${l.entry.status})` : 'Draft entry'}</button>}
                  {l.note && <span className="muted"> {l.note}</span>}</td>
                <td style={{ whiteSpace: 'nowrap', textAlign: 'right' }}><div style={{ display: 'inline-flex', gap: 6 }}>
                  {l.state === 'new' && <>
                    <button className="btn" disabled={!can} onClick={() => setActive({ id: l.id, how: 'match' })}>Match</button>
                    <button className="btn" disabled={!can} onClick={() => setActive({ id: l.id, how: 'code' })}>Make entry</button>
                    <button className="btn" disabled={!can} onClick={() => setActive({ id: l.id, how: 'ignore' })}>Ignore</button></>}
                  {l.state !== 'new' && <button className="btn" disabled={!can || l.entry?.status === 'posted'} title={l.entry?.status === 'posted' ? 'The entry is posted; reverse it in the journal instead' : ''} onClick={() => void undo(l)}>Undo</button>}
                </div></td></tr>
              {active?.id === l.id && <tr><td colSpan={5}>
                {active.how === 'match' && <MatchPanel line={l} fmt={fmt} onDone={done} onCancel={() => setActive(null)} />}
                {active.how === 'code' && <CodePanel line={l} accounts={accounts} onDone={done} onCancel={() => setActive(null)} />}
                {active.how === 'ignore' && <IgnorePanel line={l} onDone={done} onCancel={() => setActive(null)} />}
              </td></tr>}
            </Fragment>))}
        </tbody></table></div>}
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
      <button className="btn cancel" style={{ marginTop: 6 }} onClick={onCancel}>Cancel</button>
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
        <button className="btn primary" disabled={!accountId} onClick={() => void go()}>Make the draft</button><button className="btn cancel" onClick={onCancel}>Cancel</button>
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
        <button className="btn primary" disabled={!reason.trim()} onClick={() => void go()}>Ignore</button><button className="btn cancel" onClick={onCancel}>Cancel</button>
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
  const [pdf, setPdf] = useState<{ base64: string; rows: string[][]; rowCount: number; mode: 'columns' | 'lines'; notes: string[] } | null>(null);
  const [mapping, setMapping] = useState<BankMappingInput | null>(null);
  const [opening, setOpening] = useState('');
  const [closing, setClosing] = useState('');
  const [skipDuplicates, setSkipDuplicates] = useState(false);
  const [gapReason, setGapReason] = useState('');
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  // the wizard fills the window from where it starts down to the page's bottom margin, so its buttons always sit at the very bottom
  const frame = useRef<HTMLDivElement>(null);
  useFit(frame);
  const [confirmed, setConfirmed] = useState(false);
  const [preview, setPreview] = useState<BankPreview | null>(null);
  const [checked, setChecked] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [problems, setProblems] = useState<Issue[]>([]);
  const [busy, setBusy] = useState(false);
  const delimiter = useMemo(() => guessDelimiter(csv), [csv]);
  const rows = useMemo(() => (pdf ? pdf.rows.slice(0, 40) : csv ? splitRows(csv, delimiter, 12) : []), [csv, delimiter, pdf]);
  const width = Math.max(0, ...rows.map((r) => r.length));
  const account = choices.find((a) => a.id === accountId);
  const request = () => ({ accountId, filename, ...(pdf ? { pdfBase64: pdf.base64 } : { csv }), mapping: mapping!, openingBalance: opening.trim() || null, closingBalance: closing.trim() || null, skipDuplicates, gapReason: gapReason.trim() || null });
  const key = JSON.stringify(mapping) + accountId + csv.length + (pdf?.base64.length ?? 0) + opening + closing + skipDuplicates + gapReason;
  const pick = async (f: File | undefined) => {
    if (!f) return;
    setPreview(null); setError(null); setProblems([]); setPdf(null); setCsv('');
    const isPdf = /\.pdf$/i.test(f.name) || f.type === 'application/pdf';
    if (f.size > (isPdf ? 10 : 5) * 1024 * 1024) { setError(`The file is larger than ${isPdf ? 10 : 5} MB. Download a shorter period.`); return; }
    if (isPdf) {
      setBusy(true);
      try {
        const base64 = await fileBase64(f);
        const r = await api<{ rows: string[][]; rowCount: number; mode: 'columns' | 'lines'; mapping: BankMappingInput | null; notes: string[]; hints: { opening: { amount: string } | null; closing: { amount: string } | null } | null }>('POST', '/api/bank/pdf', { pdfBase64: base64 });
        setPdf({ base64, rows: r.rows, rowCount: r.rowCount, mode: r.mode, notes: r.notes }); setFilename(f.name);
        setMapping(r.mode === 'lines' && r.mapping ? r.mapping : guessPdfMapping(r.rows));
        // what the statement says about its own balances is offered, not imposed: change it if the paper says otherwise
        if (r.mode === 'lines') { setOpening(r.hints?.opening?.amount ?? ''); setClosing(r.hints?.closing?.amount ?? ''); }
      } catch (e) { fail(e, setError, setProblems); } finally { setBusy(false); }
      return;
    }
    const text = await fileText(f);
    setCsv(text); setFilename(f.name);
    setMapping(guessMapping(splitRows(text, guessDelimiter(text), 3)));
  };
  const check = async () => {
    setBusy(true); setError(null); setProblems([]);
    try { const r = await api<BankPreview>('POST', '/api/bank/statements/preview', request()); setPreview(r); setChecked(key); setStep(2); } catch (e) { fail(e, setError, setProblems); setPreview(null); } finally { setBusy(false); }
  };
  const recheck = async () => {
    setBusy(true); setError(null); setProblems([]);
    try { const r = await api<BankPreview>('POST', '/api/bank/statements/preview', request()); setPreview(r); setChecked(key); } catch (e) { fail(e, setError, setProblems); } finally { setBusy(false); }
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
  const gapIssue = preview?.issues.some((i) => i.path === 'gap') || !!gapReason;
  const dupIssue = preview?.issues.some((i) => /already in the books/.test(i.message)) || skipDuplicates;
  const steps = ['File and options', 'Preview', 'Verify', 'Import'];
  return (
    <div ref={frame} style={{ display: 'flex', flexDirection: 'column', minHeight: 420 }}>
      <div className="row"><h1>Import a statement</h1><span className="spacer" /><button className="btn cancel" onClick={onCancel}>Cancel</button></div>
      <ol aria-label="Steps" style={{ display: 'flex', gap: 8, listStyle: 'none', padding: 0, margin: '4px 0 14px', flexWrap: 'wrap' }}>
        {steps.map((t, i) => (
          <li key={t} aria-current={step === i + 1 ? 'step' : undefined} style={{ padding: '4px 12px', borderRadius: 99, border: '1px solid var(--line)', fontWeight: step === i + 1 ? 700 : 400, opacity: step < i + 1 ? 0.55 : 1 }}>
            {step > i + 1 ? '✓ ' : `${i + 1}. `}{t}
          </li>))}
      </ol>
      <Err msg={error} issues={problems} />

      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', paddingRight: 4 }}>
      {step === 1 && <>
        <p className="sub">Choose the account and the file (CSV or PDF). The statement must add up to the cent before anything is saved: opening balance plus every line equals the closing balance.</p>
        <div className="card">
          <b>Account and file</b>
          <div className="row" style={{ alignItems: 'flex-end', marginTop: 8 }}>
            <div><label className="f">Account</label><select value={accountId} onChange={(e) => { setAccountId(e.target.value); setPreview(null); }}><option value="">Choose…</option>{choices.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}{a.type === 'liability' ? ' (card)' : ''}</option>)}</select><div className="muted" style={{ fontSize: 12, marginTop: 4 }}>Only bank, cash and card accounts are listed: assets, or liabilities for a card. An account created as another type will not appear.</div></div>
            <div><label className="f">CSV or PDF file</label><input type="file" accept=".csv,.txt,.pdf,text/csv,application/pdf" onChange={(e) => void pick(e.target.files?.[0])} /></div>
          </div>
        </div>
      {pdf?.mode === 'lines' && (
        <div className="card">
          <b>Read as statement lines</b>
          <p className="muted" style={{ margin: '4px 0 8px' }}>This PDF lists each transaction on one line under credit and debit headings, so there are no columns to choose. {pdf.rowCount} transaction{pdf.rowCount === 1 ? '' : 's'} found. The next step shows them, and the statement must still add up.</p>
          {pdf.notes.map((n, i) => <div key={i} className="muted">ℹ {n}</div>)}
        </div>
      )}
      {mapping && rows.length > 0 && pdf?.mode !== 'lines' && (
        <div className="card">
          <b>How to read the file</b>
          {pdf && pdf.notes.map((n, i) => <p key={i} className="muted" style={{ margin: '4px 0' }}>ℹ {n}</p>)}
          {pdf && <p className="muted" style={{ margin: '4px 0' }}>This is the text of the PDF laid out as a table. Rows that do not start with a date (titles, addresses, footnotes) are left out; if a real transaction is lost, the statement will not add up and you will be told.{pdf.rowCount > pdf.rows.length ? ` Showing the first ${pdf.rows.length} of ${pdf.rowCount} rows.` : ''}</p>}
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
            <b>Balances on the statement (optional when the file has a running balance)</b>
            <p className="muted" style={{ margin: '4px 0 8px' }}>{account?.type === 'liability' ? 'For a card, type what you owed, as printed.' : 'As printed on the statement.'} {mapping.balanceColumn !== null ? 'The file has a running balance, so these can be left empty; typing them is the strongest proof.' : 'This file has no running balance, so both are needed.'}</p>
            <div className="row" style={{ alignItems: 'flex-end', flexWrap: 'wrap' }}>
              <div><label className="f">Opening balance</label><input value={opening} onChange={(e) => setOpening(e.target.value)} inputMode="decimal" style={{ width: 130 }} /></div>
              <div><label className="f">Closing balance</label><input value={closing} onChange={(e) => setClosing(e.target.value)} inputMode="decimal" style={{ width: 130 }} /></div>
            </div>
          </div>
        )}
      </>}

      {step === 2 && preview && <div style={{ height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        <p className="sub">This is what the file says, as the account sees it: money in is plus, money out is minus (for a card, a purchase is minus because it raises what you owe).</p>
        <div className="card" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
          {preview.ok ? <div className="banner ok">{preview.lineCount} line{preview.lineCount === 1 ? '' : 's'} read, {preview.periodFrom} to {preview.periodTo}. Nothing has been saved.</div>
            : <div className="banner err">This file cannot be imported yet.{preview.issues.map((i, k) => <div key={k}>• {i.message}</div>)}</div>}
          {preview.notes.map((n, i) => <div key={i} className="muted">ℹ {n}</div>)}
          {!preview.ok && (dupIssue || gapIssue) && (
            <div style={{ margin: '8px 0' }}>
              {dupIssue && <label className="muted" style={{ display: 'block' }}><input type="checkbox" checked={skipDuplicates} onChange={(e) => setSkipDuplicates(e.target.checked)} /> Skip lines already imported from an overlapping statement</label>}
              {gapIssue && <div style={{ marginTop: 6 }}><label className="f">This statement does not start where the last one ended. Why?</label><input style={{ width: '100%' }} maxLength={300} value={gapReason} onChange={(e) => setGapReason(e.target.value)} /></div>}
              <button className="btn" style={{ marginTop: 8 }} disabled={busy} onClick={() => void recheck()}>Check again</button>
            </div>)}
          {preview.lines.length > 0 && <div className="scrolltable"><table style={{ marginTop: 0 }}><thead><tr><th>#</th><th>Date</th><th>Description</th><th className="num">Amount</th><th className="num">Balance</th><th /></tr></thead><tbody>
            {preview.lines.map((l) => <tr key={l.seq}><td>{l.seq}</td><td>{l.date}</td><td>{l.description}</td><td className="num">{fmt(l.amount)}</td><td className="num">{l.balance === null ? '' : fmt(l.balance)}</td><td>{l.duplicate && <span className="chip rev">already imported</span>}</td></tr>)}
          </tbody></table></div>}
          {preview.lineCount > preview.linesShown && <div className="muted">Showing the first {preview.linesShown} of {preview.lineCount}.</div>}
        </div>
      </div>}

      {step === 3 && preview && ready && <>
        <p className="sub">Compare these figures with your statement. They are worked out from the lines above, not copied from the file.</p>
        <div className="card">
          <table><tbody>
            <tr><td>Account</td><td><b>{preview.account.code} {preview.account.name}</b></td></tr>
            <tr><td>Period</td><td><b>{preview.periodFrom} → {preview.periodTo}</b></td></tr>
            <tr><td>Opening balance</td><td className="num"><b>{fmt(preview.opening ?? '0')}</b></td></tr>
            <tr><td>{preview.lineCount} line{preview.lineCount === 1 ? '' : 's'} (money in minus money out)</td><td className="num"><b>{fmt(String(addMoney(preview.opening ?? '0', preview.closing ?? '0')))}</b></td></tr>
            <tr><td>Closing balance</td><td className="num"><b>{fmt(preview.closing ?? '0')}</b></td></tr>
          </tbody></table>
          <div className="banner ok" style={{ marginTop: 10 }}>It adds up: opening balance plus the lines equals the closing balance, to the cent.</div>
          {preview.previousClosing !== null && <div className="muted">The previous statement for this account closed at {fmt(preview.previousClosing)}{preview.previousClosing === preview.opening ? ', which is where this one starts.' : '; the reason you gave for the difference is kept with this statement.'}</div>}
          {preview.duplicateCount > 0 && <div className="muted">{preview.duplicateCount} line{preview.duplicateCount === 1 ? '' : 's'} already in the books from an earlier statement will be skipped.</div>}
          <label style={{ display: 'block', marginTop: 12 }}><input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> The opening balance, closing balance and period match my statement.</label>
        </div>
      </>}

      {step === 4 && preview && ready && <>
        <div className="card">
          <b>Ready to import</b>
          <p style={{ margin: '8px 0' }}>{preview.lineCount - preview.duplicateCount} line{preview.lineCount - preview.duplicateCount === 1 ? '' : 's'} from <b>{filename}</b> into <b>{preview.account.code} {preview.account.name}</b>. The original file is kept with the statement.</p>
          <p className="muted" style={{ margin: 0 }}>Nothing is posted to your books by importing. Each line then waits for you to match it, make a draft entry, or ignore it.</p>
        </div>
      </>}
      </div>
      <div className="row" style={{ borderTop: '1px solid var(--line)', paddingTop: 12, marginTop: 12 }}>
        <button className="btn" style={{ visibility: step === 1 ? 'hidden' : 'visible' }} onClick={() => setStep((step - 1) as 1 | 2 | 3)}>Back</button>
        <span className="spacer" />
        {step === 1 && <button className="btn primary" disabled={busy || !accountId || !mapping || (!csv && !pdf)} onClick={() => void check()}>Next: preview</button>}
        {step === 2 && <button className="btn primary" disabled={!ready} title={ready ? '' : 'Fix the problems first'} onClick={() => { setConfirmed(false); setStep(3); }}>Next: verify</button>}
        {step === 3 && <button className="btn primary" disabled={!confirmed} onClick={() => setStep(4)}>Next: import</button>}
        {step === 4 && <button className="btn primary" disabled={busy} onClick={() => void run()}>Import the statement</button>}
      </div>
    </div>
  );
}

/** closing minus opening, shown as the sum of the lines; both are canonical decimals from the engine, so this is only for display */
function addMoney(opening: string, closing: string): string {
  const scale = (v: string) => { const [i, f = ''] = v.replace('-', '').split('.'); const n = BigInt(i + f.padEnd(6, '0').slice(0, 6)); return v.startsWith('-') ? -n : n; };
  const d = scale(closing) - scale(opening);
  const abs = d < 0n ? -d : d;
  const t = abs.toString().padStart(7, '0');
  const out = `${t.slice(0, -6)}.${t.slice(-6)}`.replace(/\.?0+$/, '');
  return (d < 0n ? '-' : '') + (out || '0');
}
