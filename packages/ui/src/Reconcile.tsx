// KP-12 part B: bank reconciliation. The person picks a bank or cash account, the statement's ending date and ending balance, ticks off the ledger
// lines that have cleared the bank, and may finish only when the difference is exactly zero. Everything is the engine's (and the database's): this
// screen shows what it says, mirrors its rules so a button is not offered when the engine would refuse, and says plainly why.
import { SortTable } from './SortTable.tsx';
import { useId, useState } from 'react';
import { api, bankAccounts, downloadFile, NO_BANK_HINT, type Account, type Reconciliation, type ReconciliationDefaults, type ReconciliationDetail, type ReconciliationLine } from './api.ts';
import { Modal, ModalActions } from './Modal.tsx';
import { ReasonModal } from './ReasonModal.tsx';
import { Combobox } from './Combobox.tsx';
import { FitCard } from './FitCard.tsx';
import { DataList } from './DataTable.tsx';
import { Field, issueAt } from './Field.tsx';
import { DateInput, fd } from './dates.tsx';
import { Err, fail, useGet, type Fmt, type Go } from './Sales.tsx';
import { useCan } from './Auth.tsx';
import { useExtraCrumbs } from './Crumbs.tsx';
import { confirmBox } from './Confirm';
import { toast } from './Toast.tsx';
import type { Issue } from './api.ts';

const STATUS: Record<Reconciliation['status'], { label: string; chip: string }> = {
  in_progress: { label: 'In progress', chip: 'draft' }, finished: { label: 'Finished', chip: 'posted' }, undone: { label: 'Undone', chip: 'rev' },
};
const isZero = (v: string | null) => v !== null && Number(v) === 0;
/** Plain-text numbers compare by value for the zero test only; every figure shown is the engine's string through the company's format. */
const Chip = ({ s }: { s: Reconciliation['status'] }) => <span className={'chip ' + STATUS[s].chip}>{STATUS[s].label}</span>;

export function Reconcile({ fmt, accounts, go, onBack }: { fmt: Fmt; accounts: Account[]; go: Go; onBack: () => void }) {
  const can = useCan()('bank.write');
  const list = useGet<Reconciliation[]>('/api/reconciliations');
  const [open, setOpen] = useState<{ id: string; report: boolean } | null>(null);
  const [starting, setStarting] = useState(false);
  useExtraCrumbs(['Reconcile'], onBack);
  if (open) return <ReconcileDetail id={open.id} report={open.report} fmt={fmt} go={go} onBack={() => { setOpen(null); list.reload(); }} />;
  const banks = bankAccounts(accounts);
  const rows = list.data ?? [];
  return (
    <div>
      <div style={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr) auto', alignItems: 'center', gap: 12, marginTop: 12, marginBottom: 12 }}>
        <div><button data-icon="back" title="Back" aria-label="Back" className="btn" onClick={onBack}>← Back</button></div>
        <span /><h1 className="sronly">Reconcile</h1>
        <div style={{ textAlign: 'right' }}>
          <button className="btn primary" disabled={!can || banks.length === 0} title={!can ? 'Your role cannot reconcile' : banks.length === 0 ? NO_BANK_HINT : ''} onClick={() => setStarting(true)}>Start reconciliation</button>
        </div>
      </div>
      <FitCard>
        <p className="muted" style={{ marginTop: 0 }}>Check a bank or cash account against the statement the bank sent. Tick off each line of your books that has cleared the bank. When the statement's ending balance equals the opening balance plus what you ticked, the difference is zero and you can finish. Nothing in your books changes: reconciling only records what has cleared.</p>
        <Err msg={list.error} />
        {!list.data ? <p className="muted">Loading…</p> : rows.length === 0 ? <p className="muted">No reconciliations yet.</p> :
          <DataList rowKey={(r) => r.id} rows={rows}
            columns={[
            { key: 'c0', header: 'Account', sort: 'text', value: (r) => r.account, cell: (r) => <>{r.account}</> },
            { key: 'c1', header: 'Statement date', style: { whiteSpace: 'nowrap' }, sort: 'date', value: (r) => r.statementDate, cell: (r) => <>{fd(r.statementDate)}</> },
            { key: 'c2', header: 'Status', sort: 'text', value: (r) => r.status, cell: (r) => <><Chip s={r.status} />{r.status === 'undone' && r.undoReason && <div className="muted">{r.undoReason}</div>}</> },
            { key: 'c3', header: 'Opening', align: 'right', sort: 'amount', value: (r) => r.openingBalance, cell: (r) => <>{fmt(r.openingBalance)}</> },
            { key: 'c4', header: 'Statement ending', align: 'right', sort: 'amount', value: (r) => r.endingBalance, cell: (r) => <>{fmt(r.endingBalance)}</> },
            { key: 'c5', header: 'Cleared', align: 'right', cell: (r) => <>{r.cleared === null ? '' : `${fmt(r.cleared)} (${r.clearedCount})`}</> },
            { key: 'c6', header: 'Difference', align: 'right', cell: (r) => <>{r.difference === null ? '' : fmt(r.difference)}</> },
            { key: 'c7', style: { whiteSpace: 'nowrap', textAlign: 'right' }, cell: (r) => <><div style={{ display: 'inline-flex', gap: 6 }}>
                  <button className="btn" aria-label={`${r.status === 'in_progress' ? 'Continue' : 'Open'} the reconciliation of ${r.account} to ${fd(r.statementDate)}`} onClick={() => setOpen({ id: r.id, report: false })}>{r.status === 'in_progress' ? 'Continue' : 'Open'}</button>
                  {r.status !== 'undone' && <button className="btn" aria-label={`Report for ${r.account} to ${fd(r.statementDate)}`} onClick={() => setOpen({ id: r.id, report: true })}>Report</button>}
                </div></> },
            ]} />}
      </FitCard>
      {starting && <StartModal accounts={banks} fmt={fmt} onClose={() => setStarting(false)} onStarted={(id) => { setStarting(false); list.reload(); setOpen({ id, report: false }); }} />}
    </div>
  );
}

// ================================================================== starting

function StartModal({ accounts, fmt, onClose, onStarted }: { accounts: Account[]; fmt: Fmt; onClose: () => void; onStarted: (id: string) => void }) {
  const fid = useId();
  const [accountId, setAccountId] = useState(accounts.length === 1 ? accounts[0]!.id : '');
  const [statementId, setStatementId] = useState('');
  const [date, setDate] = useState('');
  const [ending, setEnding] = useState('');
  const [opening, setOpening] = useState('');
  const [issues, setIssues] = useState<Issue[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const defs = useGet<ReconciliationDefaults>(accountId ? `/api/reconciliations/defaults?accountId=${encodeURIComponent(accountId)}` : null);
  const d = defs.data && defs.data.accountId === accountId ? defs.data : null;
  const [seeded, setSeeded] = useState('');
  // the first statement after the last reconciliation fills the boxes, once per account; the person may change anything
  if (d && seeded !== accountId) {
    setSeeded(accountId);
    if (d.suggested) { setStatementId(d.suggested.statementId); setDate(d.suggested.statementDate); setEnding(d.suggested.endingBalance); }
  }
  const chosen = d?.statements.find((s) => s.id === statementId) ?? null;
  const pick = (id: string) => {
    setStatementId(id);
    const s = d?.statements.find((x) => x.id === id);
    if (s) { setDate(s.periodTo); setEnding(s.closing); }
  };
  const start = async () => {
    setBusy(true); setError(null); setIssues([]);
    try {
      const r = await api<Reconciliation>('POST', '/api/reconciliations', {
        accountId, statementDate: date, endingBalance: ending.trim(), ...(d?.openingIsEntered && opening.trim() ? { openingBalance: opening.trim() } : {}), ...(statementId ? { statementId } : {}),
      });
      toast('Reconciliation started.');
      onStarted(r.id);
    } catch (e) { fail(e, setError, setIssues); } finally { setBusy(false); }
  };
  const ready = !!accountId && !!date && ending.trim() !== '' && !busy && !!d && d.canReconcile && !d.inProgressId;
  return (
    <Modal title="Start reconciliation" onClose={onClose} dismissible={false}>
      <p className="sub" style={{ marginTop: 0 }}>Choose the account and type what the bank's statement says at its end.</p>
      <Err msg={error} />
      <form id={fid} onSubmit={(e) => { e.preventDefault(); if (ready) void start(); }}>
        <label className="f">Bank or cash account</label>
        <Field bare error={issueAt(issues, 'accountId')}><Combobox ariaLabel="Bank or cash account" value={accountId} onChange={(v) => { if (v === accountId) return; setAccountId(v); setSeeded(''); setStatementId(''); setDate(''); setEnding(''); setOpening(''); }} placeholder="Choose an account" options={accounts.map((a) => ({ value: a.id, label: `${a.code} ${a.name}` }))} /></Field>
        {d?.inProgressId && <div className="banner warn" style={{ marginTop: 8 }}>A reconciliation of this account is already in progress. Continue it from the list, or discard it there first.</div>}
        {d && !d.inProgressId && <>
          {d.statements.length > 0 && <div style={{ marginTop: 8 }}><label className="f">Imported statement (optional)</label>
            <Combobox ariaLabel="Imported statement" value={statementId} onChange={pick} options={[{ value: '', label: 'None: I will type the figures' }, ...d.statements.map((s) => ({ value: s.id, label: `${s.filename}: ends ${fd(s.periodTo)}`, hint: `closing ${fmt(s.closing)}` }))]} /></div>}
          <div className="row" style={{ alignItems: 'flex-start', flexWrap: 'nowrap', marginTop: 8 }}>
            <div><label className="f" htmlFor={`${fid}-date`}>Statement ending date</label>
              <Field bare error={issueAt(issues, 'statementDate')}><DateInput id={`${fid}-date`} value={date} onChange={(e) => setDate(e.target.value)} /></Field></div>
            <div style={{ flex: 1, minWidth: 0 }}><label className="f" htmlFor={`${fid}-end`}>Statement ending balance</label>
              <Field bare error={issueAt(issues, 'endingBalance')}><input id={`${fid}-end`} className="amt" inputMode="decimal" value={ending} onChange={(e) => setEnding(e.target.value)} style={{ width: '100%' }} /></Field></div>
          </div>
          {d.previous
            ? <p className="muted" style={{ marginBottom: 0 }}>Opening balance: <b>{fmt(d.openingBalance ?? '0')}</b>, where the reconciliation to {fd(d.previous.statementDate)} ended. The statement date must be later than that.</p>
            : <div style={{ marginTop: 8 }}><label className="f" htmlFor={`${fid}-open`}>Opening balance (first time only)</label>
              <Field bare error={issueAt(issues, 'openingBalance')}><input id={`${fid}-open`} className="amt" inputMode="decimal" placeholder="0" value={opening} onChange={(e) => setOpening(e.target.value)} /></Field>
              <p className="muted" style={{ marginBottom: 0 }}>This account has never been reconciled here. Leave this at zero to tick off every line since the beginning, or type the balance you already agreed with the bank before these books. It is stated once, it is not proven by anything else, and the report says so. Every later reconciliation starts from the last one's ending balance.{chosen ? ` The statement you chose opened at ${fmt(chosen.opening)}.` : ''}</p></div>}
        </>}
        {accountId && d && !d.canReconcile && <div className="banner err" style={{ marginTop: 8 }}>{d.account} cannot be reconciled: only an active asset account marked as bank or cash can.</div>}
        <ModalActions>
          <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose}>Cancel</button><span className="spacer" />
          <button type="submit" form={fid} className="btn primary" disabled={!ready}>{busy ? 'Starting…' : 'Start'}</button>
        </ModalActions>
      </form>
    </Modal>
  );
}

// ================================================================== one reconciliation

function ReconcileDetail({ id, report, fmt, go, onBack }: { id: string; report: boolean; fmt: Fmt; go: Go; onBack: () => void }) {
  const can = useCan()('bank.write');
  const canExport = useCan()('data.export');
  const rec = useGet<ReconciliationDetail>(`/api/reconciliations/${id}`);
  const [error, setError] = useState<string | null>(null);
  const [show, setShow] = useState<'all' | 'open' | 'cleared'>('all');
  const [dialog, setDialog] = useState<'finish' | 'undo' | 'change' | null>(null);
  const [asReport, setAsReport] = useState(report);
  const [busy, setBusy] = useState(false);
  const d = rec.data;
  useExtraCrumbs([d ? `${d.account}, ${fd(d.statementDate)}` : 'Reconciliation'], onBack);
  const editable = !!d && d.status === 'in_progress' && can;
  const tick = async (ids: string[], cleared: boolean) => {
    if (ids.length === 0) return;
    setBusy(true); setError(null);
    try { await api('POST', `/api/reconciliations/${id}/clear`, { lineIds: ids, cleared }); rec.reload(); } catch (e) { fail(e, setError); } finally { setBusy(false); }
  };
  const discard = async () => {
    if (!await confirmBox('Discard this reconciliation? What you ticked is forgotten. Nothing in your books changes.', { label: 'Discard', danger: true })) return;
    try { await api('DELETE', `/api/reconciliations/${id}`); toast('Reconciliation discarded.'); onBack(); } catch (e) { fail(e, setError); }
  };
  if (!d) return <div><Err msg={error ?? rec.error} /><p className="muted">Loading…</p></div>;
  if (asReport) return <ReconcileReport d={d} fmt={fmt} canExport={canExport} onBack={() => setAsReport(false)} />;
  const shown = d.lines.filter((l) => show === 'all' || (show === 'cleared' ? l.cleared : !l.cleared));
  const suggested = d.lines.filter((l) => !l.cleared && l.suggestion);
  const zero = isZero(d.difference);
  return (
    <div>
      <div style={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr) auto', alignItems: 'center', gap: 12, marginTop: 12, marginBottom: 12 }}>
        <div><button data-icon="back" title="Back" aria-label="Back" className="btn" onClick={onBack}>← Back</button></div>
        <span /><h1 className="sronly">Reconciliation of {d.account} to {fd(d.statementDate)}</h1>
        <div style={{ display: 'inline-flex', gap: 6, justifyContent: 'flex-end' }}>
          <button className="btn" onClick={() => setAsReport(true)}>Report</button>
          {d.status === 'in_progress' && <>
            <button className="btn" disabled={!can} title={can ? '' : 'Your role cannot reconcile'} onClick={() => setDialog('change')}>Change statement…</button>
            <button data-icon="trash" className="btn" disabled={!can} onClick={() => void discard()}>Discard</button>
            <button className="btn primary" disabled={!can || !d.canFinish} title={!can ? 'Your role cannot reconcile' : d.canFinish ? '' : 'The difference must be exactly zero'} onClick={() => setDialog('finish')}>Finish…</button>
          </>}
          {d.status === 'finished' && <button className="btn" disabled={!can || !d.canUndo} title={!can ? 'Your role cannot reconcile' : d.undoProblem ?? 'Release these lines again'} onClick={() => setDialog('undo')}>Undo…</button>}
        </div>
      </div>
      <Err msg={error ?? rec.error} />
      <div className="card">
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <div><b>{d.account}</b> <Chip s={d.status} /><div className="muted">Statement ending {fd(d.statementDate)}. Started by {d.startedBy}{d.finishedBy ? `, finished by ${d.finishedBy}` : ''}{d.undoneBy ? `, undone by ${d.undoneBy}: ${d.undoReason}` : ''}.</div></div>
        </div>
        <dl className="kv" aria-label="Reconciliation figures" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '8px 24px', margin: '12px 0 0' }}>
          <Fig label="Statement ending balance" value={fmt(d.endingBalance)} />
          <Fig label={d.openingEntered ? 'Opening balance (entered)' : 'Opening balance'} value={fmt(d.openingBalance)} />
          <Fig label={`Cleared (${d.totals.clearedCount ?? 0} line${d.totals.clearedCount === 1 ? '' : 's'})`} value={d.totals.cleared === null ? '' : fmt(d.totals.cleared)} />
          <Fig label="Difference" value={d.difference === null ? '' : fmt(d.difference)} tone={d.difference === null ? undefined : zero ? 'ok' : 'bad'} note="ending balance − (opening + cleared)" />
        </dl>
        {d.status === 'in_progress' && !zero && <p className="muted" style={{ marginBottom: 0 }}>The difference must be exactly zero before this can be finished. Tick the lines that appear on the statement; a line that is on the statement but not here means something is missing from your books.</p>}
        {d.status === 'in_progress' && zero && <p style={{ marginBottom: 0 }}><span className="chip posted">Difference is zero</span> You can finish.</p>}
        {d.status === 'finished' && <p className="muted" style={{ marginBottom: 0 }}>This reconciliation is finished and frozen. {d.canUndo ? 'To change it, undo it (with a reason).' : d.undoProblem}</p>}
      </div>
      <FitCard>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <div className="row" style={{ gap: 8 }}>
            <label className="muted" htmlFor="rec-show">Show</label>
            <Combobox ariaLabel="Show" value={show} onChange={(v) => setShow(v as 'all' | 'open' | 'cleared')} options={[{ value: 'all', label: 'All lines' }, { value: 'open', label: 'Not cleared' }, { value: 'cleared', label: 'Cleared' }]} />
          </div>
          {d.status === 'in_progress' && <div className="row" style={{ gap: 6 }}>
            <button className="btn" disabled={!editable || busy || suggested.length === 0} title={suggested.length === 0 ? 'No statement line matches a line here by exact amount' : 'Tick the lines that a statement line of the same amount points at'} onClick={() => void tick(suggested.map((l) => l.lineId), true)}>Tick {suggested.length} suggested</button>
            <button className="btn" disabled={!editable || busy || shown.every((l) => l.cleared)} onClick={() => void tick(shown.filter((l) => !l.cleared).map((l) => l.lineId), true)}>Tick all shown</button>
            <button className="btn" disabled={!editable || busy || !shown.some((l) => l.cleared)} onClick={() => void tick(shown.filter((l) => l.cleared).map((l) => l.lineId), false)}>Untick all shown</button>
          </div>}
        </div>
        {d.lines.length === 0 ? <p className="muted">No posted lines of this account up to {fd(d.statementDate)}.</p> : shown.length === 0 ? <p className="muted">Nothing to show here.</p> :
          <DataList rowKey={(l) => l.lineId} rows={shown}
            columns={[
            { key: 'c0', header: 'Cleared', cell: (l) => <><input type="checkbox" checked={l.cleared} disabled={!editable} aria-label={`Cleared: ${fd(l.date)} ${l.memo || 'entry ' + l.entryNumber} ${fmt(l.amount)}`} onChange={(e) => void tick([l.lineId], e.target.checked)} /></> },
            { key: 'c1', header: 'Date', style: { whiteSpace: 'nowrap' }, cell: (l) => <>{fd(l.date)}</> },
            { key: 'c2', header: 'Entry', cell: (l) => <><button className="btn" aria-label={`Open entry ${l.entryNumber}`} onClick={() => go('journal', { entryId: l.entryId })}>#{l.entryNumber}</button></> },
            { key: 'c3', header: 'Description', cell: (l) => <>{l.memo}{l.clearedLater && <span className="muted"> (cleared by a later reconciliation)</span>}</> },
            { key: 'c4', header: 'Amount', align: 'right', style: { whiteSpace: 'nowrap' }, cell: (l) => <>{fmt(l.amount)}</> },
            { key: 'c5', header: 'Statement', cell: (l) => <>{l.suggestion && <span className="chip posted" title={`${l.suggestion.linked ? 'Linked to this entry. ' : ''}Statement line of ${fd(l.suggestion.date)}: ${l.suggestion.description}`}>{l.suggestion.linked ? 'Linked' : 'Same amount'}: {fd(l.suggestion.date)} {l.suggestion.description}</span>}</> },
            ]} />}
      </FitCard>
      {dialog === 'finish' && <FinishModal d={d} fmt={fmt} onClose={() => setDialog(null)} onDone={() => { setDialog(null); toast('Reconciliation finished.'); rec.reload(); }} />}
      {dialog === 'change' && <ChangeModal d={d} fmt={fmt} onClose={() => setDialog(null)} onDone={() => { setDialog(null); toast('Statement changed.'); rec.reload(); }} />}
      {dialog === 'undo' && <ReasonModal title="Undo reconciliation" prompt={`Undo the reconciliation of ${d.account} to ${fd(d.statementDate)}? Its ${d.totals.clearedCount} lines are released and can be cleared again. Say why. The reason is kept in the change log.`} confirmLabel="Undo reconciliation" onClose={() => setDialog(null)}
        onConfirm={(reason) => { api('POST', `/api/reconciliations/${id}/undo`, { reason }).then(() => { setDialog(null); toast('Reconciliation undone.'); rec.reload(); }).catch((e) => { setDialog(null); fail(e, setError); }); }} />}
    </div>
  );
}

function Fig({ label, value, tone, note }: { label: string; value: string; tone?: 'ok' | 'bad'; note?: string }) {
  return <div><dt className="muted" style={{ fontSize: 12 }}>{label}</dt><dd style={{ margin: 0, fontSize: 18, fontWeight: 600, fontVariantNumeric: 'tabular-nums', color: tone === 'bad' ? 'var(--bad)' : tone === 'ok' ? 'var(--ok)' : undefined }}>{value}</dd>{note && <div className="muted" style={{ fontSize: 12 }}>{note}</div>}</div>;
}


// ================================================================== dialogs

function FinishModal({ d, fmt, onClose, onDone }: { d: ReconciliationDetail; fmt: Fmt; onClose: () => void; onDone: () => void }) {
  const fid = useId();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async () => { setBusy(true); setError(null); try { await api('POST', `/api/reconciliations/${d.id}/finish`, {}); onDone(); } catch (e) { fail(e, setError); setBusy(false); } };
  return (
    <Modal title="Finish reconciliation" onClose={onClose} dismissible={false}>
      <Err msg={error} />
      <form id={fid} onSubmit={(e) => { e.preventDefault(); void go(); }}>
        <p style={{ marginTop: 0 }}>Finish the reconciliation of <b>{d.account}</b> to {fd(d.statementDate)}? The statement's ending balance is {fmt(d.endingBalance)}, the {d.totals.clearedCount} cleared lines and the opening balance add up to it, and the difference is zero.</p>
        <p className="muted" style={{ marginBottom: 0 }}>Once finished it is frozen: its lines cannot be ticked or unticked, and an entry with a cleared line cannot be reversed or voided. Only the latest finished reconciliation can be undone, with a reason.</p>
        <ModalActions>
          <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose}>Cancel</button><span className="spacer" />
          <button type="submit" form={fid} className="btn primary" disabled={busy}>{busy ? 'Finishing…' : 'Finish reconciliation'}</button>
        </ModalActions>
      </form>
    </Modal>
  );
}

function ChangeModal({ d, fmt, onClose, onDone }: { d: ReconciliationDetail; fmt: Fmt; onClose: () => void; onDone: () => void }) {
  const fid = useId();
  const [date, setDate] = useState(d.statementDate);
  const [ending, setEnding] = useState(d.endingBalance);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async () => { setBusy(true); setError(null); setIssues([]); try { await api('PUT', `/api/reconciliations/${d.id}`, { statementDate: date, endingBalance: ending.trim() }); onDone(); } catch (e) { fail(e, setError, setIssues); setBusy(false); } };
  return (
    <Modal title="Change statement" onClose={onClose} dismissible={false}>
      <Err msg={error} />
      <form id={fid} onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <p className="sub" style={{ marginTop: 0 }}>The opening balance ({fmt(d.openingBalance)}) is fixed. Lines you ticked must be dated on or before the new date.</p>
        <label className="f" htmlFor={`${fid}-date`}>Statement ending date</label>
        <Field bare error={issueAt(issues, 'statementDate')}><DateInput id={`${fid}-date`} value={date} onChange={(e) => setDate(e.target.value)} /></Field>
        <label className="f" htmlFor={`${fid}-end`} style={{ marginTop: 8 }}>Statement ending balance</label>
        <Field bare error={issueAt(issues, 'endingBalance')}><input id={`${fid}-end`} className="amt" inputMode="decimal" value={ending} onChange={(e) => setEnding(e.target.value)} /></Field>
        <ModalActions>
          <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose}>Cancel</button><span className="spacer" />
          <button type="submit" form={fid} className="btn primary" disabled={busy || !date || !ending.trim()}>{busy ? 'Saving…' : 'Save'}</button>
        </ModalActions>
      </form>
    </Modal>
  );
}

// ================================================================== the report (printable) and its CSV

function ReconcileReport({ d, fmt, canExport, onBack }: { d: ReconciliationDetail; fmt: Fmt; canExport: boolean; onBack: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const cleared = d.lines.filter((l) => l.cleared);
  const open = d.lines.filter((l) => !l.cleared);
  return (
    <div className="recon-report">
      <div className="no-print" style={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr) auto', alignItems: 'center', gap: 12, marginTop: 12, marginBottom: 12 }}>
        <div><button data-icon="back" title="Back" aria-label="Back" className="btn" onClick={onBack}>← Back</button></div>
        <span />
        <div style={{ display: 'inline-flex', gap: 6 }}>
          <button className="btn" disabled={!canExport} title={canExport ? '' : 'Your role cannot export'} onClick={() => downloadFile(`/api/reconciliations/${d.id}/csv`, `reconciliation-${d.account.split(' ')[0]}-${d.statementDate}.csv`).catch((e) => fail(e, setError))}>Export CSV</button>
          <button className="btn primary" onClick={() => window.print()}>Print</button>
        </div>
      </div>
      <Err msg={error} />
      <div className="card">
        <h1 style={{ marginTop: 0 }}>Bank reconciliation report</h1>
        {d.status !== 'finished' && <div className="banner warn">{d.status === 'in_progress' ? 'This reconciliation is not finished. The figures can still change.' : `This reconciliation was undone${d.undoReason ? `: ${d.undoReason}` : ''}. It is not in force.`}</div>}
        <table aria-label="Summary"><tbody>
          <tr><th scope="row" style={{ textAlign: 'left' }}>Account</th><td>{d.account}</td></tr>
          <tr><th scope="row" style={{ textAlign: 'left' }}>Statement ending date</th><td>{fd(d.statementDate)}</td></tr>
          <tr><th scope="row" style={{ textAlign: 'left' }}>Status</th><td>{STATUS[d.status].label}{d.finishedAt ? `, finished ${fd(d.finishedAt.slice(0, 10))} by ${d.finishedBy}` : ''}</td></tr>
          <tr><th scope="row" style={{ textAlign: 'left' }}>Started</th><td>{fd(d.startedAt.slice(0, 10))} by {d.startedBy}</td></tr>
          <tr><th scope="row" style={{ textAlign: 'left' }}>{d.openingEntered ? 'Opening balance (entered, not proven by an earlier reconciliation)' : 'Opening balance'}</th><td className="num">{fmt(d.openingBalance)}</td></tr>
          <tr><th scope="row" style={{ textAlign: 'left' }}>Cleared ({d.totals.clearedCount ?? 0} lines)</th><td className="num">{d.totals.cleared === null ? '' : fmt(d.totals.cleared)}</td></tr>
          <tr><th scope="row" style={{ textAlign: 'left' }}>Statement ending balance</th><td className="num">{fmt(d.endingBalance)}</td></tr>
          <tr><th scope="row" style={{ textAlign: 'left' }}>Difference</th><td className="num"><b>{d.difference === null ? '' : fmt(d.difference)}</b></td></tr>
          <tr><th scope="row" style={{ textAlign: 'left' }}>Ledger balance on {fd(d.statementDate)} (as the books stand now)</th><td className="num">{d.totals.ledgerBalance === null ? '' : fmt(d.totals.ledgerBalance)}</td></tr>
        </tbody></table>
        <h2>Cleared lines</h2>
        {cleared.length === 0 ? <p className="muted">None.</p> : <ReportTable lines={cleared} fmt={fmt} total={d.totals.cleared ?? '0'} totalLabel="Total cleared" />}
        <h2>Not cleared on this date</h2>
        <p className="muted">Lines of the books dated up to the statement date that the bank had not yet counted (as the books stand now).</p>
        {open.length === 0 ? <p className="muted">None.</p> : <ReportTable lines={open} fmt={fmt} total={d.totals.uncleared} totalLabel="Total not cleared" />}
      </div>
    </div>
  );
}

function ReportTable({ lines, fmt, total, totalLabel }: { lines: ReconciliationLine[]; fmt: Fmt; total: string; totalLabel: string }) {
  return (
    <SortTable><thead><tr><th>Date</th><th>Entry</th><th>Description</th><th className="num">Amount</th></tr></thead><tbody>
      {lines.map((l) => <tr key={l.lineId}><td style={{ whiteSpace: 'nowrap' }}>{fd(l.date)}</td><td>#{l.entryNumber}</td><td>{l.memo}{l.clearedLater ? ' (cleared later)' : ''}</td><td className="num">{fmt(l.amount)}</td></tr>)}
      <tr><td colSpan={3}><b>{totalLabel}</b></td><td className="num"><b>{fmt(total)}</b></td></tr>
    </tbody></SortTable>
  );
}
