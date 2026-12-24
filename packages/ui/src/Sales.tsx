// Sales screens. Rule: nothing here works out money. Totals, balances, suggested amounts and "can this be done?" all come
// from the engine, and a button is switched off whenever the engine says the action would be refused.
import { SortTable } from './SortTable.tsx';
import { HandPostedPanel } from './HandPosted.tsx';
import { AddBtn } from './AddBtn.tsx';
import { confirmBox } from './Confirm';
import { FitCard } from './FitCard.tsx';
import { Combobox } from './Combobox.tsx';
import { DataList, DataTable, useDataTable, type Column } from './DataTable.tsx';
import { Field } from './Field.tsx';
import { Modal, ModalActions } from './Modal.tsx';
import { Slideout, SlideoutActions } from './Slideout.tsx';
import { DateInput, fd, fdText } from './dates.tsx';
import { ListBar, NoMatches, matches, useSearch } from './ListBar.tsx';
import { useOverlayExit } from './NewOverlay.ts';
import { ConflictNotice, WorkingHere, isConflict, useLiveTick } from './Live.tsx';
import { Fragment, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  api, ApiFailure, openFile, bankAccounts, NO_BANK_HINT,
  type Account, type ApplyOptions, type Aging, type CheckResult, type CreditMemo, type Customer, type CustomerDetail, type DocPreview, type Invoice, type Issue,
  type Payment, type PaymentPreview, type Settings, type TaxRate,
} from './api.ts';
import { Notify, toast } from './Toast.tsx';
import { useCan } from './Auth.tsx';
import { Attachments, CreateFilesField, FilesNotAttached, useCreateFiles } from './Productivity.tsx';
import { AllowancePanel } from './Allowance.tsx';
import { gridEnter, gridPaste, pastedNumber } from './grid.ts';

export type Go = (tab: string, params?: any) => void;
export type Fmt = (v: string) => string;
const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
export const todayIso = () => new Date().toISOString().slice(0, 10);

export function useGet<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const liveTick = useLiveTick(); // someone else changed something: read again, keeping what is shown until the new answer arrives
  useEffect(() => {
    if (!path) { setData(null); return; }
    let live = true;
    api<T>('GET', path).then((d) => { if (live) { setData(d); setError(null); } }).catch((e) => { if (live) setError(e instanceof Error ? e.message : 'Failed to load'); });
    return () => { live = false; };
  }, [path, tick, liveTick]);
  return { data, error, reload: () => setTick((t) => t + 1) };
}
/** Said on a report that has no cash basis: it is the books on the accrual basis, and a request for the cash basis is refused. */
export const AccrualOnly = ({ why }: { why: string }) => <span className="chip posted" title={`${why} There is no cash-basis version of this report.`}>Accrual basis only</span>;
export const Err = ({ msg, issues }: { msg: string | null; issues?: Issue[] }) =>
  <Notify kind="err" message={msg} issues={issues?.filter((i) => !i.path.startsWith('lines.'))} />;
export function fail(e: unknown, set: (m: string) => void, setIssues?: (i: Issue[]) => void) {
  if (e instanceof ApiFailure) { set(e.message); setIssues?.(e.issues); } else set('Unexpected error');
}
const statusClass = (s: string) => (['paid', 'used', 'available', 'posted'].includes(s) ? 'posted' : ['overdue', 'voided'].includes(s) ? 'rev' : 'draft');
export const Chip = ({ s }: { s: string }) => <span className={'chip ' + statusClass(s)}>{s}</span>;
export const issueAt = (issues: Issue[], path: string) => issues.find((i) => i.path === path)?.message;

// ================================================================== customers

const blankCustomer = { name: '', email: '', phone: '', address: '', taxId: '', termsDays: '30', notes: '' };

export function Customers({ fmt, go, params, defaultTerms, accounts, settings }: { fmt: Fmt; go: Go; params?: any; defaultTerms: number; accounts: Account[]; settings: Settings }) {
  const can = useCan()('sales.write');
  const [view, setView] = useState<string | null>(params?.customerId ?? (params?.create ? 'new' : null));
  useOverlayExit(params, view);
  const [showArchived, setShowArchived] = useState(false);
  const list = useGet<Customer[]>('/api/customers');
  const [q, setQ] = useSearch();
  const [tab, setTab] = useState('details');
  const [linked, setLinked] = useState<{ kind: LinkedKind; id: string } | null>(null); // an invoice, credit memo or payment opened from this customer's Account tab
  const close = () => { setView(null); setLinked(null); list.reload(); };
  const openCustomer = (id: string | null) => { setTab('details'); setView(id); };
  const open = view && view !== 'new' ? (list.data ?? []).find((c) => c.id === view) : undefined;
  const rows = (list.data ?? []).filter((c) => (showArchived || !c.archived) && matches(q, c.name, c.email, c.phone, `${c.termsDays} days`, fmt(c.owes), c.owes));
  const customerColumns: Column<Customer>[] = [
    { key: 'name', header: 'Customer', sort: 'text', value: (c) => c.name, cell: (c) => c.name },
    { key: 'terms', header: 'Terms', sort: 'number', value: (c) => c.termsDays, cell: (c) => <span className="muted">{c.termsDays} days</span> },
    { key: 'owes', header: 'Owes', align: 'right', sort: 'amount', value: (c) => c.owes, cell: (c) => fmt(c.owes) },
    { key: 'credit', header: 'Credit memos', align: 'right', sort: 'amount', value: (c) => c.creditMemoCredit, cell: (c) => fmt(c.creditMemoCredit) },
    { key: 'unapplied', header: 'Unapplied payments', align: 'right', sort: 'amount', value: (c) => c.unappliedPayments, cell: (c) => fmt(c.unappliedPayments) },
    { key: 'archived', cell: (c) => c.archived && <span className="chip draft">archived</span> },
  ];
  const customerTable = useDataTable(rows, customerColumns);
  return (
    <>
      {view === 'new' && <NewPartyModal kind="customer" defaultTerms={defaultTerms} onClose={() => setView(null)} onCreated={(id) => { list.reload(); openCustomer(id); }} />}
      <h1 className="sronly">Customers</h1>
      <ListBar query={q} onQuery={setQ} what="customers" tip="Who you sell to, what they owe, and any credit they hold with you."><label className="muted"><input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} /> Show archived</label></ListBar>
      <Err msg={list.error} />
      <FitCard>
        <DataTable table={customerTable} rowKey={(c) => c.id} empty={q.trim() ? <NoMatches query={q} /> : 'No customers yet. Add your first one.'} isSelected={(c) => view === c.id} onRowClick={(_, c) => openCustomer(c.id)} />
      </FitCard>
      {view && view !== 'new' && <Slideout title={open?.name ?? 'Customer'} onClose={close}
        tabs={[{ id: 'details', label: 'Details' }, { id: 'account', label: 'Account' }, { id: 'files', label: 'Files' }]} tab={tab} onTab={setTab}>
        <CustomerView key={view} tab={tab} id={view} fmt={fmt} go={go} onBack={close} onChanged={() => list.reload()} onOpenDoc={(kind, id) => setLinked({ kind, id })} />
      </Slideout>}
      {linked && <CustomerLinkedSlideout {...linked} fmt={fmt} go={go} accounts={accounts} settings={settings} onClose={() => { setLinked(null); list.reload(); }} />}
    </>
  );
}

/** The form for a new customer or vendor (the same fields), in a dialog over the list. Creating one opens it. */
export function NewPartyModal({ kind, defaultTerms, onClose, onCreated }: { kind: 'customer' | 'vendor'; defaultTerms: number; onClose: () => void; onCreated: (id: string) => void }) {
  const can = useCan()('sales.write');
  const [form, setForm] = useState({ ...blankCustomer, termsDays: String(defaultTerms) }); // starts with the company's default terms
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof blankCustomer, v: string) => setForm((cur) => ({ ...cur, [k]: v }));
  const f = (label: string, key: keyof typeof blankCustomer, node: React.ReactElement<{ className?: string }>) => (
    <div><label className="f">{label}</label><Field bare error={issueAt(issues, key)}>{node}</Field></div>
  );
  const create = async () => {
    if (busy || !can || !form.name.trim()) return;
    setBusy(true); setError(null); setIssues([]);
    try { const r = await api<{ id: string }>('POST', kind === 'customer' ? '/api/customers' : '/api/vendors', { ...form, termsDays: Number(form.termsDays) }); onCreated(r.id); }
    catch (e) { fail(e, setError, setIssues); setBusy(false); }
  };
  return (
    <Modal title={`New ${kind}`} onClose={onClose} dismissible={!busy}>
      <form id="new-party-form" className="partyform" onSubmit={(e) => { e.preventDefault(); void create(); }}>
        <Err msg={error} issues={issues} />
        <div className="grid2">
          {f('Name', 'name', <input autoFocus placeholder="Name" style={{ width: '100%' }} value={form.name} disabled={!can} onChange={(e) => set('name', e.target.value)} />)}
          {f('Payment terms (days)', 'termsDays', <input placeholder="30" style={{ width: 100 }} inputMode="numeric" value={form.termsDays} disabled={!can} onChange={(e) => set('termsDays', e.target.value)} />)}
          {f('Email', 'email', <input placeholder="name@example.com" style={{ width: '100%' }} value={form.email} disabled={!can} onChange={(e) => set('email', e.target.value)} />)}
          {f('Phone', 'phone', <input placeholder="(555) 123-4567" style={{ width: '100%' }} value={form.phone} disabled={!can} onChange={(e) => set('phone', e.target.value)} />)}
          {f('Address', 'address', <textarea placeholder="Street, city, postal code" rows={3} style={{ width: '100%', font: 'inherit' }} value={form.address} disabled={!can} onChange={(e) => set('address', e.target.value)} />)}
          {f('Tax ID', 'taxId', <input placeholder="Tax ID" value={form.taxId} disabled={!can} onChange={(e) => set('taxId', e.target.value)} />)}
        </div>
        <div style={{ marginTop: 12 }}><label className="f">Notes</label><textarea placeholder="Notes" rows={2} style={{ width: '100%', font: 'inherit' }} value={form.notes} disabled={!can} onChange={(e) => set('notes', e.target.value)} /></div>
        <ModalActions>
          <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose} disabled={busy}>Cancel</button><span className="spacer" />
          <button type="submit" form="new-party-form" className="btn primary" disabled={busy || !can || !form.name.trim()}>Create {kind}</button>
        </ModalActions>
      </form>
    </Modal>
  );
}

function CustomerView({ tab, id, fmt, go, onBack, onChanged, onOpenDoc }: { tab: string; id: string; fmt: Fmt; go: Go; onBack: () => void; onChanged: () => void; onOpenDoc: (kind: LinkedKind, id: string) => void }) {
  const can = useCan()('sales.write');
  const detail = useGet<CustomerDetail>(`/api/customers/${id}`);
  const archiveCheck = useGet<{ ok: boolean; message?: string }>(`/api/customers/${id}/archive-check`);
  const [form, setForm] = useState(blankCustomer);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const c = detail.data;
  // An existing customer saves itself: a moment after the last keystroke the changes are sent. `saved` is what the engine last confirmed.
  const saved = useRef('');
  const [status, setStatus] = useState('');
  const bodyOf = (f: typeof form) => ({ ...f, termsDays: Number(f.termsDays) });
  // What the screen holds is replaced by what the engine holds only while nobody is typing here: someone else's change never wipes out the
  // words being typed. If this person saves over it, the engine notices (the revision below) and says so.
  const rev = useRef(0);
  const loadedFor = useRef<string | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [taken, setTaken] = useState(0); // counts "Load their version" presses, so the screen is replaced even when nothing new arrived
  useEffect(() => {
    if (!c) return;
    const clean = JSON.stringify(bodyOf(form)) === saved.current;
    if (loadedFor.current === c.id && !clean) return;
    const f = { name: c.name, email: c.email, phone: c.phone, address: c.address, taxId: c.taxId, termsDays: String(c.termsDays), notes: c.notes };
    loadedFor.current = c.id;
    saved.current = JSON.stringify(bodyOf(f));
    rev.current = c.rev ?? 0;
    setForm(f); setConflict(null);
  }, [taken, c?.id, c?.rev, c?.name, c?.email, c?.phone, c?.address, c?.taxId, c?.termsDays, c?.notes]);
  useEffect(() => {
    if (!c || !can || !form.name.trim()) return;
    const body = bodyOf(form), json = JSON.stringify(body);
    if (json === saved.current) return;
    setStatus('');
    const t = setTimeout(async () => {
      setStatus('Saving…'); setError(null); setIssues([]);
      try { const r = await api<{ rev: number }>('PUT', `/api/customers/${id}`, { ...body, baseRev: rev.current }); saved.current = json; rev.current = r.rev; setConflict(null); setStatus(''); toast('Customer saved.'); onChanged(); } catch (e) { setStatus(''); if (isConflict(e)) setConflict(e.message); else fail(e, setError, setIssues); }
    }, 700);
    return () => clearTimeout(t);
  }, [form]);
  const set = (k: keyof typeof blankCustomer, v: string) => { setForm({ ...form, [k]: v }); };
  const act = async (fn: () => Promise<unknown>, after?: () => void) => {
    setError(null); setIssues([]);
    try { await fn(); detail.reload(); archiveCheck.reload(); onChanged(); after?.(); } catch (e) { fail(e, setError, setIssues); }
  };
  const f = (label: string, key: keyof typeof blankCustomer, node: React.ReactElement<{ className?: string }>) => (
    <div><label className="f">{label}</label><Field bare error={issueAt(issues, key)}>{node}</Field></div>
  );
  return (
    <>
      <Err msg={error ?? detail.error} issues={issues} />
      <WorkingHere record={`customers/${id}`} />
      {conflict && <ConflictNotice message={conflict} onLoad={() => { loadedFor.current = null; setTaken((n) => n + 1); detail.reload(); }} />}
      <SlideoutActions>
        {c && !c.hasDocuments && <button data-icon="trash" title="Delete" aria-label="Delete" className="btn danger" disabled={!can} onClick={async () => { if (await confirmBox(`Delete ${c.name}?`)) void act(() => api('DELETE', `/api/customers/${id}`), onBack); }}>Delete</button>}
        {c && !c.archived && <button data-icon="archive" aria-label="Archive" className="btn" disabled={!can || archiveCheck.data?.ok === false} title={archiveCheck.data?.ok === false ? archiveCheck.data.message : ''} onClick={() => act(() => api('POST', `/api/customers/${id}/archive`))}>Archive</button>}
        {c?.archived && <button data-icon="restore" title="Restore" aria-label="Restore" className="btn" disabled={!can} onClick={() => act(() => api('POST', `/api/customers/${id}/unarchive`))}>Restore</button>}
        {c && <StatementButton customerId={id} name={c.name} fmt={fmt} />}
        {c && <button className="btn" disabled={!can || c.archived} onClick={() => go('creditmemos', { newFor: id })}>New credit memo</button>}
        {c && <button className="btn" disabled={!can || c.archived} onClick={() => go('payments', { newFor: id })}>Record payment</button>}
        {c && <AddBtn noun="Invoice" disabled={!can || c.archived} onClick={() => go('invoices', { newFor: id })} />}
      </SlideoutActions>
      <div hidden={tab !== 'details'}>
      {c?.archived && <div className="banner warn">This customer is archived. Restore it to use it again.</div>}
      <div className="card"><div className="grid2">
        {f('Name', 'name', <input placeholder="Name" style={{ width: '100%' }} value={form.name} disabled={!can} onChange={(e) => set('name', e.target.value)} />)}
        {f('Payment terms (days)', 'termsDays', <input placeholder="30" style={{ width: 100 }} inputMode="numeric" value={form.termsDays} disabled={!can} onChange={(e) => set('termsDays', e.target.value)} />)}
        {f('Email', 'email', <input placeholder="name@example.com" style={{ width: '100%' }} value={form.email} disabled={!can} onChange={(e) => set('email', e.target.value)} />)}
        {f('Phone', 'phone', <input placeholder="(555) 123-4567" style={{ width: '100%' }} value={form.phone} disabled={!can} onChange={(e) => set('phone', e.target.value)} />)}
        {f('Address', 'address', <textarea placeholder="Street, city, postal code" rows={3} style={{ width: '100%', font: 'inherit' }} value={form.address} disabled={!can} onChange={(e) => set('address', e.target.value)} />)}
        {f('Tax ID', 'taxId', <input placeholder="Tax ID" value={form.taxId} disabled={!can} onChange={(e) => set('taxId', e.target.value)} />)}
      </div>
        <div style={{ marginTop: 12 }}><label className="f">Notes</label><textarea placeholder="Notes" rows={2} style={{ width: '100%', font: 'inherit' }} value={form.notes} disabled={!can} onChange={(e) => set('notes', e.target.value)} /></div>
        {c && <p className="muted" style={{ marginBottom: 0 }}>{status || 'Changes are saved automatically.'}</p>}
        {c && !c.archived && archiveCheck.data?.ok === false && <p className="muted" style={{ marginBottom: 0 }}>Cannot archive yet: {archiveCheck.data.message}</p>}
      </div>
      </div>
      <div hidden={tab !== 'files'}>{c && <Attachments kind="customer" id={id} bare />}</div>
      <div hidden={tab !== 'account'}>
      {c && (
        <>
          <div className="card">
            <div className="row"><b>Owes</b><span className="spacer" /><b>{fmt(c.owes)}</b></div>
            {c.openInvoices.length === 0 ? <p className="muted" style={{ marginBottom: 0 }}>No open invoices.</p> : (
              <DataList inline rows={c.openInvoices} rowKey={(i) => i.id} onRowClick={(_, i) => onOpenDoc('invoice', i.id)} columns={[
                { key: 'label', header: 'Invoice', sort: 'text', value: (i) => i.label, cell: (i) => i.label },
                { key: 'due', header: 'Due', sort: 'date', value: (i) => i.dueDate, cell: (i) => fd(i.dueDate) },
                { key: 'status', header: 'Status', sort: 'text', value: (i) => i.displayStatus, cell: (i) => <Chip s={i.displayStatus} /> },
                { key: 'balance', header: 'Balance', align: 'right', sort: 'amount', value: (i) => i.balance, cell: (i) => fmt(i.balance) },
              ]} />
            )}
          </div>
          {(c.credits.payments.length > 0 || c.credits.creditMemos.length > 0) && (
            <div className="card"><b>Credit this customer holds</b>
              <DataList inline rowKey={(r) => r.id} onRowClick={(_, r) => onOpenDoc(r.kind, r.id)}
                rows={[
                  ...c.credits.payments.map((p) => ({ id: p.id, kind: 'payment' as const, label: p.label, what: `unapplied payment · ${fd(p.date)}`, remainder: p.remainder })),
                  ...c.credits.creditMemos.map((m) => ({ id: m.id, kind: 'credit_memo' as const, label: m.label, what: `credit memo · ${fd(m.date)}`, remainder: m.remainder })),
                ]}
                columns={[
                  { key: 'label', cell: (r) => r.label },
                  { key: 'what', className: 'muted', cell: (r) => r.what },
                  { key: 'remainder', align: 'right', cell: (r) => fmt(r.remainder) },
                ]} />
            </div>
          )}
        </>
      )}
      </div>
    </>
  );
}

type LinkedKind = 'invoice' | 'credit_memo' | 'payment';

/** An invoice, credit memo or payment opened in place from the customer's Account tab: the same slideout it has on its own page, stacked over the customer, so closing it returns to where the person was. */
function CustomerLinkedSlideout({ kind, id: first, fmt, go, accounts, settings, onClose }: { kind: LinkedKind; id: string; fmt: Fmt; go: Go; accounts: Account[]; settings: Settings; onClose: () => void }) {
  const [id, setId] = useState(first);
  useEffect(() => setId(first), [first, kind]); // another record chosen while this slideout is open: it stays, its contents swap
  const [tab, setTab] = useState('details');
  const base = kind === 'invoice' ? 'invoices' : kind === 'credit_memo' ? 'credit-memos' : 'payments';
  const d = useGet<{ status: string; displayStatus?: string; customerName: string; remainder?: string }>(`/api/${base}/${id}`);
  const x = d.data;
  const amber = kind === 'payment' ? x?.remainder !== '0' : ['open', 'overdue', 'available'].includes(x?.displayStatus ?? '');
  const tone = x?.displayStatus === 'overdue' ? 'danger' : x?.status === 'draft' || (x?.status === 'posted' && amber) ? 'draft' : x?.status === 'posted' ? 'posted' : x?.status === 'voided' ? 'danger' : undefined;
  const title = x ? `${cap(x.status === 'draft' ? 'draft' : kind === 'payment' ? x.status : x.displayStatus ?? x.status)} - ${x.customerName}` : cap(kind === 'payment' ? 'payment received' : NOUN[kind]);
  const reload = () => d.reload();
  return (
    <Slideout tone={tone} title={title} onClose={onClose} tabs={[{ id: 'details', label: 'Details' }, { id: 'files', label: 'Files' }]} tab={tab} onTab={setTab}>
      {kind === 'payment'
        ? <PaymentDetail key={id} onChanged={reload} tab={tab} id={id} fmt={fmt} go={go} accounts={accounts} settings={settings} />
        : <DocView key={id} onChanged={reload} tab={tab} kind={kind} id={id} fmt={fmt} go={go} accounts={accounts} settings={settings} onBack={onClose} onOpen={(n) => { reload(); setId(n); }} />}
    </Slideout>
  );
}

// ================================================================== invoices and credit memos

/** Either kind of document, for the screens that handle both. */
type AnyDoc = Omit<Invoice, 'kind'> & Omit<CreditMemo, 'kind'> & { kind: 'invoice' | 'credit_memo' };
const BASE = { invoice: 'invoices', credit_memo: 'credit-memos' } as const;
type Kind = keyof typeof BASE;
const NOUN = { invoice: 'invoice', credit_memo: 'credit memo' } as const;

export function Documents({ kind, fmt, go, params, accounts, settings }: { kind: Kind; fmt: Fmt; go: Go; params?: any; accounts: Account[]; settings: Settings }) {
  const can = useCan()('sales.write');
  const base = BASE[kind];
  const [view, setView] = useState<string | null>(params?.id ?? (params?.newFor || params?.create ? 'new' : null));
  useOverlayExit(params, view);
  const [filter, setFilter] = useState('all');
  const list = useGet<(Invoice | CreditMemo)[]>(`/api/${base}?status=${filter}`);
  const [q, setQ] = useSearch();
  const shown = (list.data ?? []).filter((d) => matches(q, d.label, d.customerName, d.date, fd(d.date), (d as Invoice).dueDate, fd((d as Invoice).dueDate), d.displayStatus, fmt(d.total), d.total));
  const filters = kind === 'invoice' ? ['all', 'draft', 'open', 'overdue', 'paid', 'voided'] : ['all', 'draft', 'available', 'used', 'voided'];
  const open = view && view !== 'new' ? (list.data ?? []).find((d) => d.id === view) : undefined;
  // amber while something is still to be done (a draft, an invoice still owed, a credit still unused); green once settled; red when voided or overdue
  const tone = open?.displayStatus === 'overdue' ? 'danger' : view === 'new' || open?.status === 'draft' || ['open', 'available'].includes(open?.displayStatus ?? '') ? 'draft' : open?.status === 'posted' ? 'posted' : open?.status === 'voided' ? 'danger' : undefined;
  const title = open ? `${cap(open.status === 'draft' ? 'draft' : open.displayStatus)} - ${open.customerName}` : cap(NOUN[kind]);
  const [tab, setTab] = useState('details');
  const close = () => { setView(null); list.reload(); };
  const openDoc = (id: string | null) => { setTab('details'); setView(id); };
  const docColumns: Column<Invoice | CreditMemo>[] = [
    { key: 'label', header: 'No.', sort: 'text', value: (d) => d.label, cell: (d) => d.label },
    { key: 'customer', header: 'Customer', sort: 'text', value: (d) => d.customerName, cell: (d) => d.customerName },
    { key: 'date', header: 'Date', sort: 'date', value: (d) => d.date, cell: (d) => fd(d.date) },
    ...(kind === 'invoice' ? [{ key: 'due', header: 'Due', sort: 'date' as const, value: (d: Invoice | CreditMemo) => (d as Invoice).dueDate, cell: (d: Invoice | CreditMemo) => fd((d as Invoice).dueDate) }] : []),
    { key: 'status', header: 'Status', sort: 'text', value: (d) => d.displayStatus, cell: (d) => <><Chip s={d.displayStatus} />{kind === 'invoice' && (d as Invoice).daysOverdue > 0 && <span className="muted"> {(d as Invoice).daysOverdue}d late</span>}</> },
    { key: 'total', header: 'Total', align: 'right', sort: 'amount', value: (d) => d.total, cell: (d) => fmt(d.total) },
    { key: 'rest', header: kind === 'invoice' ? 'Balance' : 'Unused', align: 'right', sort: 'amount', value: (d) => kind === 'invoice' ? (d as Invoice).balance : (d as CreditMemo).remainder, cell: (d) => fmt(kind === 'invoice' ? (d as Invoice).balance : (d as CreditMemo).remainder) },
  ];
  const docTable = useDataTable(shown, docColumns);
  return (
    <>
      {view === 'new' && (
        <Modal title={`New ${NOUN[kind]}`} dismissible={false} onClose={close}>
          <DocEditor tab="details" kind={kind} prefillCustomer={params?.newFor} fmt={fmt} accounts={accounts} settings={settings} onBack={close} onOpen={(id) => { list.reload(); openDoc(id); }} />
        </Modal>
      )}
      <h1 className="sronly">{kind === 'invoice' ? 'Invoices' : 'Credit memos'}</h1>
      <ListBar query={q} onQuery={setQ} what={kind === 'invoice' ? 'invoices' : 'credit memos'} tip={kind === 'invoice' ? 'Once posted, an invoice is locked. A mistake is fixed by voiding it and issuing a new one.' : 'A credit memo reduces what a customer owes. Apply it to an invoice or refund it.'} />
      <div className="tabs" role="tablist" aria-label="Show" style={{ marginBottom: 12 }}>{filters.map((f) => <button key={f} type="button" role="tab" aria-selected={filter === f} className={filter === f ? 'on' : ''} onClick={() => setFilter(f)}>{f.charAt(0).toUpperCase() + f.slice(1)}</button>)}</div>
      <Err msg={list.error} />
      <FitCard>
        <DataTable table={docTable} rowKey={(d) => d.id} empty={q.trim() ? <NoMatches query={q} /> : 'Nothing here yet.'} isSelected={(d) => view === d.id} onRowClick={(_, d) => openDoc(d.id)} />
      </FitCard>
      {view && view !== 'new' && <Slideout tone={tone} title={title} onClose={close} tabs={[{ id: 'details', label: 'Details' }, { id: 'files', label: 'Files' }]} tab={tab} onTab={setTab}>
        <DocView key={view} onChanged={() => list.reload()} tab={tab} kind={kind} id={view} prefillCustomer={params?.newFor} fmt={fmt} go={go} accounts={accounts} settings={settings} onBack={close} onOpen={(id) => { list.reload(); openDoc(id); }} />
      </Slideout>}
    </>
  );
}

function DocView(p: { onChanged?: () => void; tab: string; kind: Kind; id: string; prefillCustomer?: string; fmt: Fmt; go: Go; accounts: Account[]; settings: Settings; onBack: () => void; onOpen: (id: string) => void }) {
  const isNew = p.id === 'new';
  const doc = useGet<AnyDoc>(isNew ? null : `/api/${BASE[p.kind]}/${p.id}`);
  // "Load their version": the draft is read again and the editor starts over from it, dropping what was typed on the old copy.
  const [loaded, setLoaded] = useState<{ doc: AnyDoc; gen: number } | null>(null);
  const take = async () => { const d = await api<AnyDoc>('GET', `/api/${BASE[p.kind]}/${p.id}`); setLoaded({ doc: d, gen: (loaded?.gen ?? 0) + 1 }); };
  if (!isNew && doc.error) return <Err msg={doc.error} />;
  if (!isNew && !doc.data) return <span className="muted">Loading…</span>;
  const open = isNew ? null : `${BASE[p.kind]}/${p.id}`;
  if (isNew || doc.data!.status === 'draft') return <><WorkingHere record={open} /><DocEditor key={loaded?.gen ?? 0} {...p} doc={isNew ? undefined : (loaded?.doc ?? doc.data!)} onLoadTheirs={take} /></>;
  return <><WorkingHere record={open} /><DocDetail {...p} doc={doc.data!} reload={() => { doc.reload(); p.onChanged?.(); }} /></>;
}

type EditLine = { description: string; quantity: string; unitPrice: string; revenueAccountId: string; taxRateId: string; discountPercent: string };

function DocEditor({ tab, kind, doc, prefillCustomer, fmt, accounts, settings, onBack, onOpen, onLoadTheirs }: {
  onLoadTheirs?: () => void;
  tab: string; kind: Kind; doc?: AnyDoc; prefillCustomer?: string; fmt: Fmt; accounts: Account[]; settings: Settings; onBack: () => void; onOpen: (id: string) => void;
}) {
  const base = BASE[kind];
  const can = useCan()('sales.write');
  const customers = useGet<Customer[]>('/api/customers');
  const taxRates = useGet<TaxRate[]>('/api/tax-rates');
  const revenue = useMemo(() => accounts.filter((a) => a.type === 'revenue' && !a.archived), [accounts]);
  const blank = (): EditLine => ({ description: '', quantity: '1', unitPrice: '', revenueAccountId: revenue[0]?.id ?? '', taxRateId: '', discountPercent: '' });
  const [customerId, setCustomerId] = useState(doc?.customerId ?? prefillCustomer ?? '');
  const [date, setDate] = useState(doc?.date ?? todayIso());
  const [dueDate, setDueDate] = useState(kind === 'invoice' ? doc?.dueDate ?? '' : '');
  const [related, setRelated] = useState((kind === 'credit_memo' && doc?.relatedInvoiceId) || '');
  const [reference, setReference] = useState(doc?.reference ?? '');
  const [memo, setMemo] = useState(doc?.memo ?? '');
  const [inclusive, setInclusive] = useState(doc?.pricesIncludeTax ?? false);
  const [lines, setLines] = useState<EditLine[]>(
    doc?.lines?.length ? doc.lines.map((l) => ({ description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, revenueAccountId: l.revenueAccountId, taxRateId: l.taxRateId ?? '', discountPercent: l.discountPercent && l.discountPercent !== '0' ? l.discountPercent : '' })) : [blank()],
  );
  const [preview, setPreview] = useState<DocPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [busy, setBusy] = useState(false);
  const customerInvoices = useGet<Invoice[]>(kind === 'credit_memo' && customerId ? `/api/invoices?customerId=${customerId}&status=all` : null);

  const body = useMemo(() => ({
    customerId, ...(kind === 'invoice' ? { issueDate: date, dueDate: dueDate || undefined, reference } : { date, relatedInvoiceId: related || null }), memo, pricesIncludeTax: inclusive,
    lines: lines.map((l) => ({ description: l.description, quantity: l.quantity.trim() || '0', unitPrice: l.unitPrice.trim() || '0', revenueAccountId: l.revenueAccountId, taxRateId: l.taxRateId || null, discountPercent: l.discountPercent.trim() || '0' })),
  }), [customerId, date, dueDate, related, reference, memo, inclusive, lines, kind]);

  useEffect(() => { setIssues([]); setError(null); }, [body]);
  useEffect(() => {
    if (!customerId) { setPreview(null); return; }
    const t = setTimeout(() => { api<DocPreview>('POST', `/api/${base}/preview`, body).then(setPreview).catch(() => setPreview(null)); }, 250);
    return () => clearTimeout(t);
  }, [body, customerId, base]);

  const setLine = (i: number, patch: Partial<EditLine>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  /** Cells pasted from a spreadsheet: description, quantity, unit price, revenue account (code or name), tax rate name. */
  const pasteLines = (row: number, col: number, data: string[][]) => setLines((ls) => {
    const out = [...ls];
    data.forEach((cells, r) => {
      const at = row + r;
      while (out.length <= at) out.push(blank());
      const l = { ...out[at] };
      cells.forEach((raw, k) => {
        const v = raw.trim();
        const c = col + k;
        if (c === 0) l.description = v.slice(0, 200);
        else if (c === 1) l.quantity = pastedNumber(v);
        else if (c === 2) l.unitPrice = pastedNumber(v);
        else if (c === 3) { const a = revenue.find((x) => x.code === v || x.name.toLowerCase() === v.toLowerCase()); if (a) l.revenueAccountId = a.id; }
        else if (c === 4) { const t = (taxRates.data ?? []).find((x) => !x.archived && x.name.toLowerCase() === v.toLowerCase()); l.taxRateId = t?.id ?? ''; }
        else if (c === 5) l.discountPercent = pastedNumber(v.replace(/%$/, ''));
      });
      out[at] = l;
    });
    return out;
  });
  const postBlock = !customerId ? 'Choose a customer' : !preview ? 'Checking…' : !preview.valid ? 'Complete the form first' : preview.total === '0' ? 'The total must be more than zero' : null;
  const canSave = !!customerId && !!preview?.valid;
  // The revision this copy of the draft was read at, from the first moment it was shown (not from a later quiet refresh): a save made over
  // somebody else's change is refused instead of replacing it.
  const rev = useRef(doc?.rev ?? 0);
  const [conflict, setConflict] = useState<string | null>(null);
  const cf = useCreateFiles(kind);
  const save = async (andPost: boolean) => {
    setBusy(true); setError(null); setIssues([]); setConflict(null);
    try {
      const saved = doc ? await api<{ id: string; rev: number }>('PUT', `/api/${base}/${doc.id}`, { ...body, baseRev: rev.current }) : await api<{ id: string }>('POST', `/api/${base}`, body);
      if (!doc && !await cf.afterSave(saved.id, andPost)) return; // saved, but a file did not go: the dialog says so and keeps the draft
      if (andPost) await api('POST', `/api/${base}/${saved.id}/post`);
      onOpen(saved.id);
    } catch (e) { if (isConflict(e)) setConflict(e.message); else fail(e, setError, setIssues); } finally { setBusy(false); }
  };
  const del = async () => { if (doc && await confirmBox('Delete this draft?')) { try { await api('DELETE', `/api/${base}/${doc.id}`); onBack(); } catch (e) { fail(e, setError, setIssues); } } };
  const merged = [...issues, ...(preview?.issues ?? [])];
  const inv = (customerInvoices.data ?? []).filter((i) => i.status === 'posted');

  if (cf.kept) return <FilesNotAttached cf={cf} noun={NOUN[kind]} onOpen={onOpen} finish={async (id, andPost) => { if (andPost) await api('POST', `/api/${base}/${id}/post`); onOpen(id); }} />;
  return (
    <div className={!doc ? 'docform' : undefined} onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !postBlock && can) { e.preventDefault(); void save(true); } }}>
      <div hidden={tab === 'files'}>
      <p className="sub">Ctrl or Cmd + Enter saves and posts. Every figure below is calculated by the engine.</p>
      <Err msg={error} issues={issues} />
      {conflict && <ConflictNotice message={conflict} onLoad={() => onLoadTheirs?.()} />}
      <div className="card"><div className="grid2">
        <Field label="Customer" error={issueAt(merged, 'customerId')}>
          <Combobox ariaLabel="Customer" width="100%" placeholder="Choose a customer…" value={customerId} disabled={!can} onChange={(v) => { setCustomerId(v); setRelated(''); }}
            options={(customers.data ?? []).filter((c) => !c.archived || c.id === customerId).map((c) => ({ value: c.id, label: c.name }))} />
        </Field>
        <div className="row" style={{ alignItems: 'flex-start' }}>
          <div><label className="f">{kind === 'invoice' ? 'Invoice date' : 'Date'}</label><Field bare error={issueAt(merged, kind === 'invoice' ? 'issueDate' : 'date')}><DateInput value={date} disabled={!can} onChange={(e) => setDate(e.target.value)} /></Field></div>
          {kind === 'invoice' && <div><label className="f">Due date</label><DateInput value={dueDate} disabled={!can} onChange={(e) => setDueDate(e.target.value)} />
            <div className="muted" style={{ fontSize: 11 }}>{dueDate ? '' : preview?.dueDate ? `Terms: due ${fd(preview.dueDate)}` : ''}</div></div>}
        </div>
        {kind === 'invoice' ? <div><label className="f">Reference (their PO number)</label><input placeholder="Reference" value={reference} disabled={!can} onChange={(e) => setReference(e.target.value)} /></div>
          : <div><label className="f">Related invoice (optional)</label>
              <Combobox value={related} disabled={!can || !customerId} onChange={(v) => setRelated(v)}><option value="">None</option>{inv.map((i) => <option key={i.id} value={i.id}>{i.label} · {fmt(i.total)}</option>)}</Combobox></div>}
        <div><label className="f">Memo</label><input placeholder="Memo (optional)" style={{ width: '100%' }} value={memo} disabled={!can} maxLength={500} onChange={(e) => setMemo(e.target.value)} /></div>
        <label className="row" style={{ alignItems: 'center', gap: 8 }} title="Tick this when the prices you type already contain the tax. The tax is worked out from each price and shown separately; the total is exactly what you type.">
          <input type="checkbox" aria-label="Prices include tax" checked={inclusive} disabled={!can} onChange={(e) => setInclusive(e.target.checked)} />Prices include tax
        </label>
      </div></div>
      <div className="card">
        <SortTable>
          <thead><tr><th>Description</th><th className="num">Qty</th><th className="num">Unit price</th><th>Revenue account</th><th>Tax</th><th className="num">Discount %</th><th className="num">Amount</th><th /></tr></thead>
          <tbody onKeyDown={(e) => { if (can) gridEnter(e, () => setLines((ls) => [...ls, blank()])); }} onPaste={(e) => { if (can) gridPaste(e, pasteLines); }}>{lines.map((l, i) => (
            <tr key={i}>
              <td><Field bare error={issueAt(merged, `lines.${i}.description`)}><input placeholder="Description" style={{ width: '100%', minWidth: 140 }} value={l.description} disabled={!can} onChange={(e) => setLine(i, { description: e.target.value })} /></Field></td>
              <td className="num"><Field bare error={issueAt(merged, `lines.${i}.quantity`)}><input placeholder="1" className="amt" style={{ width: 80 }} inputMode="decimal" value={l.quantity} disabled={!can} onChange={(e) => setLine(i, { quantity: e.target.value })} /></Field></td>
              <td className="num"><Field bare error={issueAt(merged, `lines.${i}.unitPrice`)}><input placeholder="0.00" className="amt" style={{ width: 110 }} inputMode="decimal" value={l.unitPrice} disabled={!can} onChange={(e) => setLine(i, { unitPrice: e.target.value })} /></Field></td>
              <td><Field bare error={issueAt(merged, `lines.${i}.revenueAccountId`)}><Combobox value={l.revenueAccountId} disabled={!can} onChange={(v) => setLine(i, { revenueAccountId: v })}>
                <option value="">Choose…</option>{revenue.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}</Combobox></Field></td>
              <td><Combobox value={l.taxRateId} disabled={!can} onChange={(v) => setLine(i, { taxRateId: v })}>
                <option value="">No tax</option>{(taxRates.data ?? []).filter((t) => !t.archived || t.id === l.taxRateId).map((t) => <option key={t.id} value={t.id}>{t.name} ({t.ratePercent}%)</option>)}</Combobox></td>
              <td className="num"><Field bare error={issueAt(merged, `lines.${i}.discountPercent`)}><input placeholder="0" aria-label={`Discount percent, line ${i + 1}`} className="amt" style={{ width: 70 }} inputMode="decimal" value={l.discountPercent} disabled={!can} onChange={(e) => setLine(i, { discountPercent: e.target.value })} /></Field></td>
              <td className="num">{preview?.valid ? fmt(preview.lines[i]?.amount ?? '0') : <span className="muted">—</span>}</td>
              <td>{can && lines.length > 1 && <button data-icon="x" title="Remove line" className="btn" aria-label="Remove line" onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}>×</button>}</td>
            </tr>))}
          </tbody>
        </SortTable>
        {can && <div style={{ paddingTop: 10 }}><button data-icon="plus" title="Add line" aria-label="Add line" className="btn" onClick={() => setLines((ls) => [...ls, blank()])}>Add line</button></div>}
        <div className="totals">
          {preview?.valid ? (<><span>Subtotal<b>{fmt(preview.subtotal!)}</b></span><span>Tax<b>{fmt(preview.taxTotal!)}</b></span><span>Total<b>{fmt(preview.total!)}</b></span></>)
            : <span className="muted">{customerId ? `Complete the lines to see totals${preview?.issues[0] ? ` — ${preview.issues[0].message}` : ''}` : 'Choose a customer to begin'}</span>}
        </div>
      </div>
      {!doc && can && <CreateFilesField cf={cf} />}
      {!doc ? (
        <ModalActions>
          <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" disabled={busy} onClick={onBack}>Cancel</button><span className="spacer" />
          {postBlock && <span className="muted">{postBlock}</span>}
          <button className="btn" disabled={busy || !can || !canSave} title={canSave ? '' : 'Complete the form first'} onClick={() => save(false)}>Save draft</button>
          <button className="btn primary" disabled={busy || !can || !!postBlock} title={postBlock ?? ''} onClick={() => save(true)}>Post {NOUN[kind]}</button>
        </ModalActions>
      ) : (<>
        <SlideoutActions>
          <button data-icon="trash" title="Delete draft" aria-label="Delete draft" className="btn danger" disabled={busy || !can} onClick={del}>Delete draft</button>
          <button className="btn" disabled={busy || !can || !canSave} title={canSave ? '' : 'Complete the form first'} onClick={() => save(false)}>Save draft</button>
          <button className="btn primary" disabled={busy || !can || !!postBlock} title={postBlock ?? ''} onClick={() => save(true)}>Post {NOUN[kind]}</button>
        </SlideoutActions>
        {postBlock && <p className="muted">{postBlock}</p>}
      </>)}
      </div>
      <div hidden={tab !== 'files'}>{doc && <Attachments kind={kind} id={doc.id} bare />}</div>
    </div>
  );
}

/** An action button that opens a modal to void a posted record. */
function VoidButton({ base, id, label, onDone }: { base: string; id: string; label: string; onDone: () => void }) {
  const can = useCan()('sales.write');
  const [open, setOpen] = useState(false);
  return (
    <>
      <button data-icon="void" title="Void" aria-label="Void" className="btn danger" disabled={!can} onClick={() => setOpen(true)}>Void</button>
      {open && <VoidModal base={base} id={id} label={label} onDone={() => { setOpen(false); onDone(); }} onClose={() => setOpen(false)} />}
    </>
  );
}

/** Void, with the engine saying up front whether it can be done on the chosen date. Not dismissible: only Cancel or Void ends it, so a half-typed reason is never lost. */
function VoidModal({ base, id, label, onDone, onClose }: { base: string; id: string; label: string; onDone: () => void; onClose: () => void }) {
  const fid = useId();
  const [date, setDate] = useState(todayIso());
  const [reason, setReason] = useState('');
  const [check, setCheck] = useState<CheckResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => { api<CheckResult>('POST', `/api/${base}/${id}/void-check`, { date }).then(setCheck).catch(() => setCheck(null)); }, 150);
    return () => clearTimeout(t);
  }, [base, id, date]);
  const blocked = !check || !check.ok || reason.trim().length < 3 || busy;
  const submit = async () => {
    setBusy(true); setError(null);
    try { await api('POST', `/api/${base}/${id}/void`, { date, reason }); onDone(); } catch (e) { fail(e, setError); setBusy(false); }
  };
  return (
    <Modal title={`Void ${label}`} onClose={onClose} dismissible={false}>
      <form id={fid} onSubmit={(e) => { e.preventDefault(); if (!blocked) void submit(); }}>
        <p className="muted" style={{ marginTop: 0 }}>Voiding keeps the record and its number and adds a mirror entry to the books. Use it to correct a mistake.</p>
        <Err msg={error} />
        <label className="f">Void date</label><Field bare error={check && !check.ok ? check.message : undefined}><DateInput value={date} onChange={(e) => setDate(e.target.value)} /></Field>
        <label className="f" style={{ marginTop: 10 }}>Reason</label>
        <input autoFocus style={{ width: '100%' }} value={reason} placeholder="At least 3 characters" onChange={(e) => setReason(e.target.value)} />
        <ModalActions>
          <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose}>Cancel</button><span className="spacer" />
          <button type="submit" form={fid} className="btn danger" disabled={blocked}>Void {label}</button>
        </ModalActions>
      </form>
    </Modal>
  );
}

type StatementData = { asOf: string; items: { invoiceId: string; label: string; issueDate: string; dueDate: string; total: string; balance: string; daysLate: number }[];
  owed: string; creditMemoCredit: string; unappliedPayments: string; amountDue: string; agrees: boolean };

/** A customer's statement as of a day: what is open, what is taken off, what is due; the PDF is the same figures from the engine. */
function StatementButton({ customerId, name, fmt }: { customerId: string; name: string; fmt: Fmt }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn" onClick={() => setOpen(true)}>Statement</button>
      {open && <StatementModal customerId={customerId} name={name} fmt={fmt} onClose={() => setOpen(false)} />}
    </>
  );
}
type EmailOptions = { to: string; subject: string; body: string; mailboxes: { id: string; address: string; displayName: string }[] };
/**
 * "Email": saves a DRAFT in a connected mailbox with the PDF attached. Books never sends; a person opens the draft in their mail program, reads it and presses Send.
 * The words and the address are the engine's starting point and can be changed here.
 */
function EmailDraftModal({ base, onClose }: { base: string; onClose: () => void }) {
  const fid = useId();
  const opts = useGet<EmailOptions>(base);
  const [mailboxId, setMailboxId] = useState('');
  const [to, setTo] = useState<string | null>(null);
  const [subject, setSubject] = useState<string | null>(null);
  const [body, setBody] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<{ mailbox: string; to: string } | null>(null);
  const o = opts.data;
  const box = mailboxId || (o?.mailboxes.length === 1 ? o.mailboxes[0].id : '');
  const vTo = to ?? o?.to ?? ''; const vSubject = subject ?? o?.subject ?? ''; const vBody = body ?? o?.body ?? '';
  const ready = !!o && !!box && !!vTo.trim() && !!vSubject.trim() && !busy;
  const submit = async () => {
    setBusy(true); setError(null); setIssues([]);
    try { const r = await api<{ mailbox: string; to: string }>('POST', base.replace(/\?.*$/, ''), { mailboxId: box, to: vTo, subject: vSubject, body: vBody, ...(base.includes('asOf=') ? { asOf: new URLSearchParams(base.split('?')[1]).get('asOf') } : {}) }); setMade(r); } catch (e) { fail(e, setError, setIssues); }
    setBusy(false);
  };
  return (
    <Modal title="Email as a draft" onClose={onClose} dismissible={false}>
      {made ? (
        <>
          <p>A draft to <b>{made.to}</b> is saved in <b>{made.mailbox}</b>, with the PDF attached. Open it in your mail program, read it, and press Send there. Books has not sent anything.</p>
          <ModalActions><span className="spacer" /><button type="button" className="btn primary" onClick={onClose}>Done</button></ModalActions>
        </>
      ) : (
        <form id={fid} onSubmit={(e) => { e.preventDefault(); if (ready) void submit(); }}>
          <Err msg={error ?? opts.error} />
          <p className="muted" style={{ marginTop: 0 }}>Books saves a draft with the PDF attached. It never sends it: you open the draft and press Send yourself.</p>
          {o && o.mailboxes.length === 0 && <div className="banner warn">No mailbox is ready. A draft needs a mailbox connected with full access (Administration, Mail), looked after by you or an owner.</div>}
          <label className="f">Save the draft in</label>
          <Combobox ariaLabel="Mailbox" width="100%" value={box} onChange={(v) => setMailboxId(v)} options={(o?.mailboxes ?? []).map((m) => ({ value: m.id, label: m.address }))} />
          <label className="f" style={{ marginTop: 10 }}>To</label>
          <Field bare error={issueAt(issues, 'to')}><input aria-label="To" style={{ width: '100%' }} value={vTo} onChange={(e) => setTo(e.target.value)} /></Field>
          <label className="f" style={{ marginTop: 10 }}>Subject</label>
          <Field bare error={issueAt(issues, 'subject')}><input aria-label="Subject" style={{ width: '100%' }} maxLength={300} value={vSubject} onChange={(e) => setSubject(e.target.value)} /></Field>
          <label className="f" style={{ marginTop: 10 }}>Message</label>
          <Field bare error={issueAt(issues, 'body')}><textarea aria-label="Message" rows={6} style={{ width: '100%' }} maxLength={5000} value={vBody} onChange={(e) => setBody(e.target.value)} /></Field>
          <ModalActions>
            <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose}>Cancel</button><span className="spacer" />
            <button type="submit" form={fid} className="btn primary" disabled={!ready}>Save draft email</button>
          </ModalActions>
        </form>
      )}
    </Modal>
  );
}

function StatementModal({ customerId, name, fmt, onClose }: { customerId: string; name: string; fmt: Fmt; onClose: () => void }) {
  const [asOf, setAsOf] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [emailing, setEmailing] = useState(false);
  const canWrite = useCan()('sales.write');
  const q = asOf ? `?asOf=${asOf}` : '';
  const st = useGet<StatementData>(`/api/customers/${customerId}/statement${q}`);
  const d = st.data;
  const credit = !!d && d.amountDue.startsWith('-'); // the engine says which way it is; the screen only words it
  return (
    <Modal title={`Statement for ${name}`} onClose={onClose} wide>
      <Err msg={error ?? st.error} />
      <label className="f">As of</label>
      <DateInput aria-label="Statement as of date" value={asOf ?? d?.asOf ?? ''} onChange={(e) => setAsOf(e.target.value || undefined)} />
      {d && (
        <div className="scrolltable" style={{ marginTop: 10 }}>
          <SortTable>
            <thead><tr><th>Invoice</th><th>Issued</th><th>Due</th><th className="num">Amount</th><th className="num">Days late</th><th className="num">Balance</th></tr></thead>
            <tbody>
              {d.items.length === 0 && <tr><td colSpan={6} className="muted">No open invoices on this day.</td></tr>}
              {d.items.map((r) => <tr key={r.invoiceId}><td>{r.label}</td><td>{fd(r.issueDate)}</td><td>{fd(r.dueDate)}</td><td className="num">{fmt(r.total)}</td><td className="num">{r.daysLate || ''}</td><td className="num">{fmt(r.balance)}</td></tr>)}
              <tr><td colSpan={5}>Open invoices</td><td className="num">{fmt(d.owed)}</td></tr>
              {d.creditMemoCredit !== '0' && <tr><td colSpan={5}>Less credit memos not used</td><td className="num">{fmt(d.creditMemoCredit)}</td></tr>}
              {d.unappliedPayments !== '0' && <tr><td colSpan={5}>Less payments not applied</td><td className="num">{fmt(d.unappliedPayments)}</td></tr>}
              <tr><td colSpan={5}><b>{credit ? 'Credit in the customer\'s favour' : 'Amount due'}</b></td><td className="num"><b>{fmt(credit ? d.amountDue.slice(1) : d.amountDue)}</b></td></tr>
            </tbody>
          </SortTable>
          {!d.agrees && <div className="banner warn">The invoices listed do not add up to the aging report. Run Check my books.</div>}
        </div>
      )}
      <ModalActions>
        <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose}>Cancel</button><span className="spacer" />
        <button className="btn" disabled={!d || !canWrite} onClick={() => setEmailing(true)}>Email…</button>
        <button className="btn primary" disabled={!d} onClick={() => openFile(`/api/customers/${customerId}/statement/pdf${q}`).catch((e) => fail(e, setError))}>Download PDF</button>
      </ModalActions>
      {emailing && <EmailDraftModal base={`/api/customers/${customerId}/statement/email-draft${q}`} onClose={() => setEmailing(false)} />}
    </Modal>
  );
}

/** An action button that opens a modal to apply what is left of an unapplied payment or credit memo to one of the customer's open invoices. */
function ApplyButton({ endpoint, title, label = 'Apply', onDone }: { endpoint: string; title: string; label?: string; onDone: () => void }) {
  const can = useCan()('sales.write');
  const opts = useGet<ApplyOptions>(`${endpoint}/apply-options`);
  const [open, setOpen] = useState(false);
  const o = opts.data;
  const none = !o || o.invoices.length === 0;
  return (
    <>
      <button className="btn primary" disabled={!can || none} title={!o ? 'Loading…' : none ? 'This customer has no open invoices to apply it to' : title} onClick={() => setOpen(true)}>{label}</button>
      {open && o && <ApplyModal endpoint={endpoint} title={title} o={o} onDone={() => { setOpen(false); opts.reload(); onDone(); }} onClose={() => setOpen(false)} />}
    </>
  );
}

function ApplyModal({ endpoint, title, o, onDone, onClose }: { endpoint: string; title: string; o: ApplyOptions; onDone: () => void; onClose: () => void }) {
  const fid = useId();
  const [invoiceId, setInvoiceId] = useState('');
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(todayIso());
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [busy, setBusy] = useState(false);
  const ready = !!invoiceId && !!amount && !busy;
  const submit = async () => {
    setBusy(true); setError(null); setIssues([]);
    try { await api('POST', `${endpoint}/apply`, { invoiceId, amount, date }); onDone(); } catch (e) { fail(e, setError, setIssues); setBusy(false); }
  };
  return (
    <Modal title={title} onClose={onClose} dismissible={false}>
      <form id={fid} onSubmit={(e) => { e.preventDefault(); if (ready) void submit(); }}>
        <p className="muted" style={{ marginTop: 0 }}>{o.remainder} available to apply.</p>
        <Err msg={error} />
        <label className="f">Invoice</label>
        <Combobox autoFocus style={{ width: '100%' }} value={invoiceId} onChange={(v) => { setInvoiceId(v); setAmount(o.invoices.find((i) => i.invoiceId === v)?.suggested ?? ''); }}>
          <option value="">Choose…</option>{o.invoices.map((i) => <option key={i.invoiceId} value={i.invoiceId}>{i.label} · owes {i.balance}</option>)}</Combobox>
        <div className="row" style={{ alignItems: 'flex-start', marginTop: 10 }}>
          <div><label className="f">Amount</label><Field bare error={issueAt(issues, 'amount')}><input placeholder="0.00" className="amt" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field></div>
          <div><label className="f">Date</label><Field bare error={issueAt(issues, 'date')}><DateInput value={date} onChange={(e) => setDate(e.target.value)} /></Field></div>
        </div>
        <ModalActions>
          <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose}>Cancel</button><span className="spacer" />
          <button type="submit" form={fid} className="btn primary" disabled={!ready}>Apply</button>
        </ModalActions>
      </form>
    </Modal>
  );
}

type RefundSource = { customerId: string; sourceKind: 'payment' | 'credit_memo'; sourceId: string; remainder: string; accounts: Account[]; settings: Settings; onDone: () => void };

/** An action button that opens a modal to give what is left of an unapplied payment or credit memo back to the customer as money. */
function RefundButton(p: RefundSource) {
  const can = useCan()('sales.write');
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn" disabled={!can} onClick={() => setOpen(true)}>Refund</button>
      {open && <RefundModal {...p} onDone={() => { setOpen(false); p.onDone(); }} onClose={() => setOpen(false)} />}
    </>
  );
}

function RefundModal({ customerId, sourceKind, sourceId, remainder, accounts, settings, onDone, onClose }: RefundSource & { onClose: () => void }) {
  const fid = useId();
  const banks = bankAccounts(accounts, settings.receivablesAccountId);
  const [amount, setAmount] = useState(remainder);
  const [accountId, setAccountId] = useState(banks[0]?.id ?? '');
  const [method, setMethod] = useState('check');
  const [date, setDate] = useState(todayIso());
  const [reference, setReference] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [busy, setBusy] = useState(false);
  const ready = !!accountId && !!amount && !busy;
  const submit = async () => {
    setBusy(true); setError(null); setIssues([]);
    try { await api('POST', '/api/refunds', { customerId, date, sourceKind, sourceId, amount, accountId, method, reference }); onDone(); } catch (e) { fail(e, setError, setIssues); setBusy(false); }
  };
  return (
    <Modal title="Refund money to the customer" onClose={onClose} dismissible={false}>
      <form id={fid} onSubmit={(e) => { e.preventDefault(); if (ready) void submit(); }}>
        <p className="muted" style={{ marginTop: 0 }}>{remainder} available to refund.</p>
        <Err msg={error} />
        <div className="row" style={{ alignItems: 'flex-start' }}>
          <div><label className="f">Amount</label><Field bare error={issueAt(issues, 'amount')}><input placeholder="0.00" autoFocus className="amt" value={amount} inputMode="decimal" onChange={(e) => setAmount(e.target.value)} /></Field></div>
          <div><label className="f">Date</label><Field bare error={issueAt(issues, 'date')}><DateInput value={date} onChange={(e) => setDate(e.target.value)} /></Field></div>
        </div>
        <label className="f" style={{ marginTop: 10 }}>Paid from</label>
        <Combobox style={{ width: '100%' }} value={accountId} onChange={(v) => setAccountId(v)}>{banks.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}</Combobox>
        {banks.length === 0 && <p className="muted" role="note">{NO_BANK_HINT}</p>}
        <div className="row" style={{ alignItems: 'flex-start', marginTop: 10 }}>
          <div><label className="f">Method</label><Combobox value={method} onChange={(v) => setMethod(v)}>{['cash', 'check', 'card', 'transfer', 'other'].map((m) => <option key={m}>{m}</option>)}</Combobox></div>
          <div style={{ flex: 1 }}><label className="f">Reference</label><input placeholder="Reference" style={{ width: '100%' }} value={reference} onChange={(e) => setReference(e.target.value)} /></div>
        </div>
        <ModalActions>
          <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose}>Cancel</button><span className="spacer" />
          <button type="submit" form={fid} className="btn primary" disabled={!ready}>Record refund</button>
        </ModalActions>
      </form>
    </Modal>
  );
}

/** An action button that opens a modal to write off the uncollectible balance of a posted invoice. */
function WriteOffButton({ invoiceId, balance, onDone }: { invoiceId: string; balance: string; onDone: () => void }) {
  const can = useCan()('sales.write');
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn" disabled={!can} onClick={() => setOpen(true)}>Write off…</button>
      {open && <WriteOffModal invoiceId={invoiceId} balance={balance} onDone={() => { setOpen(false); onDone(); }} onClose={() => setOpen(false)} />}
    </>
  );
}

function WriteOffModal({ invoiceId, balance, onDone, onClose }: { invoiceId: string; balance: string; onDone: () => void; onClose: () => void }) {
  const fid = useId();
  const [amount, setAmount] = useState(balance);
  const [date, setDate] = useState(todayIso());
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [busy, setBusy] = useState(false);
  const ready = !!reason.trim() && !!amount && !busy;
  const submit = async () => {
    setBusy(true); setError(null); setIssues([]);
    try { await api('POST', `/api/invoices/${invoiceId}/write-off`, { amount, date, reason }); onDone(); } catch (e) { fail(e, setError, setIssues); setBusy(false); }
  };
  return (
    <Modal title="Write off the balance" onClose={onClose} dismissible={false}>
      <form id={fid} onSubmit={(e) => { e.preventDefault(); if (ready) void submit(); }}>
        <p className="muted" style={{ marginTop: 0 }}>This moves the amount to bad debt expense. Use it only when the customer will not pay.</p>
        <Err msg={error} />
        <div className="row" style={{ alignItems: 'flex-start' }}>
          <div><label className="f">Amount</label><Field bare error={issueAt(issues, 'amount')}><input placeholder="0.00" autoFocus className="amt" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field></div>
          <div><label className="f">Date</label><Field bare error={issueAt(issues, 'date')}><DateInput value={date} onChange={(e) => setDate(e.target.value)} /></Field></div>
        </div>
        <label className="f" style={{ marginTop: 10 }}>Reason</label>
        <input placeholder="Reason" style={{ width: '100%' }} value={reason} onChange={(e) => setReason(e.target.value)} />
        <ModalActions>
          <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose}>Cancel</button><span className="spacer" />
          <button type="submit" form={fid} className="btn danger" disabled={!ready}>Write off</button>
        </ModalActions>
      </form>
    </Modal>
  );
}

function DocDetail({ tab, kind, doc, fmt, go, accounts, settings, reload }: {
  tab: string; kind: Kind; doc: AnyDoc; fmt: Fmt; go: Go; accounts: Account[]; settings: Settings; reload: () => void;
}) {
  const can = useCan()('sales.write');
  const base = BASE[kind];
  const [error, setError] = useState<string | null>(null);
  const [emailing, setEmailing] = useState(false);
  const posted = doc.status === 'posted';
  const act = async (fn: () => Promise<unknown>) => { setError(null); try { await fn(); reload(); } catch (e) { fail(e, setError); } };
  return (
    <>
      {kind === 'invoice' && <SlideoutActions>
        <button className="btn" onClick={() => openFile(`/api/invoices/${doc.id}/pdf`).catch((e) => fail(e, setError))}>PDF</button>
        {doc.status === 'posted' && <button className="btn" disabled={!can} onClick={() => setEmailing(true)}>Email…</button>}
      </SlideoutActions>}
      {emailing && <EmailDraftModal base={`/api/invoices/${doc.id}/email-draft`} onClose={() => setEmailing(false)} />}
      <div hidden={tab === 'files'}>
      <p className="sub">{doc.label} · <a href="#customer" onClick={(e) => { e.preventDefault(); go('customers', { customerId: doc.customerId }); }}>{doc.customerName}</a> · {kind === 'invoice' ? `issued ${fd(doc.issueDate)}, due ${fd(doc.dueDate)}` : fd(doc.date)}{doc.reference ? ` · ref ${doc.reference}` : ''}</p>
      <Err msg={error} />
      {doc.status === 'voided' && <div className="banner warn">This {NOUN[kind]} was voided{doc.voidReason ? `: ${doc.voidReason}` : ''}. It stays on record and its number is not reused.</div>}
      {doc.memo && <div className="card" style={{ whiteSpace: 'pre-wrap' }}>{doc.memo}</div>}
      {doc.pricesIncludeTax && <p className="muted">Prices include tax: each amount below is what was charged for the line, and the tax is shown in the totals.</p>}
      <div className="card">
        <SortTable>
          <thead><tr><th>Description</th><th className="num">Qty</th><th className="num">Unit price</th><th>Account</th><th>Tax</th><th className="num">Discount</th><th className="num">Amount</th></tr></thead>
          <tbody>{(doc.lines ?? []).map((l) => (
            <tr key={l.lineNo}><td>{l.description}</td><td className="num">{l.quantity}</td><td className="num">{fmt(l.unitPrice)}</td><td className="muted">{l.accountCode} · {l.accountName}</td>
              <td className="muted">{l.taxName ? `${l.taxName} (${l.taxPercent}%)` : ''}</td><td className="num">{l.discountPercent && l.discountPercent !== '0' ? `${l.discountPercent}%` : ''}</td><td className="num">{fmt(doc.pricesIncludeTax ? l.amount : l.net)}</td></tr>))}
          </tbody>
        </SortTable>
        <div className="totals"><span>Subtotal<b>{fmt(doc.subtotal)}</b></span><span>Tax<b>{fmt(doc.taxTotal)}</b></span><span>Total<b>{fmt(doc.total)}</b></span></div>
        {kind === 'invoice' ? (
          <div className="totals"><span>Paid and credited<b>{fmt(doc.applied)}</b></span>{doc.writtenOff !== '0' && <span>Written off<b>{fmt(doc.writtenOff)}</b></span>}<span>Balance due<b>{fmt(doc.balance)}</b></span></div>
        ) : (
          <div className="totals"><span>Applied<b>{fmt(doc.applied)}</b></span><span>Refunded<b>{fmt(doc.refunded)}</b></span><span>Unused<b>{fmt(doc.remainder)}</b></span></div>
        )}
      </div>

      {(doc.applications ?? []).length > 0 && (
        <div className="card"><b>Applied</b>
          <DataList inline rows={(doc.applications ?? [])} rowKey={(a) => a.id} columns={[
              { key: 'c0', cell: (a) => <>{kind === 'invoice' ? a.sourceLabel : a.invoiceLabel}</> },
              { key: 'c1', className: 'muted', cell: (a) => <>{a.kind === 'payment' ? 'payment' : a.kind === 'deposit' ? 'unapplied payment' : 'credit memo'} · {fd(a.date)}</> },
              { key: 'c2', align: 'right', cell: (a) => <>{fmt(a.amount)}</> },
              { key: 'c3', cell: (a) => <>{!a.counted && <span className="chip rev">no longer counts</span>}</> },
              { key: 'c4', align: 'right', cell: (a) => <>{a.canUnapply && <button className="btn" disabled={!can} onClick={() => { const reason = prompt('Why unapply this?'); if (reason) void act(() => api('POST', `/api/applications/${a.id}/unapply`, { reason })); }}>Unapply</button>}</> },
            ]} />
        </div>
      )}
      {kind === 'invoice' && (doc.writeOffs ?? []).length > 0 && (
        <div className="card"><b>Written off</b>
          <DataList inline rows={(doc.writeOffs ?? [])} rowKey={(w) => w.id} columns={[
              { key: 'c0', cell: (w) => <>{w.label}</> },
              { key: 'c1', className: 'muted', cell: (w) => <>{fd(w.date)} · {w.reason}</> },
              { key: 'c2', align: 'right', cell: (w) => <>{fmt(w.amount)}</> },
              { key: 'c3', cell: (w) => <>{w.status === 'voided' && <span className="chip rev">voided</span>}</> },
              { key: 'c4', align: 'right', cell: (w) => <>{w.status === 'posted' && <button data-icon="void" title="Void" aria-label="Void" className="btn" disabled={!can} onClick={() => { const reason = prompt('Why void this write-off?'); if (reason) void act(() => api('POST', `/api/write-offs/${w.id}/void`, { reason })); }}>Void</button>}</> },
            ]} />
        </div>
      )}
      {kind === 'credit_memo' && (doc.refunds ?? []).length > 0 && (
        <div className="card"><b>Refunded</b>
          <DataList inline rows={(doc.refunds ?? [])} rowKey={(r) => r.id} columns={[
              { key: 'c0', cell: (r) => <>{r.label}</> },
              { key: 'c1', className: 'muted', cell: (r) => <>{fd(r.date)} · {r.method}</> },
              { key: 'c2', align: 'right', cell: (r) => <>{fmt(r.amount)}</> },
              { key: 'c3', cell: (r) => <>{r.status === 'voided' && <span className="chip rev">voided</span>}</> },
              { key: 'c4', align: 'right', cell: (r) => <>{r.status === 'posted' && <button data-icon="void" title="Void" aria-label="Void" className="btn" disabled={!can} onClick={() => { const reason = prompt('Why void this refund?'); if (reason) void act(() => api('POST', `/api/refunds/${r.id}/void`, { reason })); }}>Void</button>}</> },
            ]} />
        </div>
      )}

      {posted && can && <SlideoutActions><VoidButton base={base} id={doc.id} label={NOUN[kind]} onDone={reload} /></SlideoutActions>}
      {posted && kind === 'invoice' && doc.balance !== '0' && (
        <SlideoutActions>
          <WriteOffButton invoiceId={doc.id} balance={doc.balance} onDone={reload} />
          <button className="btn primary" disabled={!can} onClick={() => go('payments', { newFor: doc.customerId, invoiceId: doc.id, invoiceBalance: doc.balance })}>Record payment</button>
        </SlideoutActions>
      )}
      {posted && kind === 'credit_memo' && doc.remainder !== '0' && (
        <SlideoutActions>
          <RefundButton customerId={doc.customerId} sourceKind="credit_memo" sourceId={doc.id} remainder={doc.remainder} accounts={accounts} settings={settings} onDone={reload} />
          <ApplyButton endpoint={`/api/credit-memos/${doc.id}`} title="Apply to an invoice" onDone={reload} />
        </SlideoutActions>
      )}
      </div>
      <div hidden={tab !== 'files'}><Attachments kind={kind} id={doc.id} bare /></div>
    </>
  );
}

// ================================================================== payments

export function Payments({ fmt, go, params, accounts, settings }: { fmt: Fmt; go: Go; params?: any; accounts: Account[]; settings: Settings }) {
  const can = useCan()('sales.write');
  const [view, setView] = useState<string | null>(params?.id ?? (params?.newFor || params?.create ? 'new' : null));
  useOverlayExit(params, view);
  const list = useGet<Payment[]>('/api/payments');
  const [q, setQ] = useSearch();
  const shown = (list.data ?? []).filter((p) => matches(q, p.label, p.customerName, p.date, fd(p.date), p.method, p.status, fmt(p.amount), p.amount));
  const open = view && view !== 'new' ? (list.data ?? []).find((x) => x.id === view) : undefined;
  // amber while some of the payment is still unapplied, green once settled, red when voided
  const tone = view === 'new' ? 'draft' : open?.status === 'posted' ? (open.remainder !== '0' ? 'draft' : 'posted') : open?.status === 'voided' ? 'danger' : undefined;
  const [tab, setTab] = useState('details');
  const close = () => { setView(null); list.reload(); };
  const openPayment = (id: string | null) => { setTab('details'); setView(id); };
  const payColumns: Column<Payment>[] = [
    { key: 'label', header: 'No.', sort: 'text', value: (p) => p.label, cell: (p) => p.label },
    { key: 'customer', header: 'Customer', sort: 'text', value: (p) => p.customerName, cell: (p) => p.customerName },
    { key: 'date', header: 'Date', sort: 'date', value: (p) => p.date, cell: (p) => fd(p.date) },
    { key: 'method', header: 'Method', sort: 'text', value: (p) => p.method, cell: (p) => <span className="muted">{p.method}</span> },
    { key: 'status', header: 'Status', sort: 'text', value: (p) => p.status, cell: (p) => <Chip s={p.status} /> },
    { key: 'amount', header: 'Amount', align: 'right', sort: 'amount', value: (p) => p.amount, cell: (p) => fmt(p.amount) },
    { key: 'unapplied', header: 'Unapplied', align: 'right', sort: 'amount', value: (p) => p.remainder, cell: (p) => fmt(p.remainder) },
  ];
  const payTable = useDataTable(shown, payColumns);
  return (
    <>
      {view === 'new' && (
        <Modal title="New payment received" dismissible={false} onClose={close}>
          <PaymentForm fmt={fmt} accounts={accounts} settings={settings} prefill={params} onBack={close} onOpen={(id) => { list.reload(); openPayment(id); }} />
        </Modal>
      )}
      <h1 className="sronly">Payments</h1>
      <ListBar query={q} onQuery={setQ} what="payments" tip="Money received from customers. Anything not applied to an invoice stays as credit on the customer's account." />
      <Err msg={list.error} />
      <FitCard>
        <DataTable table={payTable} rowKey={(p) => p.id} empty={q.trim() ? <NoMatches query={q} /> : 'No payments yet.'} isSelected={(p) => view === p.id} onRowClick={(_, p) => openPayment(p.id)} />
      </FitCard>
      {view && view !== 'new' && <Slideout tone={tone} title={open ? `${cap(open.status)} - ${open.customerName}` : 'Payment received'} onClose={close}
        tabs={[{ id: 'details', label: 'Details' }, { id: 'files', label: 'Files' }]} tab={tab} onTab={setTab}>
        <PaymentDetail key={view} onChanged={() => list.reload()} tab={tab} id={view} fmt={fmt} go={go} accounts={accounts} settings={settings} />
      </Slideout>}
    </>
  );
}

function PaymentForm({ fmt, accounts, settings, prefill, onBack, onOpen }: { fmt: Fmt; accounts: Account[]; settings: Settings; prefill?: any; onBack: () => void; onOpen: (id: string) => void }) {
  const can = useCan()('sales.write');
  const customers = useGet<Customer[]>('/api/customers');
  const banks = bankAccounts(accounts, settings.receivablesAccountId);
  const [customerId, setCustomerId] = useState<string>(prefill?.newFor ?? '');
  const [date, setDate] = useState(todayIso());
  const [method, setMethod] = useState('check');
  const [accountId, setAccountId] = useState(banks[0]?.id ?? '');
  const [amount, setAmount] = useState<string>(prefill?.invoiceBalance ?? '');
  const [reference, setReference] = useState('');
  const [memo, setMemo] = useState('');
  const [alloc, setAlloc] = useState<Record<string, string>>(prefill?.invoiceId ? { [prefill.invoiceId]: prefill.invoiceBalance ?? '' } : {});
  const [preview, setPreview] = useState<PaymentPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [busy, setBusy] = useState(false);
  const detail = useGet<CustomerDetail>(customerId ? `/api/customers/${customerId}` : null);
  const open = detail.data?.openInvoices ?? [];
  const body = useMemo(() => ({
    customerId, date, method, accountId, amount: amount.trim() || '0', reference, memo,
    allocations: Object.entries(alloc).filter(([, v]) => v.trim() !== '' && v.trim() !== '0').map(([invoiceId, v]) => ({ invoiceId, amount: v.trim() })),
  }), [customerId, date, method, accountId, amount, reference, memo, alloc]);
  useEffect(() => { setIssues([]); setError(null); }, [body]);
  useEffect(() => {
    if (!customerId) { setPreview(null); return; }
    const t = setTimeout(() => { api<PaymentPreview>('POST', '/api/payments/preview', body).then(setPreview).catch(() => setPreview(null)); }, 250);
    return () => clearTimeout(t);
  }, [body, customerId]);
  const merged = [...issues, ...(preview?.issues ?? [])];
  const allocIdx = (invoiceId: string) => body.allocations.findIndex((a) => a.invoiceId === invoiceId); // matches the order the engine reports problems in
  const block = !customerId ? 'Choose a customer' : !accountId ? 'Choose a bank or cash account' : !preview ? 'Checking…' : !preview.valid ? (preview.issues[0]?.message ?? 'Complete the form first') : null;
  return (
    <div className="docform">
      <p className="sub">Tick off the invoices this payment covers. Whatever is left over stays as credit for the customer.</p>
      <Err msg={error} issues={issues} />
      <div className="card"><div className="grid2">
        <Field label="Customer" error={issueAt(merged, 'customerId')}>
          <Combobox ariaLabel="Customer" width="100%" placeholder="Choose a customer…" value={customerId} disabled={!can} onChange={(v) => { setCustomerId(v); setAlloc({}); }}
            options={(customers.data ?? []).filter((c) => !c.archived || c.id === customerId).map((c) => ({ value: c.id, label: c.name }))} />
        </Field>
        <div className="row" style={{ alignItems: 'flex-start' }}>
          <div><label className="f">Amount received</label><Field bare error={issueAt(merged, 'amount')}><input placeholder="0.00" className="amt" inputMode="decimal" value={amount} disabled={!can} onChange={(e) => setAmount(e.target.value)} /></Field></div>
          <div><label className="f">Date</label><Field bare error={issueAt(merged, 'date')}><DateInput value={date} disabled={!can} onChange={(e) => setDate(e.target.value)} /></Field></div>
        </div>
        <div><label className="f">Deposited into</label><Combobox value={accountId} disabled={!can} onChange={(v) => setAccountId(v)}>{banks.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}</Combobox>{banks.length === 0 && <p className="muted" role="note">{NO_BANK_HINT}</p>}</div>
        <div className="row"><div><label className="f">Method</label><Combobox value={method} disabled={!can} onChange={(v) => setMethod(v)}>{['cash', 'check', 'card', 'transfer', 'other'].map((m) => <option key={m}>{m}</option>)}</Combobox></div>
          <div><label className="f">Reference (check number…)</label><input placeholder="Reference" value={reference} disabled={!can} onChange={(e) => setReference(e.target.value)} /></div></div>
        <div><label className="f">Memo</label><input placeholder="Memo (optional)" style={{ width: '100%' }} value={memo} disabled={!can} onChange={(e) => setMemo(e.target.value)} /></div>
      </div></div>
      {customerId && (
        <div className="card">
          <div className="row"><b>Apply to invoices</b><span className="spacer" />
            <button className="btn" disabled={!can || !amount} onClick={async () => { try { const r = await api<{ allocations: { invoiceId: string; amount: string }[] }>('POST', '/api/payments/suggest', { customerId, amount }); setAlloc(Object.fromEntries(r.allocations.map((a) => [a.invoiceId, a.amount]))); } catch (e) { fail(e, setError); } }}>Fill oldest first</button></div>
          {open.length === 0 ? <p className="muted" style={{ marginBottom: 0 }}>This customer has no open invoices. The payment will be kept as credit.</p> : (
            <SortTable style={{ marginTop: 6 }}>
              <thead><tr><th>Invoice</th><th>Due</th><th className="num">Balance</th><th className="num">Apply</th></tr></thead>
              <tbody>{open.map((i) => (
                <tr key={i.id}><td>{i.label}</td><td className="muted">{fd(i.dueDate)}{i.daysOverdue > 0 ? ` · ${i.daysOverdue}d late` : ''}</td><td className="num">{fmt(i.balance)}</td>
                  <td className="num"><Field bare error={issueAt(merged, `allocations.${allocIdx(i.id)}.amount`)}><input placeholder="0.00" className={'amt' + (issueAt(merged, `allocations.${allocIdx(i.id)}.amount`) ? ' bad' : '')} inputMode="decimal" value={alloc[i.id] ?? ''} disabled={!can} onChange={(e) => setAlloc({ ...alloc, [i.id]: e.target.value })} /></Field></td></tr>))}
              </tbody>
            </SortTable>
          )}
          <div className="totals">
            {preview?.allocated != null ? (<><span>Applied to invoices<b>{fmt(preview.allocated)}</b></span><span>Kept as credit<b>{fmt(preview.unapplied ?? '0')}</b></span></>) : <span className="muted">Enter an amount to see how it is split</span>}
          </div>
        </div>
      )}
      <ModalActions>
        <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" disabled={busy} onClick={onBack}>Cancel</button><span className="spacer" />
        {block && <span className="muted">{block}</span>}
        <button className="btn primary" disabled={busy || !can || !!block} title={block ?? ''} onClick={async () => { setBusy(true); setError(null); try { const p = await api<Payment>('POST', '/api/payments', body); onOpen(p.id); } catch (e) { fail(e, setError, setIssues); } finally { setBusy(false); } }}>Record payment</button>
      </ModalActions>
    </div>
  );
}

function PaymentDetail({ onChanged, tab, id, fmt, go, accounts, settings }: { onChanged?: () => void; tab: string; id: string; fmt: Fmt; go: Go; accounts: Account[]; settings: Settings }) {
  const can = useCan()('sales.write');
  const pay = useGet<Payment>(`/api/payments/${id}`);
  const refresh = () => { pay.reload(); onChanged?.(); }; // the screen's own copy and the list beside it
  const [error, setError] = useState<string | null>(null);
  const p = pay.data;
  if (!p) return pay.error ? <Err msg={pay.error} /> : <span className="muted">Loading…</span>;
  const posted = p.status === 'posted';
  return (
    <>
      {posted && can && <SlideoutActions><VoidButton base="payments" id={p.id} label="payment" onDone={refresh} /></SlideoutActions>}
      <div hidden={tab === 'files'}>
      <p className="sub">{p.label} · <a href="#c" onClick={(e) => { e.preventDefault(); go('customers', { customerId: p.customerId }); }}>{p.customerName}</a> · {fd(p.date)} · {p.method}{p.reference ? ` · ${p.reference}` : ''} · into {p.accountName}</p>
      <Err msg={error} />
      {p.status === 'voided' && <div className="banner warn">This payment was voided{p.voidReason ? `: ${p.voidReason}` : ''}. It stays on record and the invoices it paid are open again.</div>}
      <div className="card">
        <div className="totals" style={{ justifyContent: 'flex-start' }}><span>Received<b>{fmt(p.amount)}</b></span><span>Applied<b>{fmt(p.applied)}</b></span><span>Refunded<b>{fmt(p.refunded)}</b></span><span>Unapplied credit<b>{fmt(p.remainder)}</b></span></div>
        {p.memo && <p style={{ whiteSpace: 'pre-wrap' }}>{p.memo}</p>}
      </div>
      {(p.applications ?? []).length > 0 && (
        <div className="card"><b>Applied to</b>
          <DataList inline rows={(p.applications ?? [])} rowKey={(a) => a.id} onRowClick={(_, a) => go('invoices', { id: a.invoiceId })} columns={[
              { key: 'c0', cell: (a) => <>{a.invoiceLabel}</> },
              { key: 'c1', className: 'muted', cell: (a) => <>{a.kind === 'payment' ? 'when recorded' : 'applied later'} · {fd(a.date)}</> },
              { key: 'c2', align: 'right', cell: (a) => <>{fmt(a.amount)}</> },
              { key: 'c3', cell: (a) => <>{!a.counted && <span className="chip rev">no longer counts</span>}</> },
              { key: 'c4', align: 'right', cell: (a) => <>{a.canUnapply && <button className="btn" disabled={!can} onClick={async (ev) => { ev.stopPropagation(); const reason = prompt('Why unapply this?'); if (reason) { try { await api('POST', `/api/applications/${a.id}/unapply`, { reason }); refresh(); } catch (e) { fail(e, setError); } } }}>Unapply</button>}</> },
            ]} />
        </div>
      )}
      {(p.refunds ?? []).length > 0 && (
        <div className="card"><b>Refunded</b>
          <DataList inline rows={(p.refunds ?? [])} rowKey={(r) => r.id} columns={[
              { key: 'c0', cell: (r) => <>{r.label}</> },
              { key: 'c1', className: 'muted', cell: (r) => <>{fd(r.date)} · {r.method}</> },
              { key: 'c2', align: 'right', cell: (r) => <>{fmt(r.amount)}</> },
              { key: 'c3', cell: (r) => <>{r.status === 'voided' && <span className="chip rev">voided</span>}</> },
              { key: 'c4', align: 'right', cell: (r) => <>{r.status === 'posted' && <button data-icon="void" title="Void" aria-label="Void" className="btn" disabled={!can} onClick={async () => { const reason = prompt('Why void this refund?'); if (reason) { try { await api('POST', `/api/refunds/${r.id}/void`, { reason }); refresh(); } catch (e) { fail(e, setError); } } }}>Void</button>}</> },
            ]} />
        </div>
      )}
      {posted && p.remainder !== '0' && (
        <SlideoutActions>
          <RefundButton customerId={p.customerId} sourceKind="payment" sourceId={p.id} remainder={p.remainder} accounts={accounts} settings={settings} onDone={refresh} />
          <ApplyButton endpoint={`/api/payments/${p.id}`} title="Apply the unapplied balance to an invoice" label="Apply" onDone={refresh} />
        </SlideoutActions>
      )}
      </div>
      <div hidden={tab !== 'files'}><Attachments kind="payment" id={p.id} bare /></div>
    </>
  );
}

// ================================================================== tax rates

export function TaxRates({ accounts }: { accounts: Account[] }) {
  const can = useCan()('sales.write');
  const list = useGet<TaxRate[]>('/api/tax-rates');
  const liabilities = accounts.filter((a) => a.type === 'liability' && !a.archived);
  const [form, setForm] = useState({ name: '', ratePercent: '', accountId: liabilities.find((a) => /tax/i.test(a.name))?.id ?? liabilities[0]?.id ?? '' });
  const [editing, setEditing] = useState<{ id: string; name: string; ratePercent: string; accountId: string; used: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const run = async (fn: () => Promise<unknown>) => { setError(null); setIssues([]); try { await fn(); setEditing(null); list.reload(); return true; } catch (e) { fail(e, setError, setIssues); return false; } };
  return (
    <div className="card">
      <b>Sales tax rates</b>
      <p className="muted" style={{ margin: '4px 0 10px' }}>A rate that has been used on a document cannot change its percentage or account. Archive it and add a new one instead.</p>
      <Err msg={error} issues={issues} />
      <SortTable>
        <thead><tr><th>Name</th><th className="num">Rate</th><th>Tax you owe is kept in</th><th /></tr></thead>
        <tbody>{(list.data ?? []).map((t) => (
          <tr key={t.id}>
            {editing?.id === t.id ? (<>
              <td><input placeholder="Name" value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} /></td>
              <td className="num"><input placeholder="0.00" className="amt" style={{ width: 80 }} disabled={editing.used} value={editing.ratePercent} onChange={(e) => setEditing({ ...editing, ratePercent: e.target.value })} />%</td>
              <td><Combobox disabled={editing.used} value={editing.accountId} onChange={(v) => setEditing({ ...editing, accountId: v })}>{liabilities.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}</Combobox></td>
              <td className="num"><button className="btn primary" onClick={() => run(() => api('PUT', `/api/tax-rates/${t.id}`, { name: editing.name, ratePercent: editing.ratePercent, accountId: editing.accountId }))}>Save</button> <button data-icon="x" title="Cancel" aria-label="Cancel" className="btn cancel" onClick={() => setEditing(null)}>Cancel</button></td>
            </>) : (<>
              <td>{t.name} {t.archived && <span className="chip draft">archived</span>}</td><td className="num">{t.ratePercent}%</td><td className="muted">{t.accountCode} · {t.accountName}</td>
              <td className="num">
                <button data-icon="pencil" title="Edit" aria-label="Edit" className="btn" disabled={!can} onClick={() => setEditing({ id: t.id, name: t.name, ratePercent: t.ratePercent, accountId: t.accountId, used: t.used })}>Edit</button>{' '}
                <button className="btn" disabled={!can} onClick={() => run(() => api('POST', `/api/tax-rates/${t.id}/${t.archived ? 'unarchive' : 'archive'}`))}>{t.archived ? 'Restore' : 'Archive'}</button>{' '}
                {!t.used && <button data-icon="trash" title="Delete" aria-label="Delete" className="btn danger" disabled={!can} onClick={async () => { if (await confirmBox(`Delete ${t.name}?`)) void run(() => api('DELETE', `/api/tax-rates/${t.id}`)); }}>Delete</button>}
              </td></>)}
          </tr>))}
        </tbody>
      </SortTable>
      {can && (
        <div className="row" style={{ marginTop: 12, alignItems: 'flex-start' }}>
          <div><label className="f">Name</label><Field bare error={issueAt(issues, 'name')}><input placeholder="Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field></div>
          <div><label className="f">Rate (%)</label><Field bare error={issueAt(issues, 'ratePercent')}><input placeholder="0.00" className="amt" style={{ width: 90 }} inputMode="decimal" value={form.ratePercent} onChange={(e) => setForm({ ...form, ratePercent: e.target.value })} /></Field></div>
          <div><label className="f">Tax is kept in</label><Combobox value={form.accountId} onChange={(v) => setForm({ ...form, accountId: v })}>{liabilities.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}</Combobox></div>
          <div style={{ paddingTop: 18 }}><button className="btn primary" disabled={!form.name.trim() || !form.ratePercent.trim()} onClick={async () => { if (await run(() => api('POST', '/api/tax-rates', form))) setForm({ ...form, name: '', ratePercent: '' }); }}>Add rate</button></div>
        </div>
      )}
    </div>
  );
}

// ================================================================== aging report

export function AgingView({ fmt }: { fmt: Fmt }) {
  const [asOf, setAsOf] = useState<string | undefined>(undefined);
  const a = useGet<Aging>('/api/reports/ar-aging' + (asOf ? `?asOf=${asOf}` : ''));
  const cols: [keyof Aging['totals'], string][] = [['current', 'Not yet due'], ['days1to30', '1–30 days late'], ['days31to60', '31–60'], ['days61to90', '61–90'], ['over90', 'Over 90']];
  return (
    <FitCard>
      <div className="row"><b>Receivables aging</b><AccrualOnly why="It shows what customers owe today." /><label className="muted">as of <DateInput aria-label="Aging as of date" value={asOf ?? a.data?.asOf ?? ''} onChange={(e) => setAsOf(e.target.value || undefined)} /></label>{asOf && <button className="btn" onClick={() => setAsOf(undefined)}>Today</button>}<span className="spacer" /><button data-icon="refresh" title="Refresh" aria-label="Refresh" className="btn" onClick={a.reload}>Refresh</button></div>
      <Err msg={a.error} />
      {a.data && (
        <div className="scrolltable">
          <SortTable style={{ marginTop: 8 }}>
            <thead><tr><th>Customer</th>{cols.map(([, l]) => <th key={l} className="num">{l}</th>)}<th className="num">Owes</th><th className="num">Credit memos</th><th className="num">Unapplied payments</th></tr></thead>
            <tbody>
              {a.data.customers.map((c) => (
                <tr key={c.customerId}><td>{c.customerName}</td>{cols.map(([k]) => <td key={k} className="num">{fmt(c[k as keyof typeof c] as string)}</td>)}<td className="num"><b>{fmt(c.owed)}</b></td><td className="num">{fmt(c.creditMemoCredit)}</td><td className="num">{fmt(c.unappliedPayments)}</td></tr>))}
              <tr><td><b>Total</b></td>{cols.map(([k]) => <td key={k} className="num"><b>{fmt(a.data!.totals[k])}</b></td>)}<td className="num"><b>{fmt(a.data.totals.owed)}</b></td><td className="num"><b>{fmt(a.data.totals.creditMemoCredit)}</b></td><td className="num"><b>{fmt(a.data.totals.unappliedPayments)}</b></td></tr>
            </tbody>
          </SortTable>
          <div style={{ marginTop: 14 }}>
            <b>Proof that it ties to the books</b>
            <table style={{ marginTop: 6 }}><tbody>
              <tr><td>Customers owe on invoices</td><td className="num">{fmt(a.data.reconciliation.invoicesTotal)}</td></tr>
              <tr><td>Less credit memos not yet used</td><td className="num">{fmt(a.data.reconciliation.creditMemoCredit)}</td></tr>
              <tr><td>Accounts receivable in the ledger</td><td className="num">{fmt(a.data.reconciliation.receivablesLedger)} {a.data.reconciliation.receivablesAgrees ? <span className="chip posted">agrees</span> : <span className="chip rev">does not agree</span>}</td></tr>
              <tr><td>Unapplied payments held for customers</td><td className="num">{fmt(a.data.reconciliation.unappliedPayments)}</td></tr>
              <tr><td>Customer deposits in the ledger</td><td className="num">{fmt(a.data.reconciliation.depositsLedger)} {a.data.reconciliation.depositsAgree ? <span className="chip posted">agrees</span> : <span className="chip rev">does not agree</span>}</td></tr>
            </tbody></table>
          </div>
          {!asOf && <HandPostedPanel side="receivable" fmt={fmt} onChanged={a.reload} />}
          {!asOf && <AllowancePanel fmt={fmt} />}
        </div>
      )}
    </FitCard>
  );
}
void Fragment;
