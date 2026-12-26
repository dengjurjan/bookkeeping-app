// M10a: bank and card statements. Nothing here decides anything: the engine reads the file, proves the statement adds up, and refuses
// every decision it should refuse. These screens show what it says, in the order a person works: choose, check, import, decide.
import { SortTable } from './SortTable.tsx';
import { Toggle } from './Toggle.tsx';
import { fd } from './dates.tsx';
import { Modal, ModalActions } from './Modal.tsx';
import { ListBar, NoMatches, matches, useSearch } from './ListBar.tsx';
import { confirmBox } from './Confirm';
import { checkStatementSetup, readVenmo, similarLineIds } from '@shared';
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  api, downloadFile,
  type Account, type BankLine, type BankMappingInput, type BankPreview, type BankStatement, type BankSuggestion, type Issue,
} from './api.ts';
import { toast } from './Toast.tsx';
import { useCan } from './Auth.tsx';
import { Err, fail, useGet, type Fmt, type Go } from './Sales.tsx';
import { useFit } from './fit.ts';
import { FitCard } from './FitCard.tsx';
import { GroupNameInput } from './GroupNameInput.tsx';
import { AccountCodeInput, formatCode } from './AccountCodeInput.tsx';
import { DataList } from './DataTable.tsx';
import { useExtraCrumbs } from './Crumbs.tsx';
import { Combobox, type ComboOption } from './Combobox.tsx';
import { Field, issueAt } from './Field.tsx';
import { freeCode, suggestCode, typeForCode, useStatementDrop, type KnownAccount } from './StatementDrop.tsx';
import { takeHandedOff } from './handoff.ts';
import { BankRules } from './BankRules.tsx';
import { Reconcile } from './Reconcile.tsx';
import { BankFilters, NO_BANK_FILTER, bankFilterCount, passesBankFilter, type BankFilter } from './BankFilters.tsx';
import { FilterButton } from './Filters.tsx';
import { useSavedFilter } from './savedFilter.ts';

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

/**
 * The date order, when the dates themselves settle it: a four-digit year first means year-month-day, and a day above 12 in the middle or at
 * the front shows which of day-month and month-day it is. If every date could be read either way, nothing is guessed (so the preview asks).
 */
function dateOrderOf(values: string[]): 'ymd' | 'dmy' | 'mdy' | null {
  let ymd = false, dmy = false, mdy = false;
  for (const v of values) {
    const m = /^\s*(\d{1,4})[-/.\s](\d{1,2})[-/.\s](\d{1,4})/.exec(v);
    if (!m) continue;
    if (m[1]!.length === 4) ymd = true;
    else if (Number(m[2]) > 12) mdy = true;
    else if (Number(m[1]) > 12) dmy = true;
  }
  const found = [ymd && 'ymd', dmy && 'dmy', mdy && 'mdy'].filter(Boolean) as ('ymd' | 'dmy' | 'mdy')[];
  return found.length === 1 ? found[0]! : null;
}

/** Suggests columns from the header words. Only a starting point the person confirms; the statement's totals prove it. `card`: a plus is a charge. */
function guessMapping(rows: string[][], card = false): BankMappingInput {
  const head = (rows[0] ?? []).map((h) => h.toLowerCase());
  const find = (...w: string[]) => head.findIndex((h) => w.some((x) => h.includes(x)));
  // when a file has both, the date the bank counted it (clearing, posting) is the one a statement follows, not the date it was bought
  const date = [find('clearing', 'posting', 'posted', 'booking', 'buchung'), find('date', 'datum', 'fecha')].find((i) => i >= 0) ?? -1;
  const desc = find('descr', 'text', 'detail', 'memo', 'payee', 'merchant', 'narrat', 'reference');
  const bal = find('balance', 'saldo');
  const out = find('debit', 'withdraw', 'paid out', 'money out', 'ausgang', 'out');
  const inn = find('credit', 'deposit', 'paid in', 'money in', 'eingang', 'in');
  const amt = find('amount', 'betrag', 'value');
  return {
    skipRows: 1, dateColumn: Math.max(date, 0), dateFormat: dateOrderOf(rows.slice(1).map((r) => r[Math.max(date, 0)] ?? '')) ?? 'ymd', descriptionColumns: [desc >= 0 ? desc : 1],
    amount: out >= 0 && inn >= 0 && out !== inn && amt < 0 ? { kind: 'split', outColumn: out, inColumn: inn } : { kind: 'signed', column: Math.max(amt, 2), positiveIs: card ? 'out' : 'in' },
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

export function BankScreen({ fmt, accounts, go, params, onAccountsChanged }: { fmt: Fmt; accounts: Account[]; go: Go; onAccountsChanged?: () => void; params?: { statementId?: string; view?: string; create?: number } }) {
  const [mode, setMode] = useState<'list' | 'import' | 'rules' | 'reconcile' | 'twice'>(params?.create ? 'import' : 'list');
  const [open, setOpen] = useState<string | null>(params?.statementId ?? null);
  const [onlyWaiting, setOnlyWaiting] = useState(params?.view === 'waiting');
  const can = useCan();
  const statements = useGet<BankStatement[]>('/api/bank/statements');
  const twice = useGet<Twice[]>('/api/bank/twice');
  const [needle, setNeedle] = useSearch();
  const [bfilter, setBfilter] = useSavedFilter<BankFilter>('bank', NO_BANK_FILTER);
  const [bfiltering, setBfiltering] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // a statement dropped on the page: the engine says which account it is for (or one is made), and the wizard starts with it
  const [start, setStart] = useState<{ file: File; accountId: string } | null>(null);
  const [made, setMade] = useState<Account[]>([]);
  const withMade = [...accounts, ...made.filter((m) => !accounts.some((a) => a.id === m.id))];
  const drop = useStatementDrop({
    enabled: can('bank.write') && mode === 'list' && !open && !onlyWaiting, accounts: withMade, onAccountsChanged,
    onStart: ({ file, accountId, account }) => { if (account) setMade((m) => [...m, account]); setStart({ file, accountId }); setMode('import'); },
  });
  // a statement sent over from Documents: it starts the same way a dropped one does (the account is worked out, the wizard opens)
  const sent = useRef(false);
  useEffect(() => { if (sent.current) return; sent.current = true; const f = takeHandedOff(); if (f) drop.open(f); }, [drop]);
  if (mode === 'import') return <ImportWizard fmt={fmt} accounts={withMade} start={start ?? undefined} onCancel={() => { setMode('list'); setStart(null); }} onDone={(id) => { setMode('list'); setStart(null); setOpen(id); statements.reload(); }} />;
  if (mode === 'rules') return <BankRules fmt={fmt} accounts={accounts} onBack={() => setMode('list')} />;
  if (mode === 'reconcile') return <Reconcile fmt={fmt} accounts={accounts} go={go} onBack={() => setMode('list')} />;
  if (mode === 'twice') return <EnteredTwice fmt={fmt} onBack={() => { setMode('list'); twice.reload(); statements.reload(); }} />;
  const remove = async (s: BankStatement) => {
    if (!await confirmBox(`Remove “${s.filename}”? Its ${s.lineCount} lines go away and the file can be imported again. Nothing in your books changes.`)) return;
    try { await api('DELETE', `/api/bank/statements/${s.id}`); toast('Statement removed.'); if (open === s.id) setOpen(null); statements.reload(); } catch (e) { fail(e, setError); }
  };
  const current = statements.data?.find((s) => s.id === open) ?? null;
  if (current || onlyWaiting) return <LinesPage statement={current} fmt={fmt} accounts={accounts} go={go} onChanged={statements.reload} onAccountsChanged={onAccountsChanged} onBack={() => { setOpen(null); setOnlyWaiting(false); }} />;
  return (
    <div {...drop.zone}>
      {drop.overlay}{drop.chooser}
      <h1 className="sronly">Bank</h1>
      <ListBar query={needle} onQuery={setNeedle} what="statements" lead={<FilterButton count={bankFilterCount(bfilter)} open={bfiltering} onClick={() => setBfiltering(!bfiltering)} />} tip="Bring in what the bank says happened, then match each line to what is already in your books, turn it into a draft entry, or set it aside with a reason. Nothing posts by itself.">
        {!!twice.data?.length && <button className="btn" style={{ whiteSpace: 'nowrap' }} onClick={() => setMode('twice')} title="Payments entered once from each statement: pick the copies to remove">Entered twice ({twice.data.length})</button>}
        <button className="btn" onClick={() => setMode('reconcile')} title="Check a bank or cash account against the statement's ending balance, line by line">Reconcile</button>
        <button className="btn" onClick={() => setMode('rules')} title="Plain-words rules that suggest an account for lines you see often">Matching rules</button>
      </ListBar>
      {bfiltering && <BankFilters statements={statements.data ?? []} filter={bfilter} onChange={setBfilter} onClose={() => setBfiltering(false)} />}
      <Err msg={error ?? statements.error} />
      <FitCard>
        {!statements.data ? <span className="muted">Loading…</span> : statements.data.length === 0
          ? <p className="muted" style={{ margin: 0 }}>No statements yet. Drop a CSV, OFX or PDF statement anywhere on this page: it works out which account it belongs to (and creates one if needed) and starts the import.</p>
          : <DataList inline={false} rowKey={(s) => s.id} isSelected={(s) => open === s.id} empty={needle.trim() ? <>Nothing matches “{needle.trim()}”.</> : <>No statements match the filters.</>}
            rows={statements.data.filter((s) => passesBankFilter(s, bfilter) && matches(needle, s.account, s.filename, s.periodFrom, fd(s.periodFrom), s.periodTo, fd(s.periodTo), s.counts.new > 0 ? 'waiting' : 'all decided'))}
            columns={[
            { key: 'c0', header: 'Account', sort: 'text', value: (s) => s.account, cell: (s) => <>{s.account}</> },
            { key: 'c1', header: 'File', sort: 'text', value: (s) => s.filename, cell: (s) => <>{s.filename}</> },
            { key: 'c2', header: 'Period', sort: 'date', value: (s) => s.periodFrom, cell: (s) => <>{fd(s.periodFrom)} → {fd(s.periodTo)}</> },
            { key: 'c3', header: 'Opening', align: 'right', sort: 'amount', value: (s) => s.opening, cell: (s) => <>{fmt(s.opening)}</> },
            { key: 'c4', header: 'Closing', align: 'right', sort: 'amount', value: (s) => s.closing, cell: (s) => <>{fmt(s.closing)}</> },
            { key: 'c5', header: 'Lines', align: 'right', cell: (s) => <>{s.lineCount}{s.skippedCount ? ` (+${s.skippedCount} repeated)` : ''}</> },
            { key: 'c6', header: 'Waiting', cell: (s) => <>{s.counts.new > 0 ? <span className="chip draft">{s.counts.new} waiting</span> : s.counts.reversed === 0 ? <span className="chip posted">all decided</span> : null}{s.counts.reversed > 0 && <span className="chip rev" title="Lines whose entry was posted and then reversed: open the lines to release them"> {s.counts.reversed} entry reversed</span>}</> },
            { key: 'c7', style: { whiteSpace: 'nowrap', textAlign: 'right' }, cell: (s) => <><div style={{ display: 'inline-flex', gap: 6 }}>
                  <button className="btn" onClick={() => { setOnlyWaiting(false); setOpen(s.id); }}>Lines</button>
                  <button className="btn" onClick={() => downloadFile(`/api/bank/statements/${s.id}/file`, s.filename).catch((e) => fail(e, setError))}>Original</button>
                  <button data-icon="trash" aria-label="Remove" className="btn" disabled={!can('bank.write') || !s.removable} title={!s.removable ? 'Undo the decisions on its lines first' : can('bank.write') ? '' : 'Your role cannot remove statements'} onClick={() => void remove(s)}>Remove</button>
                </div></> },
            ]} />}
      </FitCard>
    </div>
  );
}

// ================================================================== payments entered twice
type TwiceSide = { entryId: string; number: number | null; status: string; date: string; description: string; account: string; amount: string };
type Twice = { keep: TwiceSide; drop: TwiceSide; sameAccounts: boolean };

/** Nothing is ticked to begin with: a refund or a second real payment can look the same, and only the person knows. */
function EnteredTwice({ fmt, onBack }: { fmt: Fmt; onBack: () => void }) {
  const list = useGet<Twice[]>('/api/bank/twice');
  const can = useCan();
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useExtraCrumbs(['Entered twice'], onBack);
  const frame = useRef<HTMLDivElement>(null);
  useFit(frame);
  const rows = list.data ?? [];
  const chosen = rows.filter((p) => ticked.has(p.drop.entryId));
  const flip = (id: string) => setTicked((cur) => { const next = new Set(cur); if (!next.delete(id)) next.add(id); return next; });
  const side = (x: TwiceSide) => <><div>{x.description}</div><div className="muted">{x.account} · {fd(x.date)} · {x.number === null ? 'draft' : `entry #${x.number}`}</div></>;
  const fix = async () => {
    if (!await confirmBox(`Remove ${chosen.length} second cop${chosen.length === 1 ? 'y' : 'ies'}? A posted copy is reversed and a draft copy is deleted. Its statement line is linked to the entry you keep.`)) return;
    setBusy(true); setError(null);
    try {
      const r = await api<{ reversed: number; deleted: number }>('POST', '/api/bank/twice/fix', { pairs: chosen.map((p) => ({ keepEntryId: p.keep.entryId, dropEntryId: p.drop.entryId })) });
      toast(`Removed ${r.reversed + r.deleted} second cop${r.reversed + r.deleted === 1 ? 'y' : 'ies'}.`);
      setTicked(new Set()); list.reload();
    } catch (e) { fail(e, setError); list.reload(); } finally { setBusy(false); }
  };
  return (
    <div ref={frame} style={{ display: 'flex', flexDirection: 'column' }}><div className="card" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', marginBottom: 0 }}>
      <h1 className="sronly">Entered twice</h1>
      <Err msg={error ?? list.error} />
      {!list.data ? <span className="muted">Loading…</span> : rows.length === 0 ? <p className="muted">No payment is entered twice.</p> : <>
        <p className="muted" style={{ marginTop: 0 }}>Each row is one payment that has two entries. Tick the ones that are the same money; leave refunds and separate payments alone.</p>
        <div className="scrolltable" style={{ marginTop: 0 }}><SortTable><thead><tr>
          <th><input type="checkbox" aria-label="Tick all" checked={chosen.length === rows.length} onChange={(e) => setTicked(new Set(e.target.checked ? rows.map((p) => p.drop.entryId) : []))} /></th>
          <th className="num">Amount</th><th>Keep</th><th>Remove</th></tr></thead><tbody>
          {rows.map((p) => <tr key={p.drop.entryId}>
            <td><input type="checkbox" aria-label={`Remove the copy of ${fmt(p.drop.amount)} on ${fd(p.drop.date)}`} checked={ticked.has(p.drop.entryId)} onChange={() => flip(p.drop.entryId)} /></td>
            <td className="num" style={{ whiteSpace: 'nowrap' }}>{fmt(p.drop.amount)}</td><td>{side(p.keep)}</td><td>{side(p.drop)}{!p.sameAccounts && <span className="chip draft" title="The two entries do not name the same two accounts. Check this one before ticking it.">Check: different account named</span>}</td></tr>)}
        </tbody></SortTable></div></>}
      <div className="row" style={{ marginTop: 12 }}>
        <button data-icon="x" title="Cancel" aria-label="Cancel" className="btn cancel" onClick={onBack}>Cancel</button><span className="spacer" />
        {rows.length > 0 && <><span className="muted">{chosen.length} of {rows.length} ticked</span>
          <button className="btn primary" disabled={busy || !can('bank.write') || !can('entries.write') || chosen.length === 0} onClick={() => void fix()}>{busy ? 'Working…' : 'Remove ticked copies'}</button></>}
      </div>
    </div></div>
  );
}

// ================================================================== deciding about lines
/** The lines of one statement, or every line still waiting, as a page of their own with the table filling the height. */
function LinesPage({ statement, fmt, accounts, go, onChanged, onAccountsChanged, onBack }: { statement: BankStatement | null; fmt: Fmt; accounts: Account[]; go: Go; onChanged: () => void; onAccountsChanged?: () => void; onBack: () => void }) {
  const frame = useRef<HTMLDivElement>(null);
  useFit(frame);
  const can = useCan()('bank.write');
  const [suggesting, setSuggesting] = useState(false);
  useExtraCrumbs([statement ? `Lines of ${statement.filename}` : 'Lines waiting for a decision'], onBack);
  const waiting = statement ? statement.counts.new : 1;
  return (
    <div ref={frame} style={{ display: 'flex', flexDirection: 'column' }}>
      <div style={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr) auto', alignItems: 'center', gap: 12, marginTop: 12, marginBottom: 12 }}>
        <div><button data-icon="back" title="Back" aria-label="Back" className="btn" onClick={onBack}>← Back</button></div>
        <span /><h1 className="sronly" title={statement?.filename}>{statement ? `Lines of ${statement.filename}` : 'Lines waiting for a decision'}</h1>
        <div style={{ textAlign: 'right' }}>
          {!suggesting && <button className="btn primary" style={{ whiteSpace: 'nowrap' }} disabled={!can || waiting === 0} title={!can ? 'Your role cannot decide bank lines' : waiting === 0 ? 'No lines are waiting' : 'Propose an account for every waiting line'} onClick={() => setSuggesting(true)}>Suggest entries</button>}
        </div>
      </div>
      {suggesting
        ? <Proposals statement={statement} fmt={fmt} accounts={accounts} onCancel={() => setSuggesting(false)} onDone={() => { setSuggesting(false); onChanged(); onAccountsChanged?.(); }} />
        : <Lines statement={statement} fmt={fmt} accounts={accounts} go={go} onChanged={onChanged} />}
    </div>
  );
}

function Lines({ statement, fmt, accounts, go, onChanged }: { statement: BankStatement | null; fmt: Fmt; accounts: Account[]; go: Go; onChanged: () => void }) {
  const can = useCan()('bank.write');
  const q = statement ? `statementId=${statement.id}` : 'state=open';
  const lines = useGet<{ total: number; lines: BankLine[] }>(`/api/bank/lines?${q}&limit=500`);
  const [error, setError] = useState<string | null>(null);
  const [needle, setNeedle] = useSearch();
  const [active, setActive] = useState<{ id: string; how: 'match' | 'code' | 'ignore' } | null>(null);
  const done = (msg: string) => { toast(msg); setActive(null); lines.reload(); onChanged(); };
  const undo = async (l: BankLine, message = 'Undone.') => { try { await api('POST', `/api/bank/lines/${l.id}/undo`); done(message); } catch (e) { fail(e, setError); } };
  const shown = (lines.data?.lines ?? []).filter((l) => matches(needle, l.date, fd(l.date), l.description, l.amount, fmt(l.amount), l.state, l.note, l.match?.party, l.entry?.number));
  return (
    <>
    <ListBar query={needle} onQuery={setNeedle} what="bank lines" tip="Decide each line: match a payment, make a draft entry, or set it aside." />
    <div className="card" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', marginBottom: 0 }}>
      <Err msg={error ?? lines.error} />
      {!lines.data ? <p className="muted">Loading…</p> : lines.data.lines.length === 0 ? <p className="muted">Nothing here.</p> : shown.length === 0 ? <NoMatches query={needle} /> :
        <DataList rowKey={(l) => l.id} rows={shown}
          detail={(l) => active?.id === l.id ? <>
            {active.how === 'match' && <MatchPanel line={l} fmt={fmt} go={go} onDone={done} onCancel={() => setActive(null)} />}
                {active.how === 'code' && <CodePanel line={l} accounts={accounts} onDone={done} onCancel={() => setActive(null)} />}
                {active.how === 'ignore' && <IgnorePanel line={l} onDone={done} onCancel={() => setActive(null)} />}
          </> : null}
          columns={[
          { key: 'c0', header: 'Date', style: { whiteSpace: 'nowrap' }, cell: (l) => <>{fd(l.date)}</> },
          { key: 'c1', header: 'Description', cell: (l) => <>{l.description}</> },
          { key: 'c2', header: 'Amount', align: 'right', style: { whiteSpace: 'nowrap' }, cell: (l) => <>{fmt(l.amount)}</> },
          { key: 'c3', header: 'Decision', style: { whiteSpace: 'nowrap' }, cell: (l) => <>{l.attention ? <span className="chip rev" title="The entry made from this line was posted and then reversed, so this line no longer stands for anything in your books. Release it to match it or make an entry again.">Entry reversed</span> : stateChip(l.state)}{' '}
                  {l.match && <span className="muted">{l.match.kind === 'payment' ? 'payment' : 'bill payment'} #{l.match.number} · {l.match.party}</span>}
                  {l.entry && <button className="btn" style={{ marginLeft: 4 }} onClick={() => go('journal', { entryId: l.entry!.id })}>{l.entry.fromReceipt ? 'Receipt: ' : ''}{l.entry.number ? `Entry #${l.entry.number} (${l.entry.status})` : 'Draft entry'}</button>}
                  {l.note && <span className="muted"> {l.note}</span>}</> },
          { key: 'c4', style: { whiteSpace: 'nowrap', textAlign: 'right' }, cell: (l) => <><div style={{ display: 'inline-flex', gap: 6 }}>
                  {l.state === 'new' && <>
                    <button className="btn" disabled={!can} onClick={() => setActive({ id: l.id, how: 'match' })}>Match</button>
                    <button className="btn" disabled={!can} onClick={() => setActive({ id: l.id, how: 'code' })}>Make entry</button>
                    <button className="btn" disabled={!can} onClick={() => setActive({ id: l.id, how: 'ignore' })}>Ignore</button></>}
                  {l.attention && <button data-icon="undo" className="btn primary" disabled={!can} title={can ? 'Lets go of the reversed entry (it and its reversal stay in your books) so the line waits for a decision again' : 'Your role cannot decide bank lines'} onClick={() => void undo(l, 'Released.')}>Release line</button>}
                  {l.state !== 'new' && !l.attention && <button data-icon="undo" aria-label="Undo" className="btn" disabled={!can || (l.entry?.status === 'posted' && !l.entry.fromReceipt)} title={l.entry?.status === 'posted' && !l.entry.fromReceipt ? 'The entry is posted; reverse it in the journal instead' : l.entry?.fromReceipt ? 'Lets go of the receipt. The receipt’s entry stays as it is.' : ''} onClick={() => void undo(l)}>Undo</button>}
                </div></> },
          ]} />}
      {lines.data && lines.data.total > lines.data.lines.length && <div className="muted">Showing the first {lines.data.lines.length} of {lines.data.total}. The search looks only at these.</div>}
    </div>
    </>
  );
}

type Proposed = {
  lineId: string; date: string; description: string; amount: string; action: 'match' | 'entry' | 'link';
  linkEntryId?: string; linkLineId?: string; duplicate?: boolean;
  match: { kind: 'payment' | 'bill_payment'; id: string; number: number | null; party: string } | null;
  accountId: string | null; newAccountKey: string | null; reason: string; confidence: 'high' | 'medium' | 'low'; source: 'rules' | 'apple'; rule: { id: string; name: string } | null;
};
type Assist = { status: 'used' | 'unavailable' | 'off' | 'nothing_to_ask'; placed: number; provider: 'apple' | 'anthropic' | 'openai' | null; reason: string | null };
const AI_NAME = { apple: 'Apple’s on-device model', anthropic: 'Anthropic', openai: 'OpenAI' } as const;
/** Adds an account of the person's own for one line. Nothing is created yet: like the proposed ones, it is made when the drafts are. */
function AddAccountModal({ line, taken, known, onAdd, onClose }: { line: { description: string; inbound: boolean }; taken: Set<string>; known: KnownAccount[]; onAdd: (a: Omit<ProposedAccount, 'key' | 'lines'>) => void; onClose: () => void }) {
  const [type, setType] = useState<ProposedAccount['type']>(line.inbound ? 'revenue' : 'expense');
  const [code, setCode] = useState(() => freeCode(line.inbound ? 'revenue' : 'expense', taken));
  const [codeEdited, setCodeEdited] = useState(false);
  const [typePicked, setTypePicked] = useState(false); // once the person chooses the type, a typed code no longer changes it
  const [name, setName] = useState('');
  const problem = !name.trim() ? 'Give the account a name' : !code.trim() ? 'Give the account a code' : taken.has(code.trim()) ? `Code ${formatCode(code.trim())} is already used by another account` : null;
  return (
    <Modal title="Add account" onClose={onClose} dismissible={false}>
      <p className="sub" style={{ marginTop: 0 }}>For “{line.description}”. The account is created when you make the draft entries, not before.</p>
      <form id="add-account-form" onSubmit={(e) => { e.preventDefault(); if (!problem) onAdd({ code: code.trim(), name: name.trim(), type }); }}>
        <div className="row" style={{ alignItems: 'flex-start', flexWrap: 'nowrap' }}>
          <div style={{ width: 140 }}><label className="f">Code</label><Field bare error={name.trim() && problem ? problem : undefined}><AccountCodeInput placeholder="####-####" aria-label="Code" value={code} maxLength={20} onChange={(v) => { setCode(v); setCodeEdited(v !== ''); const t = typePicked ? null : typeForCode(v); if (t && t !== 'equity') setType(t); }} style={{ width: '100%' }} /></Field></div>
          <div style={{ flex: 1, minWidth: 0 }}><label className="f">Name</label><GroupNameInput placeholder="Name" autoFocus accounts={known} value={name} maxLength={120} onChange={(v) => { setName(v); if (!codeEdited) setCode(suggestCode(v, type, known) ?? code); }} /></div>
          <div><label className="f">Type</label>
            <Combobox value={type} onChange={(v) => { const t = v as ProposedAccount['type']; setType(t); setTypePicked(true); if (!codeEdited) setCode(suggestCode(name, t, known) ?? freeCode(t, taken)); }}>
              {(['expense', 'revenue', 'asset', 'liability'] as const).map((t) => <option key={t} value={t}>{t.charAt(0).toUpperCase() + t.slice(1)}</option>)}
            </Combobox></div>
        </div>
        <ModalActions>
          <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose}>Cancel</button><span className="spacer" />
          <button type="submit" form="add-account-form" className="btn primary" disabled={!!problem}>Add account</button>
        </ModalActions>
      </form>
    </Modal>
  );
}

type ProposedAccount = { key: string; code: string; name: string; type: 'asset' | 'liability' | 'revenue' | 'expense'; lines: number };

/** The engine's proposal for every waiting line, to look through and change before anything is made. Only drafts are made; nothing is posted. */
function Proposals({ statement, fmt, accounts, onCancel, onDone }: { statement: BankStatement | null; fmt: Fmt; accounts: Account[]; onCancel: () => void; onDone: () => void }) {
  const [data, setData] = useState<{ newAccounts: ProposedAccount[]; proposals: Proposed[]; assist: Assist } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number; current: string | null } | null>(null);
  const [newAccts, setNewAccts] = useState<ProposedAccount[] | null>(null);
  const [pick, setPick] = useState<Record<string, string> | null>(null); // lineId -> 'skip' | 'match' | 'a:<id>' | 'n:<key>'
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<'lines' | 'accounts'>('lines');
  const [adding, setAdding] = useState<Proposed | null>(null); // the line an account is being added for
  const [manual, setManual] = useState<Record<string, true>>({}); // lines whose account the person chose by hand: never moved by a later change
  const [follows, setFollows] = useState<Record<string, string>>({}); // line -> the choice it was given because a similar line was changed
  const [onlyUnrecognized, setOnlyUnrecognized] = useState(false); // a view only: hidden lines keep their choice and are still made when you press the button
  const statementId = statement?.id;
  useEffect(() => {
    let live = true;
    type Result = { newAccounts: ProposedAccount[]; proposals: Proposed[]; assist: Assist };
    const fail = (e: unknown) => { if (live) setLoadError(e instanceof Error ? e.message : 'Failed to load'); };
    const poll = async (jobId: string) => {
      try {
        while (live) {
          const r = await api<{ done: boolean; total: number; processed: number; current: string | null; result: Result | null }>('GET', `/api/bank/proposals/${jobId}`);
          if (!live) return;
          if (r.done && r.result) {
            const d = r.result;
            setData(d); setNewAccts(d.newAccounts);
            setPick(Object.fromEntries(d.proposals.map((p) => [p.lineId, p.action === 'link' ? 'link' : p.duplicate ? 'skip' : p.action === 'match' ? 'match' : p.accountId ? `a:${p.accountId}` : `n:${p.newAccountKey}`])));
            return;
          }
          setProgress({ done: r.processed, total: r.total, current: r.current });
          await new Promise((res) => setTimeout(res, 350));
        }
      } catch (e) { fail(e); }
    };
    api<{ jobId: string; total: number }>('POST', '/api/bank/proposals/start', statementId ? { statementId } : {})
      .then((j) => { if (live) { setProgress({ done: 0, total: j.total, current: null }); void poll(j.jobId); } }).catch(fail);
    return () => { live = false; };
  }, [statementId]);
  const choices = accounts.filter((a) => !a.archived && !a.isControl);
  const baseOptions: ComboOption[] = [
    { value: 'skip', label: 'Leave for now' },
    ...(newAccts ?? []).map((n) => ({ value: `n:${n.key}`, label: `New: ${formatCode(n.code)} ${n.name}`, hint: n.type })),
    ...choices.map((a) => ({ value: `a:${a.id}`, label: `${formatCode(a.code)} ${a.name}`, hint: a.type })),
  ];
  /** The person chose an account for one line. Other undecided lines of the same merchant follow, by local matching only (no model, no request). */
  const choose = (lineId: string, value: string) => {
    if (!data || !pick) return;
    const nextPick = { ...pick, [lineId]: value };
    const nextManual = { ...manual, [lineId]: true as const };
    const nextFollows = { ...follows }; delete nextFollows[lineId];
    if (value.startsWith('a:') || value.startsWith('n:')) {
      const lockedFor = (p: Proposed) => nextManual[p.lineId] || p.rule !== null || nextPick[p.lineId] === 'link' || p.duplicate === true || (p.match !== null && nextPick[p.lineId] === 'match') || nextPick[p.lineId] === 'skip';
      const src = data.proposals.find((p) => p.lineId === lineId);
      if (src) {
        const cands = data.proposals.filter((p) => !lockedFor(p)).map((p) => ({ id: p.lineId, description: p.description, inbound: !p.amount.startsWith('-') }));
        for (const id of similarLineIds({ id: src.lineId, description: src.description, inbound: !src.amount.startsWith('-') }, cands)) {
          if (nextPick[id] !== value) { nextPick[id] = value; nextFollows[id] = value; }
        }
      }
    }
    setPick(nextPick); setManual(nextManual); setFollows(nextFollows);
  };
  const valueLabel = (v: string) => v.startsWith('n:') ? ((newAccts ?? []).find((n) => n.key === v.slice(2))?.name ?? 'the new account') : ((a) => a ? `${formatCode(a.code)} ${a.name}` : 'another account')(accounts.find((x) => `a:${x.id}` === v));
  // a line linked to an entry still to be made goes only while the other line is still being entered to this line's account
  const linkStands = (p: Proposed) => {
    if (pick![p.lineId] !== 'link' || !p.linkLineId) return true;
    const other = data!.proposals.find((x) => x.lineId === p.linkLineId);
    return !!other && pick![other.lineId] === `a:${other.accountId}`;
  };
  const chosen = data && pick ? data.proposals.filter((p) => pick[p.lineId] !== 'skip' && linkStands(p)) : [];
  const usedKeys = new Set(chosen.map((p) => (pick![p.lineId]!.startsWith('n:') ? pick![p.lineId]!.slice(2) : '')).filter(Boolean));
  const created = (newAccts ?? []).filter((n) => usedKeys.has(n.key));
  const editAcct = (key: string, patch: Partial<ProposedAccount>) => setNewAccts((cur) => (cur ?? []).map((n) => (n.key === key ? { ...n, ...patch } : n)));
  const apply = async () => {
    if (!data || !pick) return;
    setBusy(true); setError(null);
    try {
      const items = chosen.map((p) => {
        const v = pick[p.lineId]!;
        return v === 'link' ? { lineId: p.lineId, ...(p.linkEntryId ? { entryId: p.linkEntryId } : { linkLineId: p.linkLineId! }) }
          : v === 'match' ? { lineId: p.lineId, ...(p.match!.kind === 'payment' ? { paymentId: p.match!.id } : { billPaymentId: p.match!.id }) }
          : v.startsWith('n:') ? { lineId: p.lineId, newAccountKey: v.slice(2) } : { lineId: p.lineId, accountId: v.slice(2) };
      });
      const r = await api<{ drafts: number; matched: number; linked: number; newAccounts: number }>('POST', '/api/bank/proposals/apply', { newAccounts: created, items });
      toast(`Made ${r.drafts} draft entr${r.drafts === 1 ? 'y' : 'ies'}${r.matched ? `, matched ${r.matched}` : ''}${r.linked ? `, ${r.linked} already recorded` : ''}${r.newAccounts ? `, created ${r.newAccounts} account${r.newAccounts === 1 ? '' : 's'}` : ''}. Review and post them in the Journal.`);
      onDone();
    } catch (e) { fail(e, setError); } finally { setBusy(false); }
  };
  const conf = (c: Proposed['confidence']) => <span className={'chip ' + (c === 'high' ? 'posted' : c === 'medium' ? 'draft' : 'rev')}>{c === 'high' ? 'Sure' : c === 'medium' ? 'Likely' : 'Guess'}</span>;
  return (
    <div className="card" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', marginBottom: 0 }}>
      <Err msg={error ?? loadError} />
      {!data || !pick || !newAccts ? (loadError ? null : <div role="status" aria-live="polite" style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10, textAlign: 'center', minHeight: 0 }}>
        <div style={{ fontWeight: 600 }}>Looking through the lines…</div>
        {progress && progress.total > 0 && <>
          <progress max={progress.total} value={progress.done} aria-label="Lines looked at" style={{ width: 260 }} />
          <div className="muted">{progress.done} of {progress.total} looked at · {progress.total - progress.done} left</div>
          <div className="muted" style={{ maxWidth: 420, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minHeight: '1.4em' }}>{progress.current ? `Now: ${progress.current}` : ''}</div>
        </>}
      </div>) : data.proposals.length === 0 ? <p className="muted">No lines are waiting.</p> : <>
        <p className="muted" style={{ marginTop: 0 }}>Proposed from payments already in your books, your own matching rules, what you decided before for the same name, transfers between your accounts, and plain words in the description. Change anything you disagree with. This makes <b>draft</b> entries only; nothing is posted.</p>
        {data.assist.status === 'used' && (() => { const who = AI_NAME[data.assist.provider ?? 'apple']; const outside = data.assist.provider === 'anthropic' || data.assist.provider === 'openai'; return <p className="muted" style={{ marginTop: 0 }}>{data.assist.placed > 0 ? `${who} suggested an account for ${data.assist.placed} line${data.assist.placed === 1 ? '' : 's'} the rules could not place. ${outside ? `The description of those lines was sent to ${who}; no amounts or dates were.` : 'It runs on this Mac and nothing is sent anywhere.'} Check those ones.` : `${who} was asked about the lines the rules could not place and had no confident answer.`}{data.assist.reason ? ` It stopped early: ${data.assist.reason}` : ''}</p>; })()}
        {data.assist.status === 'off' && <p className="muted" style={{ marginTop: 0 }}>No AI is chosen in Settings (AI tab), so lines the rules cannot place go to an uncategorized account.</p>}
        {data.assist.status === 'unavailable' && <p className="muted" style={{ marginTop: 0 }}>{data.assist.provider === 'anthropic' || data.assist.provider === 'openai' ? `${AI_NAME[data.assist.provider]} could not be used. ${data.assist.reason ?? ''} Lines the rules cannot place go to an uncategorized account.` : 'Apple Intelligence is not available on this computer, so lines the rules cannot place go to an uncategorized account.'}</p>}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 10, minHeight: 30 }}><div className="tabs" role="tablist">
          <button role="tab" aria-selected={tab === 'lines'} className={tab === 'lines' ? 'on' : ''} onClick={() => setTab('lines')}>Entries ({chosen.length} of {data.proposals.length})</button>
          <button role="tab" aria-selected={tab === 'accounts'} className={tab === 'accounts' ? 'on' : ''} onClick={() => setTab('accounts')}>New accounts ({created.length})</button>
        </div>
          {tab === 'lines' && <Toggle checked={onlyUnrecognized} onChange={setOnlyUnrecognized} label={onlyUnrecognized ? 'Unrecognized only' : 'All'} labelFirst />}
        </div>
        {tab === 'accounts' && (created.length === 0 ? <p className="muted">No new accounts are needed for the lines you have chosen.</p> : <div className="scrolltable" style={{ marginTop: 0 }}>
          <p className="muted" style={{ marginTop: 0 }}>None of your accounts fit these. Change a code or name if you like; nothing is created until you press the button below.</p>
          <SortTable><thead><tr><th>Code</th><th>Name</th><th>Type</th><th className="num">Lines</th></tr></thead><tbody>
            {created.map((n) => <tr key={n.key}>
              <td><AccountCodeInput placeholder="####-####" aria-label={`Code of ${n.name || 'the new account'}`} style={{ width: 130 }} value={n.code} maxLength={20} onChange={(v) => editAcct(n.key, { code: v })} /></td>
              <td><input placeholder="Name" style={{ width: 240 }} value={n.name} maxLength={120} onChange={(e) => editAcct(n.key, { name: e.target.value })} /></td>
              <td>{n.type}</td><td className="num">{chosen.filter((p) => pick[p.lineId] === `n:${n.key}`).length}</td></tr>)}
          </tbody></SortTable></div>)}
        {tab === 'lines' && onlyUnrecognized && !data.proposals.some((p) => p.confidence === 'low') && <p className="muted">Every line was recognized.</p>}
        {tab === 'lines' && <div className="scrolltable" style={{ marginTop: 0 }}><SortTable widthKey="bank-suggested" className="topcells"><thead><tr><th>Date</th><th>Description</th><th className="num">Amount</th><th>Post against</th><th>Why</th></tr></thead><tbody>
          {data.proposals.filter((p) => !onlyUnrecognized || p.confidence === 'low').map((p) => (
            <tr key={p.lineId}>
              <td style={{ whiteSpace: 'nowrap' }}>{fd(p.date)}</td><td>{p.description}</td><td className="num" style={{ whiteSpace: 'nowrap' }}>{fmt(p.amount)}</td>
              <td className="hascontrol" style={{ whiteSpace: 'nowrap', minWidth: 300 }}>
                <div style={{ display: 'flex', alignItems: 'center' }}><div style={{ flex: 1, minWidth: 0 }}><Combobox style={{ width: '100%' }} ariaLabel={`Account for ${fd(p.date)} ${p.description}`} value={pick[p.lineId]!} onChange={(v) => choose(p.lineId, v)}
                  options={p.action === 'link' ? [{ value: 'link', label: 'Already recorded (no new entry)' }, ...baseOptions] : p.match ? [{ value: 'match', label: `Match payment #${p.match.number} · ${p.match.party}` }, ...baseOptions] : baseOptions} /></div>
                <button type="button" className="btn" style={{ marginLeft: 6 }} aria-label={`Add an account for ${fd(p.date)} ${p.description}`} onClick={() => setAdding(p)}>New</button></div></td>
              <td>{conf(p.confidence)}{p.source === 'apple' && <span className="chip" title="Suggested by Apple’s on-device model"> Apple</span>}{p.rule && <span className="chip" title="One of your matching rules placed this line"> Rule</span>}{follows[p.lineId] && follows[p.lineId] === pick[p.lineId] && <span className="chip draft" title="Moved to the account you chose for a similar line. Change it if it is wrong."> Follows your change to {valueLabel(pick[p.lineId]!)}</span>} <span className="muted">{p.reason}</span></td></tr>))}
        </tbody></SortTable></div>}
        {adding && <AddAccountModal line={{ description: adding.description, inbound: !adding.amount.startsWith('-') }}
          taken={new Set([...accounts.map((a) => a.code), ...(newAccts ?? []).map((n) => n.code)])} known={[...accounts, ...(newAccts ?? [])]} onClose={() => setAdding(null)}
          onAdd={(a) => { const key = `own:${Date.now()}:${a.code}`; setNewAccts((cur) => [...(cur ?? []), { ...a, key, lines: 1 }]); setAdding(null); choose(adding.lineId, `n:${key}`); }} />}
        <div className="row" style={{ marginTop: 12 }}>
          <button data-icon="x" title="Cancel" aria-label="Cancel" className="btn cancel" onClick={onCancel}>Cancel</button><span className="spacer" />
          <span className="muted">{chosen.length} of {data.proposals.length} lines{created.length ? `, ${created.length} new account${created.length === 1 ? '' : 's'}` : ''}</span>
          {created.length > 0 && tab === 'lines'
            ? <button className="btn primary" disabled={chosen.length === 0} onClick={() => setTab('accounts')}>Next: review {created.length} new account{created.length === 1 ? '' : 's'}</button>
            : <button className="btn primary" disabled={busy || chosen.length === 0 || created.some((n) => !n.code.trim() || !n.name.trim())} onClick={() => void apply()}>{busy ? 'Working…' : created.length ? `Create ${created.length} account${created.length === 1 ? '' : 's'} and ${chosen.length} draft${chosen.length === 1 ? '' : 's'}` : 'Create drafts'}</button>}
        </div></>}
    </div>
  );
}

function MatchPanel({ line, fmt, go, onDone, onCancel }: { line: BankLine; fmt: Fmt; go: Go; onDone: (m: string) => void; onCancel: () => void }) {
  const sug = useGet<BankSuggestion[]>(`/api/bank/lines/${line.id}/suggestions`);
  const [error, setError] = useState<string | null>(null);
  const pick = async (s: BankSuggestion) => {
    try { await api('POST', `/api/bank/lines/${line.id}/match`, s.kind === 'payment' ? { paymentId: s.id } : s.kind === 'receipt' || s.kind === 'transfer' ? { entryId: s.id } : { billPaymentId: s.id }); onDone(s.kind === 'receipt' ? 'Linked to the receipt. No second entry is made.' : s.kind === 'transfer' ? 'Linked to the transfer. No second entry is made.' : 'Matched.'); } catch (e) { fail(e, setError); }
  };
  return (
    <div style={{ padding: '6px 0' }}>
      <Err msg={error ?? sug.error} />
      <div className="muted" style={{ marginBottom: 6 }}>Posted {line.amount.startsWith('-') ? 'bill payments' : 'customer payments'}, receipts read from mail, and transfers already entered from another account, for exactly {fmt(line.amount.replace('-', ''))} in this account, within 30 days of {fd(line.date)}, not matched yet. A receipt already has its entry, so linking it makes no second one.</div>
      {!sug.data ? <span className="muted">Looking…</span> : sug.data.length === 0 ? <p className="muted">Nothing in the books fits. Make an entry for this line instead.</p> :
        <DataList inline rowKey={(s) => s.id} rows={sug.data}
          columns={[
          { key: 'c0', cell: (s) => <>{s.kind === 'payment' ? 'Payment' : s.kind === 'bill_payment' ? 'Bill payment' : s.kind === 'receipt' ? 'Receipt' : s.kind === 'transfer' ? 'Already recorded' : 'Invoice'}{s.number ? ` #${s.number}` : s.kind === 'bill' ? ' (draft)' : ''}</> },
          { key: 'c1', cell: (s) => <>{s.party}</> },
          { key: 'c2', cell: (s) => <>{fd(s.date)} ({s.daysApart} day{s.daysApart === 1 ? '' : 's'} apart)</> },
          { key: 'c3', cell: (s) => <>{s.reference}</> },
          { key: 'c4', cell: (s) => <>{s.kind === 'bill' ? <><span className="muted small">Not paid yet. Record the payment on the bill, then it matches here. </span><button className="btn" onClick={() => go('bills', { id: s.id })}>Open bill</button></> : <button className="btn primary" onClick={() => void pick(s)}>{s.kind === 'receipt' || s.kind === 'transfer' ? 'Link' : 'Match'}</button>}</> },
          ]} />}
      <button data-icon="x" title="Cancel" aria-label="Cancel" className="btn cancel" style={{ marginTop: 6 }} onClick={onCancel}>Cancel</button>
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
        <div><label className="f">The other side</label><Combobox value={accountId} onChange={(v) => setAccountId(v)}><option value="">Choose an account…</option>{choices.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}</Combobox></div>
        <div style={{ flex: 1 }}><label className="f">Memo</label><input placeholder="Memo (optional)" style={{ width: '100%' }} value={memo} maxLength={200} onChange={(e) => setMemo(e.target.value)} /></div>
        <button className="btn primary" disabled={!accountId} onClick={() => void go()}>Make the draft</button><button data-icon="x" title="Cancel" aria-label="Cancel" className="btn cancel" onClick={onCancel}>Cancel</button>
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
        <div style={{ flex: 1 }}><label className="f">Why is this line not for the books?</label><input placeholder="Reason" style={{ width: '100%' }} value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} /></div>
        <button className="btn primary" disabled={!reason.trim()} onClick={() => void go()}>Ignore</button><button data-icon="x" title="Cancel" aria-label="Cancel" className="btn cancel" onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

// ================================================================== importing
function ImportWizard({ fmt, accounts, start, onCancel, onDone }: { fmt: Fmt; accounts: Account[]; start?: { file: File; accountId: string }; onCancel: () => void; onDone: (statementId: string) => void }) {
  const choices = accounts.filter((a) => !a.archived && !a.isControl && (a.type === 'asset' || a.type === 'liability'));
  const [accountId, setAccountId] = useState(start?.accountId ?? '');
  const [filename, setFilename] = useState('');
  const [csv, setCsv] = useState('');
  const [ofx, setOfx] = useState(''); // an OFX or QFX bank file: it says itself what each part is, so there is nothing to map
  const [pdf, setPdf] = useState<{ base64: string; rows: string[][]; rowCount: number; mode: 'columns' | 'lines'; notes: string[] } | null>(null);
  const [mapping, setMapping] = useState<BankMappingInput | null>(null);
  const [venmo, setVenmo] = useState<{ funded: number; skipped: number } | null>(null); // a Venmo file, read into a plain statement
  const [opening, setOpening] = useState('');
  const [closing, setClosing] = useState('');
  const [skipDuplicates, setSkipDuplicates] = useState(false);
  const [gapReason, setGapReason] = useState('');
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [tried, setTried] = useState(false); // after the first press of Next, every problem in step 1 is shown, not just the ones typed so far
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
  const request = () => ({ accountId, filename, ...(pdf ? { pdfBase64: pdf.base64, mapping: mapping! } : ofx ? { ofx } : { csv, mapping: mapping! }), openingBalance: opening.trim() || null, closingBalance: closing.trim() || null, skipDuplicates, gapReason: gapReason.trim() || null });
  const key = JSON.stringify(mapping) + accountId + csv.length + ofx.length + (pdf?.base64.length ?? 0) + opening + closing + skipDuplicates + gapReason;
  const pick = async (f: File | undefined, forAccountId = accountId) => {
    if (!f) return;
    setPreview(null); setError(null); setProblems([]); setPdf(null); setCsv(''); setOfx(''); setVenmo(null);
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
    if (/\.(ofx|qfx)$/i.test(f.name) || /^\s*(OFXHEADER|<\?OFX|<OFX)/i.test(text)) { setOfx(text); setFilename(f.name); setMapping(null); return; }
    const v = readVenmo(text);
    if (v) {
      setCsv(v.csv); setFilename(f.name); setVenmo(v); setOpening(v.opening); setClosing(v.closing);
      setMapping({ skipRows: 1, dateColumn: 0, dateFormat: 'ymd', descriptionColumns: [1], amount: { kind: 'signed', column: 2, positiveIs: 'in' }, balanceColumn: null, numberStyle: 'plain' });
      return;
    }
    setCsv(text); setFilename(f.name);
    setMapping(guessMapping(splitRows(text, guessDelimiter(text), 300), accounts.find((a) => a.id === forAccountId)?.type === 'liability'));
  };
  /** Takes the file away again: what was read from it, what was guessed, and the balances that came with it. */
  const clearFile = () => { setFilename(''); setCsv(''); setOfx(''); setVenmo(null); setPdf(null); setMapping(null); setPreview(null); setError(null); setProblems([]); setOpening(''); setClosing(''); setSkipDuplicates(false); setGapReason(''); setTried(false); };
  const removeFile = async () => { if (await confirmBox(`Remove “${filename}” from this import? Nothing has been saved yet; you can choose it again.`)) clearFile(); };
  useEffect(() => { if (start) void pick(start.file, start.accountId); }, []); // a dropped statement: read it for the account already chosen
  const check = async () => {
    setBusy(true); setError(null); setProblems([]);
    try { const r = await api<BankPreview>('POST', '/api/bank/statements/preview', request()); setPreview(r); setChecked(key); setConfirmed(false); setStep(r.ok ? 3 : 2); } catch (e) { fail(e, setError, setProblems); setPreview(null); } finally { setBusy(false); }
  };
  const recheck = async () => {
    setBusy(true); setError(null); setProblems([]);
    try { const r = await api<BankPreview>('POST', '/api/bank/statements/preview', request()); setPreview(r); setChecked(key); if (r.ok) { setConfirmed(false); setStep(3); } } catch (e) { fail(e, setError, setProblems); } finally { setBusy(false); }
  };
  const run = async () => {
    setBusy(true); setError(null);
    try { const s = await api<BankStatement>('POST', '/api/bank/statements', request()); toast(`Imported ${s.lineCount} lines.`); onDone(s.id); } catch (e) { fail(e, setError, setProblems); } finally { setBusy(false); }
  };
  const ready = !!preview && preview.ok && checked === key;
  const col = (v: number | null, set: (n: number | null) => void, none?: boolean) => (
    <Combobox value={v ?? ''} onChange={(v) => set(v === '' ? null : Number(v))}>
      {none && <option value="">(none)</option>}
      {Array.from({ length: width }, (_, i) => <option key={i} value={i}>Column {i + 1}{rows[mapping?.skipRows ? mapping.skipRows - 1 : 0]?.[i] ? ` · ${rows[mapping?.skipRows ? mapping.skipRows - 1 : 0]![i]}` : ''}</option>)}
    </Combobox>);
  // every field of step 1, checked with the engine's own cell rules; nothing moves on while one is wrong
  const setup = useMemo(() => checkStatementSetup({
    accountId, hasFile: !!filename && (!!csv || !!pdf || !!ofx), rows: pdf ? pdf.rows : csv ? splitRows(csv, delimiter, 300) : [],
    mapping: pdf?.mode === 'lines' || ofx ? null : mapping, opening, closing, balancesRequired: !pdf && !ofx && mapping?.balanceColumn === null,
  }), [accountId, filename, csv, ofx, pdf, mapping, opening, closing, delimiter]);
  const errs: Record<string, string> = tried ? setup : { ...(setup.opening && opening.trim() ? { opening: setup.opening } : {}), ...(setup.closing && closing.trim() ? { closing: setup.closing } : {}) };
  const next = () => {
    setTried(true);
    if (Object.keys(setup).length > 0) { setError('Some fields need attention before the statement can be previewed.'); setTimeout(() => document.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(), 50); return; }
    setError(null); void check();
  };
  const setM = (p: Partial<BankMappingInput>) => setMapping((m) => (m ? { ...m, ...p } : m));
  const gapIssue = preview?.issues.some((i) => i.path === 'gap') || !!gapReason;
  const dupIssue = preview?.issues.some((i) => /already in the books/.test(i.message)) || skipDuplicates;
  const steps = ['File and options', 'Preview', 'Import'];
  return (
    <div ref={frame} style={{ display: 'flex', flexDirection: 'column', minHeight: 420 }}>
      <div className="row"><h1>Import a statement</h1></div>
      <ol aria-label="Steps" style={{ display: 'flex', gap: 8, listStyle: 'none', padding: 0, margin: '4px 0 14px', flexWrap: 'wrap' }}>
        {steps.map((t, i) => (
          <li key={t} aria-current={step === i + 1 ? 'step' : undefined} style={{ padding: '4px 12px', borderRadius: 0, border: '1px solid var(--line)', fontWeight: step === i + 1 ? 700 : 400, opacity: step < i + 1 ? 0.55 : 1 }}>
            {step > i + 1 ? '✓ ' : `${i + 1}. `}{t}
          </li>))}
      </ol>
      <Err msg={error} issues={problems} />

      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', paddingRight: 4 }}>
      {step === 1 && <>
        <p className="sub">Choose the account and the file (CSV, OFX or PDF). The statement must add up to the cent before anything is saved: opening balance plus every line equals the closing balance.</p>
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 2.5fr) minmax(250px, 1fr)', gap: 14, alignItems: 'start' }}>
          <div style={{ minWidth: 0 }}>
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
          <div style={{ overflowX: 'auto', margin: '8px 0' }}><SortTable><thead><tr><th>#</th>{Array.from({ length: width }, (_, i) => <th key={i}>Column {i + 1}</th>)}</tr></thead><tbody>
            {rows.map((r, i) => <tr key={i} className={i < mapping.skipRows ? 'muted' : undefined}><td>{i + 1}</td>{Array.from({ length: width }, (_, c) => <td key={c}>{r[c] ?? ''}</td>)}</tr>)}
          </tbody></SortTable></div>
          <div className="row" style={{ flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <Field label="Rows to skip (titles and header)" error={errs.skipRows}><input placeholder="0" type="number" min={0} max={200} style={{ width: 70 }} value={mapping.skipRows} onChange={(e) => setM({ skipRows: Math.max(0, Number(e.target.value) || 0) })} /></Field>
            <Field label="Date" error={errs.dateColumn}>{col(mapping.dateColumn, (n) => setM({ dateColumn: n ?? 0 }))}</Field>
            <Field label="Date order" error={errs.dateFormat}><Combobox value={mapping.dateFormat} onChange={(v) => setM({ dateFormat: v as BankMappingInput['dateFormat'] })}><option value="ymd">year-month-day (2026-05-09)</option><option value="dmy">day-month-year (09/05/2026)</option><option value="mdy">month-day-year (05/09/2026)</option></Combobox></Field>
            <Field label="Description" error={errs.descriptionColumn}>{col(mapping.descriptionColumns[0] ?? 0, (n) => setM({ descriptionColumns: [n ?? 0] }))}</Field>
            <Field label="Numbers written like" error={errs.numberStyle}><Combobox value={mapping.numberStyle} onChange={(v) => setM({ numberStyle: v as BankMappingInput['numberStyle'] })}><option value="us">1,234.56</option><option value="eu">1.234,56</option><option value="plain">1234.56</option></Combobox></Field>
          </div>
          <div className="row" style={{ flexWrap: 'wrap', alignItems: 'flex-end', marginTop: 10 }}>
            <div><label className="f">Amounts are in</label><Combobox value={mapping.amount.kind} onChange={(v) => setM({ amount: v === 'signed' ? { kind: 'signed', column: 2, positiveIs: 'in' } : { kind: 'split', outColumn: 2, inColumn: 3 } })}><option value="signed">one column with a sign</option><option value="split">two columns: money out, money in</option></Combobox></div>
            {mapping.amount.kind === 'signed' ? <>
              <Field label="Amount" error={errs.amount}>{col(mapping.amount.column, (n) => setM({ amount: { kind: 'signed', column: n ?? 0, positiveIs: (mapping.amount as { positiveIs: 'in' | 'out' }).positiveIs } }))}</Field>
              <div><label className="f">A plus means money…</label><Combobox value={mapping.amount.positiveIs} onChange={(v) => setM({ amount: { kind: 'signed', column: (mapping.amount as { column: number }).column, positiveIs: v as 'in' | 'out' } })}><option value="in">in (deposits are plus)</option><option value="out">out (charges are plus, usual for cards)</option></Combobox></div></>
              : <>
                <Field label="Money out" error={errs.outColumn}>{col(mapping.amount.outColumn, (n) => setM({ amount: { kind: 'split', outColumn: n ?? 0, inColumn: (mapping.amount as { inColumn: number }).inColumn } }))}</Field>
                <Field label="Money in" error={errs.inColumn}>{col(mapping.amount.inColumn, (n) => setM({ amount: { kind: 'split', outColumn: (mapping.amount as { outColumn: number }).outColumn, inColumn: n ?? 0 } }))}</Field></>}
            <Field label="Running balance" error={errs.balanceColumn}>{col(mapping.balanceColumn, (n) => setM({ balanceColumn: n }), true)}</Field>
          </div>
        </div>
      )}
      {ofx && <div className="card"><b>Read as an OFX bank file</b><p className="muted" style={{ margin: '4px 0 0' }}>An OFX file says itself which part is the date, the description and the amount, so there is nothing to choose. The statement must still add up: type the opening balance (or, when an earlier statement for this account ends before this one starts, it is taken from there).</p></div>}
      {!mapping && !ofx && <div className="card muted">Choose a file to see how it will be read.</div>}
          </div>
          <div style={{ minWidth: 0 }}>
        <div className="card">
          <b>Account and file</b>
          <div style={{ display: 'grid', gap: 12, marginTop: 8 }}>
            <div style={{ minWidth: 0 }}><Field label="Account" error={errs.account}><Combobox ariaLabel="Account" width="100%" value={accountId} options={choices.map((a) => ({ value: a.id, label: `${a.code} ${a.name}`, hint: a.type === 'liability' ? 'card' : undefined }))} onChange={(v) => { setAccountId(v); setPreview(null); const card = accounts.find((a) => a.id === v)?.type === 'liability'; if (mapping?.amount.kind === 'signed' && !venmo) setM({ amount: { ...mapping.amount, positiveIs: card ? 'out' : 'in' } }); }} /></Field></div>
            <div style={{ minWidth: 0 }}><Field label="CSV, OFX or PDF file" error={errs.file}>{filename && (csv || pdf || ofx)
              ? <div style={{ display: 'flex', alignItems: 'center', gap: 6, height: 34, padding: '0 4px 0 10px', border: '1px solid var(--line)', borderRadius: 0, background: 'var(--panel)', minWidth: 0 }}>
                <span title={filename} style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{filename}</span>
                <button type="button" className="btn trash" aria-label={`Remove ${filename}`} title="Remove this file" onClick={() => void removeFile()} style={{ display: 'grid', placeItems: 'center', width: 28, height: 28, padding: 0, border: 'none', background: 'transparent', flex: 'none' }}>
                  <svg style={{ display: 'block' }} width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 11v6M14 11v6" /></svg>
                </button>
              </div>
              : <input type="file" style={{ width: '100%', boxSizing: 'border-box' }} accept=".csv,.txt,.ofx,.qfx,.pdf,text/csv,application/pdf,application/x-ofx" onChange={(e) => void pick(e.target.files?.[0])} />}</Field></div>
          </div>
          <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>Only bank, cash and card accounts are listed: assets, or liabilities for a card. An account created as another type will not appear.</div>
        </div>
        {venmo && <div className="banner">Venmo statement: {venmo.funded === 0 ? 'every payment came from the Venmo balance.' : `a funding line was added for ${venmo.funded === 1 ? 'the one payment' : `each of the ${venmo.funded} payments`} paid from outside the Venmo balance. On the next screens, match each to the card or bank charge already in the books.`}{venmo.skipped > 0 ? ` ${venmo.skipped} rows that did not complete were left out.` : ''}</div>}
        {(mapping || ofx) && (
          <div className="card">
            <b>{ofx ? 'Balances on the statement' : 'Balances on the statement (optional when the file has a running balance)'}</b>
            <p className="muted" style={{ margin: '4px 0 8px' }}>{account?.type === 'liability' ? 'For a card, type what you owed, as printed.' : 'As printed on the statement.'} {ofx ? 'The file\'s own ledger balance is used as the closing balance when it is for the end of the period, so the closing balance can be left empty. The opening balance can be left empty only when an earlier statement for this account ends before this one starts.' : mapping && mapping.balanceColumn !== null ? 'The file has a running balance, so these can be left empty; typing them is the strongest proof.' : 'This file has no running balance, so both are needed.'}</p>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, alignItems: 'end' }}>
              <div style={{ minWidth: 0 }}><Field label="Opening balance" error={errs.opening ?? issueAt(problems, 'opening')}><input placeholder="0.00" value={opening} onChange={(e) => setOpening(e.target.value)} inputMode="decimal" style={{ width: '100%', boxSizing: 'border-box' }} /></Field></div>
              <div style={{ minWidth: 0 }}><Field label="Closing balance" error={errs.closing ?? issueAt(problems, 'closing')}><input placeholder="0.00" value={closing} onChange={(e) => setClosing(e.target.value)} inputMode="decimal" style={{ width: '100%', boxSizing: 'border-box' }} /></Field></div>
            </div>
          </div>
        )}
          </div>
        </div>
      </>}

      {step === 2 && preview && <div style={{ height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        <p className="sub">This is what the file says, as the account sees it: money in is plus, money out is minus (for a card, a purchase is minus because it raises what you owe).</p>
        <div className="card" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
          {preview.ok ? <div className="banner ok">{preview.lineCount} line{preview.lineCount === 1 ? '' : 's'} read, {fd(preview.periodFrom)} to {fd(preview.periodTo)}. Nothing has been saved.</div>
            : <div className="banner err">This file cannot be imported yet.{preview.issues.map((i, k) => <div key={k}>• {i.message}</div>)}</div>}
          {preview.notes.map((n, i) => <div key={i} className="muted">ℹ {n}</div>)}
          {!preview.ok && (dupIssue || gapIssue) && (
            <div style={{ margin: '8px 0' }}>
              {dupIssue && <label className="muted" style={{ display: 'block' }}><input type="checkbox" checked={skipDuplicates} onChange={(e) => setSkipDuplicates(e.target.checked)} /> Skip lines already imported from an overlapping statement</label>}
              {gapIssue && <div style={{ marginTop: 6 }}><label className="f">This statement does not start where the last one ended. Why?</label><input placeholder="Reason" style={{ width: '100%' }} maxLength={300} value={gapReason} onChange={(e) => setGapReason(e.target.value)} /></div>}
              <button className="btn" style={{ marginTop: 8 }} disabled={busy} onClick={() => void recheck()}>Check again</button>
            </div>)}
          {preview.lines.length > 0 && <DataList rowKey={(l) => String(l.seq)} rows={preview.lines}
            columns={[
            { key: 'c0', header: '#', cell: (l) => <>{l.seq}</> },
            { key: 'c1', header: 'Date', cell: (l) => <>{fd(l.date)}</> },
            { key: 'c2', header: 'Description', cell: (l) => <>{l.description}</> },
            { key: 'c3', header: 'Amount', align: 'right', cell: (l) => <>{fmt(l.amount)}</> },
            { key: 'c4', header: 'Balance', align: 'right', cell: (l) => <>{l.balance === null ? '' : fmt(l.balance)}</> },
            { key: 'c5', cell: (l) => <>{l.duplicate && <span className="chip rev">already imported</span>}</> },
            ]} />}
          {preview.lineCount > preview.linesShown && <div className="muted">Showing the first {preview.linesShown} of {preview.lineCount}.</div>}
        </div>
      </div>}

      {step === 3 && preview && ready && <>
        <p className="sub">Compare these figures with your statement. They are worked out from the lines above, not copied from the file.</p>
        <div className="card">
          <table><tbody>
            <tr><td>Account</td><td><b>{preview.account.code} {preview.account.name}</b></td></tr>
            <tr><td>Period</td><td><b>{fd(preview.periodFrom)} → {fd(preview.periodTo)}</b></td></tr>
            <tr><td>Opening balance</td><td className="num"><b>{fmt(preview.opening ?? '0')}</b></td></tr>
            <tr><td>{preview.lineCount} line{preview.lineCount === 1 ? '' : 's'} (money in minus money out)</td><td className="num"><b>{fmt(String(addMoney(preview.opening ?? '0', preview.closing ?? '0')))}</b></td></tr>
            <tr><td>Closing balance</td><td className="num"><b>{fmt(preview.closing ?? '0')}</b></td></tr>
          </tbody></table>
          <div className="banner ok" style={{ marginTop: 10 }}>It adds up: opening balance plus the lines equals the closing balance, to the cent.</div>
          {preview.previousClosing !== null && <div className="muted">The previous statement for this account closed at {fmt(preview.previousClosing)}{preview.previousClosing === preview.opening ? ', which is where this one starts.' : '; the reason you gave for the difference is kept with this statement.'}</div>}
          {preview.duplicateCount > 0 && <div className="muted">{preview.duplicateCount} line{preview.duplicateCount === 1 ? '' : 's'} already in the books from an earlier statement will be skipped.</div>}
          <label style={{ display: 'block', marginTop: 12 }}><input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> The opening balance, closing balance and period match my statement.</label>
        </div>
        <div className="card">
          <b>Ready to import</b>
          <p style={{ margin: '8px 0' }}>{preview.lineCount - preview.duplicateCount} line{preview.lineCount - preview.duplicateCount === 1 ? '' : 's'} from <b>{filename}</b> into <b>{preview.account.code} {preview.account.name}</b>. The original file is kept with the statement.</p>
          <p className="muted" style={{ margin: 0 }}>Nothing is posted to your books by importing. Each line then waits for you to match it, make a draft entry, or ignore it.</p>
        </div>
      </>}
      </div>
      <div className="row" style={{ borderTop: '1px solid var(--line)', paddingTop: 12, marginTop: 12 }}>
        <button data-icon="x" title="Cancel" aria-label="Cancel" className="btn cancel" onClick={onCancel}>Cancel</button>
        <span className="spacer" />
        {step > 1 && <button className="btn" onClick={() => setStep((step - 1) as 1 | 2)}>Back: {['file', 'preview'][step - 2]}</button>}
        {step === 1 && <button className="btn primary" disabled={busy} onClick={next}>Next: preview</button>}
        {step === 2 && <button className="btn primary" disabled={!ready} title={ready ? '' : 'Fix the problems first'} onClick={() => { setConfirmed(false); setStep(3); }}>Next: import</button>}
        {step === 3 && <button className="btn primary" disabled={busy || !confirmed} title={confirmed ? '' : 'Tick the box to say the figures match your statement'} onClick={() => void run()}>Import the statement</button>}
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
