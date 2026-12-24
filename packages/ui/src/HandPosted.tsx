// KP-2: a receivable or payable that was posted by hand (before the sub-ledgers, or in an imported old file) is moved onto customers or vendors.
// Nothing here works out money. The engine adds up the chosen lines, builds the before/after proof, and says whether it ties; the button that
// does it stays off until it does. The screen shows what the engine returns.
import { SortTable } from './SortTable.tsx';
import { DataList } from './DataTable.tsx';
import { useEffect, useId, useMemo, useState } from 'react';
import { api, type ClearingListItem, type ClearingOptions, type ClearingPreview, type ClearingSide, type Customer, type Issue, type Vendor } from './api.ts';
import { Modal, ModalActions } from './Modal.tsx';
import { Combobox } from './Combobox.tsx';
import { DateInput, fd } from './dates.tsx';
import { Field } from './Field.tsx';
import { ReasonModal } from './ReasonModal.tsx';
import { toast } from './Toast.tsx';
import { useCan } from './Auth.tsx';
import { Chip, Err, fail, issueAt, useGet, type Fmt } from './Sales.tsx';

const WORDS = {
  receivable: { what: 'receivables', party: 'customer', parties: 'customers', doc: 'invoice', docs: 'invoices', owner: 'customer', title: 'Move onto customers' },
  payable: { what: 'payables', party: 'vendor', parties: 'vendors', doc: 'bill', docs: 'bills', owner: 'vendor', title: 'Move onto vendors' },
} as const;

/** Shown under an aging report. Nothing at all when no hand-posted balance exists and none was ever cleared. */
export function HandPostedPanel({ side, fmt, onChanged }: { side: ClearingSide; fmt: Fmt; onChanged?: () => void }) {
  const w = WORDS[side];
  const can = useCan()('sales.write');
  const opts = useGet<ClearingOptions>(`/api/control-clearings/options?side=${side}`);
  const list = useGet<ClearingListItem[]>(`/api/control-clearings?side=${side}`);
  const [open, setOpen] = useState(false);
  const [voiding, setVoiding] = useState<ClearingListItem | null>(null);
  const [error, setError] = useState<string | null>(null);
  const o = opts.data;
  const cleared = list.data ?? [];
  const unowned = o && o.unassigned !== '0' && !o.unassigned.startsWith('-');
  if (!o || (!unowned && cleared.length === 0 && o.handLines.every((l) => !l.clearedBy))) return null;
  const reload = () => { opts.reload(); list.reload(); onChanged?.(); };
  const doVoid = async (c: ClearingListItem, reason: string) => {
    setError(null);
    try { await api('POST', `/api/control-clearings/${c.id}/void`, { reason }); toast(`${c.label} voided.`); setVoiding(null); reload(); } catch (e) { fail(e, setError); setVoiding(null); }
  };
  return (
    <div style={{ marginTop: 14 }} aria-label="Hand-posted balance">
      <b>Hand-posted balance</b>
      <Err msg={error} />
      {unowned ? (
        <p style={{ margin: '6px 0' }}>
          <b>{fmt(o.unassigned)}</b> of {w.what} is not owned by any {w.party}: it was posted by hand, so no {w.doc} stands behind it.
          {' '}Moving it onto {w.parties} changes nothing in the books except who owes (is owed) the money; the balance sheet and the income statement stay exactly as they are.
          {' '}<button className="btn" disabled={!can} onClick={() => setOpen(true)}>{w.title}…</button>
        </p>
      ) : <p className="muted" style={{ margin: '6px 0' }}>Every amount on {w.what} is owned by a {w.party}.</p>}
      {cleared.length > 0 && (
        <DataList inline rowKey={(c) => c.id} rows={cleared}
          columns={[
          { key: 'c0', header: 'No.', cell: (c) => <>{c.label}</> },
          { key: 'c1', header: 'Date', cell: (c) => <>{fd(c.date)}</> },
          { key: 'c2', header: 'Reason', cell: (c) => <>{c.reason}</> },
          { key: 'c3', header: 'Status', cell: (c) => <><Chip s={c.status} /></> },
          { key: 'c4', header: 'Amount', align: 'right', cell: (c) => <>{fmt(c.amount)}</> },
          { key: 'c5', cell: (c) => <>{c.status === 'posted' && <button className="btn" disabled={!can} onClick={() => setVoiding(c)}>Void…</button>}</> },
          ]} />
      )}
      {open && <ClearModal side={side} opts={o} fmt={fmt} onClose={() => setOpen(false)} onDone={() => { setOpen(false); reload(); }} />}
      {voiding && (
        <ReasonModal title={`Void ${voiding.label}`} confirmLabel="Void" onClose={() => setVoiding(null)} onConfirm={(r) => void doVoid(voiding, r)}
          prompt={`This puts the balance back on the hand-posted entries and voids the ${w.docs} it made, together. It is refused if any of them has been paid, credited or written off. Why?`} />
      )}
    </div>
  );
}

type Row = { key: number; partyId: string; reference: string; dueDate: string; amount: string };
let rowKey = 1;
const blankRow = (): Row => ({ key: rowKey++, partyId: '', reference: '', dueDate: '', amount: '' });

function ClearModal({ side, opts, fmt, onClose, onDone }: { side: ClearingSide; opts: ClearingOptions; fmt: Fmt; onClose: () => void; onDone: () => void }) {
  const w = WORDS[side];
  const fid = useId();
  const parties = useGet<(Customer | Vendor)[]>(side === 'receivable' ? '/api/customers' : '/api/vendors');
  const [stage, setStage] = useState<'form' | 'confirm'>('form');
  const [mode, setMode] = useState<'lines' | 'residual'>('lines');
  const [picked, setPicked] = useState<string[]>([]);
  const [date, setDate] = useState(opts.today);
  const [rows, setRows] = useState<Row[]>([blankRow()]);
  const [reason, setReason] = useState('');
  const [pv, setPv] = useState<ClearingPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [busy, setBusy] = useState(false);

  const body = useMemo(() => ({
    side, date, mode, ...(mode === 'lines' ? { lineIds: picked } : { expectedAmount: opts.unassigned }), reason,
    documents: rows.filter((r) => r.partyId || r.amount.trim()).map((r) => ({ partyId: r.partyId, reference: r.reference, ...(r.dueDate ? { dueDate: r.dueDate } : {}), amount: r.amount })),
  }), [side, date, mode, picked, reason, rows, opts.unassigned]);

  // the engine looks at every change and says what the move would do; nothing is worked out here
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => { api<ClearingPreview>('POST', '/api/control-clearings/preview', body).then((p) => { if (live) setPv(p); }).catch(() => { if (live) setPv(null); }); }, 150);
    return () => { live = false; clearTimeout(t); };
  }, [body]);

  const total = pv?.amount ?? null;
  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const setRow = (key: number, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const filled = rows.some((r) => r.partyId && r.amount.trim());
  const complete = !!reason.trim() && filled && (mode === 'residual' || picked.length > 0);
  const shownProblems = (pv?.problems ?? []).filter((p) => complete || !['validation_failed'].includes(p.code));
  const go = async () => {
    setBusy(true); setError(null); setIssues([]);
    try { await api('POST', '/api/control-clearings', body); toast(`The ${w.what} balance was moved onto ${w.parties}.`); onDone(); } catch (e) { fail(e, setError, setIssues); setStage('form'); setBusy(false); }
  };
  const partyOptions = (parties.data ?? []).filter((p) => !p.archived).map((p) => <option key={p.id} value={p.id}>{p.name}</option>);

  return (
    <Modal title={stage === 'form' ? w.title : 'Check before and after'} onClose={onClose} dismissible={false} wide>
      <form id={fid} onSubmit={(e) => { e.preventDefault(); if (stage === 'form' && pv?.valid) setStage('confirm'); else if (stage === 'confirm' && pv?.ties) void go(); }}>
        <Err msg={error} issues={issues} />
        {stage === 'form' ? (
          <>
            <p className="muted" style={{ marginTop: 0 }}>
              Choose what was posted by hand, say who owns it, and the app makes the {w.docs} and one correcting entry together, against the clearing account {opts.clearingAccount.code}.
              That account ends at zero: nothing else in the books moves.
            </p>
            {opts.clearingAccount.problem && <div className="banner err">{opts.clearingAccount.problem}</div>}
            <fieldset style={{ border: 0, padding: 0, margin: '0 0 8px' }}>
              <label style={{ marginRight: 16 }}><input type="radio" name="mode" checked={mode === 'lines'} onChange={() => setMode('lines')} /> Chosen entries</label>
              <label><input type="radio" name="mode" checked={mode === 'residual'} onChange={() => setMode('residual')} /> Everything not owned by a {w.party} ({fmt(opts.unassigned)})</label>
            </fieldset>
            {mode === 'lines' && (
              <div className="scrolltable" style={{ maxHeight: 190 }}>
                <DataList inline rowKey={(l) => l.lineId} rows={opts.handLines} columns={[
                  { key: 'pick', cell: (l) => <input type="checkbox" aria-label={`Choose entry ${l.entryNumber} ${l.memo}`} checked={picked.includes(l.lineId)} disabled={!!l.clearedBy} onChange={() => toggle(l.lineId)} /> },
                  { key: 'no', header: 'Entry', cell: (l) => <>{l.entryNumber ?? ''}</> },
                  { key: 'date', header: 'Date', cell: (l) => <>{fd(l.date)}</> },
                  { key: 'memo', header: 'Memo', cell: (l) => <>{l.memo}</> },
                  { key: 'against', header: 'Against', className: 'muted', cell: (l) => <>{l.clearedBy ? `cleared by ${l.clearedBy}` : l.otherAccounts}</> },
                  { key: 'amt', header: 'Amount', align: 'right', cell: (l) => <>{fmt(l.amount)}</> },
                ]} />
              </div>
            )}
            <div className="row" style={{ alignItems: 'flex-start', marginTop: 10 }}>
              <div><label className="f">Date</label><Field bare error={issueAt(pv?.problems ?? [], 'date') ?? issueAt(issues, 'date')}><DateInput aria-label="Date of the move" value={date} onChange={(e) => setDate(e.target.value)} /></Field></div>
              <div style={{ flex: 1 }}><label className="f">Reason</label><input aria-label="Reason" placeholder="Reason" style={{ width: '100%' }} value={reason} onChange={(e) => setReason(e.target.value)} /></div>
            </div>
            <div style={{ marginTop: 10 }}><b>Who owns it{total ? <span className="muted"> · to move: {fmt(total)}</span> : null}</b></div>
            <SortTable style={{ marginTop: 4 }}>
              <thead><tr><th>{w.owner[0].toUpperCase() + w.owner.slice(1)}</th><th>Reference</th><th>Due</th><th className="num">Amount</th><th /></tr></thead>
              <tbody>{rows.map((r, i) => (
                <tr key={r.key}>
                  <td style={{ minWidth: 200 }}><Combobox aria-label={`${w.party} ${i + 1}`} value={r.partyId} onChange={(v) => setRow(r.key, { partyId: v })}><option value="">Choose a {w.party}…</option>{partyOptions}</Combobox></td>
                  <td><input aria-label={`Reference ${i + 1}`} value={r.reference} maxLength={60} onChange={(e) => setRow(r.key, { reference: e.target.value })} /></td>
                  <td><DateInput aria-label={`Due ${i + 1}`} value={r.dueDate} onChange={(e) => setRow(r.key, { dueDate: e.target.value })} /></td>
                  <td className="num"><input aria-label={`Amount ${i + 1}`} className="amt" inputMode="decimal" placeholder="0.00" value={r.amount} onChange={(e) => setRow(r.key, { amount: e.target.value })} />
                    {total && !r.amount && rows.length === 1 && <button type="button" className="btn" style={{ marginLeft: 4 }} onClick={() => setRow(r.key, { amount: total })}>All</button>}</td>
                  <td>{rows.length > 1 && <button type="button" className="btn" aria-label={`Remove row ${i + 1}`} onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))}>Remove</button>}</td>
                </tr>))}</tbody>
            </SortTable>
            <button type="button" className="btn" style={{ marginTop: 6 }} onClick={() => setRows((rs) => [...rs, blankRow()])}>Add another {w.party}</button>
            {shownProblems.length > 0 && <ul style={{ margin: '10px 0 0', paddingLeft: 18 }} aria-label="What is wrong">{shownProblems.map((p, i) => <li key={i} className="bad">{p.message}</li>)}</ul>}
          </>
        ) : (
          <Proof pv={pv} fmt={fmt} />
        )}
        <ModalActions>
          <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose}>Cancel</button><span className="spacer" />
          {stage === 'confirm' && <button type="button" className="btn" onClick={() => setStage('form')}>Back</button>}
          {stage === 'form'
            ? <button type="submit" form={fid} className="btn primary" disabled={!pv?.valid || busy}>Check before and after</button>
            : <button type="submit" form={fid} className="btn primary" disabled={!pv?.ties || busy}>{busy ? 'Moving…' : `Move the ${w.what} balance`}</button>}
        </ModalActions>
      </form>
    </Modal>
  );
}

function Proof({ pv, fmt }: { pv: ClearingPreview | null; fmt: Fmt }) {
  if (!pv?.proof) return <p className="muted">There is nothing to check yet.</p>;
  return (
    <div>
      <p style={{ marginTop: 0 }}>{pv.ties
        ? <>The figures below were worked out by the engine from the entries this would make. Everything stays as it is except who owns the balance. <span className="chip posted">ties</span></>
        : <>These figures do not tie, so nothing will be made. <span className="chip rev">does not tie</span></>}</p>
      <SortTable aria-label="Before and after">
        <thead><tr><th /><th className="num">Before</th><th className="num">After</th><th /></tr></thead>
        <tbody>{pv.proof.rows.map((r) => (
          <tr key={r.key}><td>{r.label}</td><td className="num">{fmt(r.before)}</td><td className="num">{fmt(r.after)}</td><td>{r.same ? <span className="chip posted">ok</span> : <span className="chip rev">off</span>}</td></tr>))}</tbody>
      </SortTable>
      {pv.problems.length > 0 && <ul aria-label="What is wrong">{pv.problems.map((p, i) => <li key={i} className="bad">{p.message}</li>)}</ul>}
    </div>
  );
}
