// Purchase screens. Rule: nothing here works out money. Totals, balances, suggested amounts and "can this be done?" all come
// from the engine, and a button is switched off whenever the engine says the action would be refused.
import { SortTable } from './SortTable.tsx';
import { AddBtn } from './AddBtn.tsx';
import { HandPostedPanel } from './HandPosted.tsx';
import { useOverlayExit } from './NewOverlay.ts';
import { ConflictNotice, WorkingHere, isConflict } from './Live.tsx';
import { confirmBox } from './Confirm';
import { Modal, ModalActions } from './Modal.tsx';
import { Combobox } from './Combobox.tsx';
import { Field } from './Field.tsx';
import { DateInput, fd, fdText } from './dates.tsx';
import { FitCard } from './FitCard.tsx';
import { DataList, DataTable, useDataTable, type Column } from './DataTable.tsx';
import { Slideout, SlideoutActions } from './Slideout.tsx';
import { ListBar, NoMatches, matches, useSearch } from './ListBar.tsx';
import { useBillDrop } from './BillDrop.tsx';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  api, bankAccounts, NO_BANK_HINT, openFilePost, ApiFailure,
  type BillPaymentCheck, type Account, type ApAging, type Bill, type BillPayment, type BillPaymentPreview, type CheckResult, type Issue, type PurchaseApplyOptions,
  type PurchasePreview, type Settings, type Vendor, type VendorCredit, type VendorDetail,
} from './api.ts';
import { toast } from './Toast.tsx';
import { useCan } from './Auth.tsx';
import { Attachments, CreateFilesField, FilesNotAttached, useCreateFiles } from './Productivity.tsx';
import { gridEnter, gridPaste, pastedNumber } from './grid.ts';
import { AccrualOnly, Chip, Err, NewPartyModal, fail, issueAt, todayIso, useGet, type Fmt, type Go } from './Sales.tsx';

// ================================================================== vendors

const blankVendor = { name: '', email: '', phone: '', address: '', taxId: '', termsDays: '30', notes: '' };

export function Vendors({ fmt, go, params, defaultTerms, accounts, settings }: { fmt: Fmt; go: Go; params?: any; defaultTerms: number; accounts: Account[]; settings: Settings }) {
  const can = useCan()('sales.write');
  const [view, setView] = useState<string | null>(params?.vendorId ?? (params?.create ? 'new' : null));
  useOverlayExit(params, view);
  const [showArchived, setShowArchived] = useState(false);
  const list = useGet<Vendor[]>('/api/vendors');
  const [q, setQ] = useSearch();
  const [tab, setTab] = useState('details');
  const [linked, setLinked] = useState<{ kind: LinkedKind; id: string } | null>(null); // a bill, credit or payment opened from this vendor's Account tab
  const close = () => { setView(null); setLinked(null); list.reload(); };
  const openVendor = (id: string | null) => { setTab('details'); setView(id); };
  const open = view && view !== 'new' ? (list.data ?? []).find((v) => v.id === view) : undefined;
  const rows = (list.data ?? []).filter((v) => (showArchived || !v.archived) && matches(q, v.name, v.email, v.phone, `${v.termsDays} days`, fmt(v.owed), v.owed));
  const vendorColumns: Column<Vendor>[] = [
    { key: 'name', header: 'Vendor', sort: 'text', value: (v) => v.name, cell: (v) => v.name },
    { key: 'terms', header: 'Terms', sort: 'number', value: (v) => v.termsDays, cell: (v) => <span className="muted">{v.termsDays} days</span> },
    { key: 'owed', header: 'You owe', align: 'right', sort: 'amount', value: (v) => v.owed, cell: (v) => fmt(v.owed) },
    { key: 'credit', header: 'Vendor credits', align: 'right', sort: 'amount', value: (v) => v.vendorCreditCredit, cell: (v) => fmt(v.vendorCreditCredit) },
    { key: 'prepay', header: 'Prepayments', align: 'right', sort: 'amount', value: (v) => v.prepayments, cell: (v) => fmt(v.prepayments) },
    { key: 'archived', cell: (v) => v.archived && <span className="chip draft">archived</span> },
  ];
  const vendorTable = useDataTable(rows, vendorColumns);
  return (
    <>
      <h1 className="sronly">Vendors</h1>
      <ListBar query={q} onQuery={setQ} what="vendors" tip="Who you buy from, what you owe them, and any credit they hold for you."><label className="muted"><input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} /> Show archived</label></ListBar>
      <Err msg={list.error} />
      <FitCard>
        <DataTable table={vendorTable} rowKey={(v) => v.id} empty={q.trim() ? <NoMatches query={q} /> : 'No vendors yet. Add your first one.'} isSelected={(v) => view === v.id} onRowClick={(_, v) => openVendor(v.id)} />
      </FitCard>
      {view === 'new' && <NewPartyModal kind="vendor" defaultTerms={defaultTerms} onClose={() => setView(null)} onCreated={(id) => { list.reload(); openVendor(id); }} />}
      {view && view !== 'new' && <Slideout title={open?.name ?? 'Vendor'} onClose={close}
        tabs={[{ id: 'details', label: 'Details' }, { id: 'account', label: 'Account' }, { id: 'files', label: 'Files' }]} tab={tab} onTab={setTab}>
        <VendorView key={view} tab={tab} id={view} fmt={fmt} go={go} onBack={close} onChanged={() => list.reload()} onOpenDoc={(kind, id) => setLinked({ kind, id })} />
      </Slideout>}
      {linked && <LinkedSlideout {...linked} fmt={fmt} go={go} accounts={accounts} settings={settings} onClose={() => { setLinked(null); list.reload(); }} />}
    </>
  );
}

function VendorView({ tab, id, fmt, go, onBack, onChanged, onOpenDoc }: { tab: string; id: string; fmt: Fmt; go: Go; onBack: () => void; onChanged: () => void; onOpenDoc: (kind: LinkedKind, id: string) => void }) {
  const can = useCan()('sales.write');
  const detail = useGet<VendorDetail>(`/api/vendors/${id}`);
  const archiveCheck = useGet<{ ok: boolean; message?: string }>(`/api/vendors/${id}/archive-check`);
  const [form, setForm] = useState(blankVendor);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const v = detail.data;
  // An existing vendor saves itself: a moment after the last keystroke the changes are sent. `saved` is what the engine last confirmed.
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
    if (!v) return;
    const clean = JSON.stringify(bodyOf(form)) === saved.current;
    if (loadedFor.current === v.id && !clean) return;
    const f = { name: v.name, email: v.email, phone: v.phone, address: v.address, taxId: v.taxId, termsDays: String(v.termsDays), notes: v.notes };
    loadedFor.current = v.id;
    saved.current = JSON.stringify(bodyOf(f));
    rev.current = v.rev ?? 0;
    setForm(f); setConflict(null);
  }, [taken, v?.id, v?.rev, v?.name, v?.email, v?.phone, v?.address, v?.taxId, v?.termsDays, v?.notes]);
  useEffect(() => {
    if (!v || !can || !form.name.trim()) return;
    const body = bodyOf(form), json = JSON.stringify(body);
    if (json === saved.current) return;
    setStatus('');
    const t = setTimeout(async () => {
      setStatus('Saving…'); setError(null); setIssues([]);
      try { const r = await api<{ rev: number }>('PUT', `/api/vendors/${id}`, { ...body, baseRev: rev.current }); saved.current = json; rev.current = r.rev; setConflict(null); setStatus(''); toast('Vendor saved.'); onChanged(); } catch (e) { setStatus(''); if (isConflict(e)) setConflict(e.message); else fail(e, setError, setIssues); }
    }, 700);
    return () => clearTimeout(t);
  }, [form]);
  const set = (k: keyof typeof blankVendor, val: string) => { setForm({ ...form, [k]: val }); };
  const act = async (fn: () => Promise<unknown>, after?: () => void) => {
    setError(null); setIssues([]);
    try { await fn(); detail.reload(); archiveCheck.reload(); onChanged(); after?.(); } catch (e) { fail(e, setError, setIssues); }
  };
  const f = (label: string, key: keyof typeof blankVendor, node: React.ReactElement<{ className?: string }>) => (
    <div><label className="f">{label}</label><Field bare error={issueAt(issues, key)}>{node}</Field></div>
  );
  return (
    <>
      <Err msg={error ?? detail.error} issues={issues} />
      <WorkingHere record={`vendors/${id}`} />
      {conflict && <ConflictNotice message={conflict} onLoad={() => { loadedFor.current = null; setTaken((n) => n + 1); detail.reload(); }} />}
      <SlideoutActions>
        {v && <button data-icon="trash" aria-label="Delete" className="btn danger" disabled={!can || v.hasDocuments} title={v.hasDocuments ? 'A vendor with bills, payments or credits cannot be deleted. Archive it instead.' : ''} onClick={async () => { if (await confirmBox(`Delete ${v.name}?`)) void act(() => api('DELETE', `/api/vendors/${id}`), onBack); }}>Delete</button>}
        {v && !v.archived && <button data-icon="archive" aria-label="Archive" className="btn" disabled={!can || archiveCheck.data?.ok === false} title={archiveCheck.data?.ok === false ? archiveCheck.data.message : ''} onClick={() => act(() => api('POST', `/api/vendors/${id}/archive`))}>Archive</button>}
        {v?.archived && <button data-icon="restore" title="Restore" aria-label="Restore" className="btn" disabled={!can} onClick={() => act(() => api('POST', `/api/vendors/${id}/unarchive`))}>Restore</button>}
        {v && <button className="btn" disabled={!can || v.archived} onClick={() => go('vendorcredits', { newFor: id })}>New credit</button>}
        {v && <button className="btn" disabled={!can || v.archived} onClick={() => go('billpayments', { newFor: id })}>Pay</button>}
        {v && <AddBtn noun="Bill" disabled={!can || v.archived} onClick={() => go('bills', { newFor: id })} />}
      </SlideoutActions>
      <div hidden={tab !== 'details'}>
      {v?.archived && <div className="banner warn">This vendor is archived. Restore it to use it again.</div>}
      <div className="card"><div className="grid2">
        {f('Name', 'name', <Field bare error={issueAt(issues, 'name')}><input placeholder="Name" style={{ width: '100%' }} value={form.name} disabled={!can} onChange={(e) => set('name', e.target.value)} /></Field>)}
        {f('Payment terms (days)', 'termsDays', <input placeholder="30" style={{ width: 100 }} inputMode="numeric" value={form.termsDays} disabled={!can} onChange={(e) => set('termsDays', e.target.value)} />)}
        {f('Email', 'email', <input placeholder="name@example.com" style={{ width: '100%' }} value={form.email} disabled={!can} onChange={(e) => set('email', e.target.value)} />)}
        {f('Phone', 'phone', <input placeholder="(555) 123-4567" style={{ width: '100%' }} value={form.phone} disabled={!can} onChange={(e) => set('phone', e.target.value)} />)}
        {f('Address', 'address', <textarea placeholder="Street, city, postal code" rows={3} style={{ width: '100%', font: 'inherit' }} value={form.address} disabled={!can} onChange={(e) => set('address', e.target.value)} />)}
        {f('Tax ID', 'taxId', <input placeholder="Tax ID" value={form.taxId} disabled={!can} onChange={(e) => set('taxId', e.target.value)} />)}
      </div>
        <div style={{ marginTop: 12 }}><label className="f">Notes</label><textarea placeholder="Notes" rows={2} style={{ width: '100%', font: 'inherit' }} value={form.notes} disabled={!can} onChange={(e) => set('notes', e.target.value)} /></div>
        {v && <p className="muted" style={{ marginBottom: 0 }}>{status || 'Changes are saved automatically.'}</p>}
        {v && !v.archived && archiveCheck.data?.ok === false && <p className="muted" style={{ marginBottom: 0 }}>Cannot archive yet: {archiveCheck.data.message}</p>}
      </div>
      </div>
      <div hidden={tab !== 'files'}>{v && <Attachments kind="vendor" id={id} bare />}</div>
      <div hidden={tab !== 'account'}>
      {v && (
        <>
          <div className="card">
            <div className="row"><b>You owe</b><span className="spacer" /><b>{fmt(v.owed)}</b></div>
            {v.openBills.length === 0 ? <p className="muted" style={{ marginBottom: 0 }}>No open bills.</p> : (
              <DataList inline rows={v.openBills} rowKey={(b) => b.id} onRowClick={(_, b) => onOpenDoc('bill', b.id)} columns={[
                { key: 'label', header: 'Bill', sort: 'text', value: (b) => b.label, cell: (b) => b.label },
                { key: 'ref', header: 'Their number', sort: 'text', value: (b) => b.vendorRef, cell: (b) => <span className="muted">{b.vendorRef}</span> },
                { key: 'due', header: 'Due', sort: 'date', value: (b) => b.dueDate, cell: (b) => fd(b.dueDate) },
                { key: 'status', header: 'Status', sort: 'text', value: (b) => b.displayStatus, cell: (b) => <Chip s={b.displayStatus} /> },
                { key: 'balance', header: 'Balance', align: 'right', sort: 'amount', value: (b) => b.balance, cell: (b) => fmt(b.balance) },
              ]} />
            )}
          </div>
          {(v.credits.prepayments.length > 0 || v.credits.vendorCredits.length > 0) && (
            <div className="card"><b>Credit this vendor holds for you</b>
              <DataList inline rowKey={(r) => r.id} onRowClick={(_, r) => onOpenDoc(r.kind, r.id)}
                rows={[
                  ...v.credits.prepayments.map((p) => ({ id: p.id, kind: 'payment' as const, label: p.label, what: `prepayment · ${fd(p.date)}`, remainder: p.remainder })),
                  ...v.credits.vendorCredits.map((c) => ({ id: c.id, kind: 'vendor_credit' as const, label: c.label, what: `vendor credit · ${fd(c.date)}`, remainder: c.remainder })),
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

// ================================================================== bills and vendor credits

type LinkedKind = 'bill' | 'vendor_credit' | 'payment';

/** A bill, vendor credit or bill payment opened in place from another screen (the vendor's Account tab): the same slideout it has on its own page, stacked over whatever is open, so closing it returns to where the person was. */
function LinkedSlideout({ kind, id: first, fmt, go, accounts, settings, onClose }: { kind: LinkedKind; id: string; fmt: Fmt; go: Go; accounts: Account[]; settings: Settings; onClose: () => void }) {
  const [id, setId] = useState(first);
  useEffect(() => setId(first), [first, kind]); // another record chosen while this slideout is open: it stays, its contents swap
  const [tab, setTab] = useState('details');
  const base = kind === 'bill' ? 'bills' : kind === 'vendor_credit' ? 'vendor-credits' : 'bill-payments';
  const d = useGet<{ status: string; displayStatus?: string; vendorName: string; remainder?: string }>(`/api/${base}/${id}`);
  const x = d.data;
  const amber = kind === 'payment' ? x?.remainder !== '0' : ['open', 'overdue', 'available'].includes(x?.displayStatus ?? '');
  const tone = x?.displayStatus === 'overdue' ? 'danger' : x?.status === 'draft' || (x?.status === 'posted' && amber) ? 'draft' : x?.status === 'posted' ? 'posted' : x?.status === 'voided' ? 'danger' : undefined;
  const title = x ? `${cap(x.status === 'draft' ? 'draft' : kind === 'payment' ? x.status : x.displayStatus ?? x.status)} - ${x.vendorName}` : cap(kind === 'payment' ? 'bill payment' : NOUN[kind]);
  const reload = () => d.reload();
  return (
    <Slideout tone={tone} title={title} onClose={onClose} tabs={[{ id: 'details', label: 'Details' }, { id: 'files', label: 'Files' }]} tab={tab} onTab={setTab}>
      {kind === 'payment'
        ? <PaymentDetail key={id} onChanged={reload} tab={tab} id={id} fmt={fmt} go={go} accounts={accounts} settings={settings} />
        : <DocView key={id} onChanged={reload} tab={tab} kind={kind} id={id} fmt={fmt} go={go} accounts={accounts} settings={settings} onBack={onClose} onOpen={(n) => { reload(); setId(n); }} />}
    </Slideout>
  );
}

type AnyDoc = Omit<Bill, 'kind'> & Omit<VendorCredit, 'kind'> & { kind: 'bill' | 'vendor_credit' };
type Kind = 'bill' | 'vendor_credit';
const BASE = { bill: 'bills', vendor_credit: 'vendor-credits' } as const;
const NOUN = { bill: 'bill', vendor_credit: 'vendor credit' } as const;

export function PurchaseDocuments({ kind, fmt, go, params, accounts, settings, onAccountsChanged }: { kind: Kind; fmt: Fmt; go: Go; params?: any; accounts: Account[]; settings: Settings; onAccountsChanged?: () => void }) {
  const can = useCan()('sales.write');
  const base = BASE[kind];
  const [view, setView] = useState<string | null>(params?.id ?? (params?.newFor || params?.create ? 'new' : null));
  useOverlayExit(params, view);
  const [filter, setFilter] = useState('all');
  const list = useGet<(Bill | VendorCredit)[]>(`/api/${base}?status=${filter}`);
  const [q, setQ] = useSearch();
  const shown = (list.data ?? []).filter((d) => matches(q, d.label, d.vendorName, d.vendorRef, d.date, fd(d.date), (d as Bill).dueDate, fd((d as Bill).dueDate), d.displayStatus, fmt(d.total), d.total));
  const filters = kind === 'bill' ? ['all', 'draft', 'open', 'overdue', 'paid', 'voided'] : ['all', 'draft', 'available', 'used', 'voided'];
  const drop = useBillDrop({ enabled: kind === 'bill' && can, onOpen: (id) => setView(id), onChanged: () => list.reload(), onAccountsChanged, fmt });
  const open = view && view !== 'new' ? (list.data ?? []).find((d) => d.id === view) : undefined;
  // amber while something is still to be done (a draft, a bill still owed, a credit still unused); green once settled; red when voided or overdue
  const tone = open?.displayStatus === 'overdue' ? 'danger' : view === 'new' || open?.status === 'draft' || ['open', 'available'].includes(open?.displayStatus ?? '') ? 'draft' : open?.status === 'posted' ? 'posted' : open?.status === 'voided' ? 'danger' : undefined;
  const title = view === 'new' ? `New ${NOUN[kind]}` : open ? `${cap(open.status === 'draft' ? 'draft' : open.displayStatus)} - ${open.vendorName}` : cap(NOUN[kind]);
  const [tab, setTab] = useState('details');
  const close = () => { setView(null); list.reload(); };
  const docColumns: Column<Bill | VendorCredit>[] = [
    { key: 'label', header: 'No.', sort: 'text', value: (d) => d.label, cell: (d) => d.label },
    { key: 'vendor', header: 'Vendor', sort: 'text', value: (d) => d.vendorName, cell: (d) => d.vendorName },
    { key: 'ref', header: 'Their number', sort: 'text', value: (d) => d.vendorRef, cell: (d) => <span className="muted">{d.vendorRef}</span> },
    { key: 'date', header: 'Date', sort: 'date', value: (d) => d.date, cell: (d) => fd(d.date) },
    ...(kind === 'bill' ? [{ key: 'due', header: 'Due', sort: 'date' as const, value: (d: Bill | VendorCredit) => (d as Bill).dueDate, cell: (d: Bill | VendorCredit) => fd((d as Bill).dueDate) }] : []),
    { key: 'status', header: 'Status', sort: 'text', value: (d) => d.displayStatus, cell: (d) => <><Chip s={d.displayStatus} />{kind === 'bill' && (d as Bill).daysOverdue > 0 && <span className="muted"> {(d as Bill).daysOverdue}d late</span>}</> },
    { key: 'total', header: 'Total', align: 'right', sort: 'amount', value: (d) => d.total, cell: (d) => fmt(d.total) },
    { key: 'rest', header: kind === 'bill' ? 'Balance' : 'Unused', align: 'right', sort: 'amount', value: (d) => kind === 'bill' ? (d as Bill).balance : (d as VendorCredit).remainder, cell: (d) => fmt(kind === 'bill' ? (d as Bill).balance : (d as VendorCredit).remainder) },
  ];
  const docTable = useDataTable(shown, docColumns);
  const openDoc = (id: string | null) => { setTab('details'); setView(id); };
  return (
    <div {...drop.zone}>
      {drop.overlay}
      <h1 className="sronly">{kind === 'bill' ? 'Bills' : 'Vendor credits'}</h1>
      <ListBar query={q} onQuery={setQ} what={kind === 'bill' ? 'bills' : 'vendor credits'} tip={kind === 'bill' ? 'Once posted, a bill is locked. A mistake is fixed by voiding it and entering a new one.' : 'A vendor credit reduces what you owe a vendor. Apply it to a bill or take a refund.'}>{drop.button}</ListBar>
      <div className="tabs" role="tablist" aria-label="Show" style={{ marginBottom: 12 }}>{filters.map((f) => <button key={f} type="button" role="tab" aria-selected={filter === f} className={filter === f ? 'on' : ''} onClick={() => setFilter(f)}>{f.charAt(0).toUpperCase() + f.slice(1)}</button>)}</div>
      {drop.panel}
      <Err msg={list.error} />
      <FitCard>
        <DataTable table={docTable} rowKey={(d) => d.id} empty={q.trim() ? <NoMatches query={q} /> : 'Nothing here yet.'} isSelected={(d) => view === d.id} onRowClick={(_, d) => openDoc(d.id)} />
      </FitCard>
      {view === 'new' && (
        <Modal title={`New ${NOUN[kind]}`} dismissible={false} onClose={close}>
          <DocView onChanged={() => list.reload()} tab="details" kind={kind} id="new" prefillVendor={params?.newFor} fmt={fmt} go={go} accounts={accounts} settings={settings} onBack={close} onOpen={(id) => { list.reload(); openDoc(id); }} />
        </Modal>
      )}
      {view && view !== 'new' && <Slideout tone={tone} title={title} onClose={close} tabs={[{ id: 'details', label: 'Details' }, { id: 'files', label: 'Files' }]} tab={tab} onTab={setTab}>
        <DocView key={view} onChanged={() => list.reload()} tab={tab} kind={kind} id={view} prefillVendor={params?.newFor} fmt={fmt} go={go} accounts={accounts} settings={settings} onBack={close} onOpen={(id) => { list.reload(); openDoc(id); }} />
      </Slideout>}
    </div>
  );
}

const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

function DocView(p: { onChanged?: () => void; tab: string; kind: Kind; id: string; prefillVendor?: string; fmt: Fmt; go: Go; accounts: Account[]; settings: Settings; onBack: () => void; onOpen: (id: string) => void }) {
  const isNew = p.id === 'new';
  const doc = useGet<AnyDoc>(isNew ? null : `/api/${BASE[p.kind]}/${p.id}`);
  // "Load their version": the draft is read again and the editor starts over from it, dropping what was typed on the old copy.
  const [loaded, setLoaded] = useState<{ doc: AnyDoc; gen: number } | null>(null);
  const take = async () => { const d = await api<AnyDoc>('GET', `/api/${BASE[p.kind]}/${p.id}`); setLoaded({ doc: d, gen: (loaded?.gen ?? 0) + 1 }); };
  if (!isNew && doc.error) return <><div className="row"><button data-icon="back" title="Back" aria-label="Back" className="btn" onClick={p.onBack}>Back</button></div><Err msg={doc.error} /></>;
  if (!isNew && !doc.data) return <span className="muted">Loading…</span>;
  const open = isNew ? null : `${BASE[p.kind]}/${p.id}`;
  if (isNew || doc.data!.status === 'draft') return <><WorkingHere record={open} /><DocEditor key={loaded?.gen ?? 0} {...p} doc={isNew ? undefined : (loaded?.doc ?? doc.data!)} onLoadTheirs={take} /></>;
  return <><WorkingHere record={open} /><DocDetail {...p} doc={doc.data!} reload={() => { doc.reload(); p.onChanged?.(); }} /></>;
}

type EditLine = { description: string; quantity: string; unitPrice: string; accountId: string };

function DocEditor({ tab, kind, doc, prefillVendor, fmt, accounts, settings, onBack, onOpen, onLoadTheirs }: {
  onLoadTheirs?: () => void;
  tab: string; kind: Kind; doc?: AnyDoc; prefillVendor?: string; fmt: Fmt; accounts: Account[]; settings: Settings; onBack: () => void; onOpen: (id: string) => void;
}) {
  const base = BASE[kind];
  const can = useCan()('sales.write');
  const vendors = useGet<Vendor[]>('/api/vendors');
  // What a purchase can be charged to: expenses and assets, never the controlled accounts.
  const charge = useMemo(() => accounts.filter((a) => (a.type === 'expense' || a.type === 'asset') && !a.archived && a.id !== settings.receivablesAccountId && a.id !== settings.prepaymentsAccountId), [accounts, settings]);
  const blank = (): EditLine => ({ description: '', quantity: '1', unitPrice: '', accountId: charge.find((a) => a.type === 'expense')?.id ?? charge[0]?.id ?? '' });
  const [vendorId, setVendorId] = useState(doc?.vendorId ?? prefillVendor ?? '');
  const [date, setDate] = useState(doc?.date ?? todayIso());
  const [dueDate, setDueDate] = useState(kind === 'bill' ? doc?.dueDate ?? '' : '');
  const [related, setRelated] = useState((kind === 'vendor_credit' && doc?.relatedBillId) || '');
  const [vendorRef, setVendorRef] = useState(doc?.vendorRef ?? '');
  const [memo, setMemo] = useState(doc?.memo ?? '');
  const [lines, setLines] = useState<EditLine[]>(
    doc?.lines?.length ? doc.lines.map((l) => ({ description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, accountId: l.accountId })) : [blank()],
  );
  const [preview, setPreview] = useState<PurchasePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [busy, setBusy] = useState(false);
  const vendorBills = useGet<Bill[]>(kind === 'vendor_credit' && vendorId ? `/api/bills?vendorId=${vendorId}&status=all` : null);

  const body = useMemo(() => ({
    vendorId, ...(kind === 'bill' ? { billDate: date, dueDate: dueDate || undefined } : { date, relatedBillId: related || null }), vendorRef, memo,
    lines: lines.map((l) => ({ description: l.description, quantity: l.quantity.trim() || '0', unitPrice: l.unitPrice.trim() || '0', accountId: l.accountId })),
  }), [vendorId, date, dueDate, related, vendorRef, memo, lines, kind]);
  // so the engine can tell "this draft's own number" from a duplicate
  const previewBody = useMemo(() => (doc ? { ...body, __draftId: doc.id } : body), [body, doc]);

  useEffect(() => { setIssues([]); setError(null); }, [body]);
  useEffect(() => {
    if (!vendorId) { setPreview(null); return; }
    const t = setTimeout(() => { api<PurchasePreview>('POST', `/api/${base}/preview`, previewBody).then(setPreview).catch(() => setPreview(null)); }, 250);
    return () => clearTimeout(t);
  }, [previewBody, vendorId, base]);

  const setLine = (i: number, patch: Partial<EditLine>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  /** Cells pasted from a spreadsheet: description, quantity, unit price, account (code or name). */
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
        else if (c === 3) { const a = charge.find((x) => x.code === v || x.name.toLowerCase() === v.toLowerCase()); if (a) l.accountId = a.id; }
      });
      out[at] = l;
    });
    return out;
  });
  const postBlock = !vendorId ? 'Choose a vendor' : !preview ? 'Checking…' : !preview.valid ? 'Complete the form first' : preview.total === '0' ? 'The total must be more than zero' : null;
  const canSave = !!vendorId && !!preview?.valid;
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
  const postedBills = (vendorBills.data ?? []).filter((b) => b.status === 'posted');

  if (cf.kept) return <FilesNotAttached cf={cf} noun={NOUN[kind]} onOpen={onOpen} finish={async (id, andPost) => { if (andPost) await api('POST', `/api/${base}/${id}/post`); onOpen(id); }} />;
  return (
    <div className={!doc ? 'docform' : undefined} onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !postBlock && can) { e.preventDefault(); void save(true); } }}>
      <div hidden={tab === 'files'}>
      <p className="sub">Ctrl or Cmd + Enter saves and posts. Every figure below is calculated by the engine. Enter the amounts exactly as the vendor charged them, tax included.</p>
      <Err msg={error} issues={issues} />
      {conflict && <ConflictNotice message={conflict} onLoad={() => onLoadTheirs?.()} />}
      <div className="card"><div className="grid2">
        <Field label="Vendor" error={issueAt(merged, 'vendorId')}>
          <Combobox ariaLabel="Vendor" width="100%" placeholder="Choose a vendor…" value={vendorId} disabled={!can} onChange={(v) => { setVendorId(v); setRelated(''); }}
            options={(vendors.data ?? []).filter((v) => !v.archived || v.id === vendorId).map((v) => ({ value: v.id, label: v.name }))} />
        </Field>
        <div className="row" style={{ alignItems: 'flex-start' }}>
          <div><label className="f">{kind === 'bill' ? 'Bill date' : 'Date'}</label><Field bare error={issueAt(merged, kind === 'bill' ? 'billDate' : 'date')}><DateInput value={date} disabled={!can} onChange={(e) => setDate(e.target.value)} /></Field></div>
          {kind === 'bill' && <div><label className="f">Due date</label><Field bare error={issueAt(merged, 'dueDate')}><DateInput value={dueDate} disabled={!can} onChange={(e) => setDueDate(e.target.value)} /></Field>
            <div className="muted" style={{ fontSize: 11 }}>{dueDate ? '' : preview?.dueDate ? `Terms: due ${fd(preview.dueDate)}` : ''}</div></div>}
        </div>
        <div><label className="f">Vendor's own number</label><Field bare error={issueAt(merged, 'vendorRef')}><input placeholder="Vendor's invoice number" value={vendorRef} disabled={!can} onChange={(e) => setVendorRef(e.target.value)} /></Field></div>
        {kind === 'vendor_credit' && <div><label className="f">Related bill (optional)</label>
          <Combobox value={related} disabled={!can || !vendorId} onChange={(v) => setRelated(v)}><option value="">None</option>{postedBills.map((b) => <option key={b.id} value={b.id}>{b.label} · {fmt(b.total)}</option>)}</Combobox></div>}
        <div><label className="f">Memo</label><input placeholder="Memo (optional)" style={{ width: '100%' }} value={memo} disabled={!can} maxLength={500} onChange={(e) => setMemo(e.target.value)} /></div>
      </div></div>
      <div className="card">
        <SortTable>
          <thead><tr><th>Description</th><th className="num">Qty</th><th className="num">Unit price</th><th>Charged to</th><th className="num">Amount</th><th /></tr></thead>
          <tbody onKeyDown={(e) => { if (can) gridEnter(e, () => setLines((ls) => [...ls, blank()])); }} onPaste={(e) => { if (can) gridPaste(e, pasteLines); }}>{lines.map((l, i) => (
            <tr key={i}>
              <td><Field bare error={issueAt(merged, `lines.${i}.description`)}><input placeholder="Description" style={{ width: '100%', minWidth: 140 }} value={l.description} disabled={!can} onChange={(e) => setLine(i, { description: e.target.value })} /></Field></td>
              <td className="num"><Field bare error={issueAt(merged, `lines.${i}.quantity`)}><input placeholder="1" className="amt" style={{ width: 80 }} inputMode="decimal" value={l.quantity} disabled={!can} onChange={(e) => setLine(i, { quantity: e.target.value })} /></Field></td>
              <td className="num"><Field bare error={issueAt(merged, `lines.${i}.unitPrice`)}><input placeholder="0.00" className="amt" style={{ width: 110 }} inputMode="decimal" value={l.unitPrice} disabled={!can} onChange={(e) => setLine(i, { unitPrice: e.target.value })} /></Field></td>
              <td><Field bare error={issueAt(merged, `lines.${i}.accountId`)}><Combobox value={l.accountId} disabled={!can} onChange={(v) => setLine(i, { accountId: v })}>
                <option value="">Choose…</option>{charge.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}</Combobox></Field></td>
              <td className="num">{preview?.valid || preview?.lines?.length ? fmt(preview.lines[i]?.amount ?? '0') : <span className="muted">—</span>}</td>
              <td>{can && lines.length > 1 && <button data-icon="x" title="Remove line" className="btn" aria-label="Remove line" onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}>×</button>}</td>
            </tr>))}
          </tbody>
        </SortTable>
        {can && <div style={{ paddingTop: 10 }}><button data-icon="plus" title="Add line" aria-label="Add line" className="btn" onClick={() => setLines((ls) => [...ls, blank()])}>Add line</button></div>}
        <div className="totals">
          {preview?.total != null ? <span>Total<b>{fmt(preview.total)}</b></span>
            : <span className="muted">{vendorId ? `Complete the lines to see the total${preview?.issues[0] ? ` — ${preview.issues[0].message}` : ''}` : 'Choose a vendor to begin'}</span>}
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
          {doc && <button data-icon="trash" title="Delete draft" aria-label="Delete draft" className="btn danger" disabled={busy || !can} onClick={del}>Delete draft</button>}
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

/** An action button that opens a modal to apply what is left of a prepayment or vendor credit to one of the vendor's open bills. */
function ApplyButton({ endpoint, title, label = 'Apply', onDone }: { endpoint: string; title: string; label?: string; onDone: () => void }) {
  const can = useCan()('sales.write');
  const opts = useGet<PurchaseApplyOptions>(`${endpoint}/apply-options`);
  const [open, setOpen] = useState(false);
  const o = opts.data;
  const none = !o || o.bills.length === 0;
  return (
    <>
      <button className="btn primary" disabled={!can || none} title={!o ? 'Loading…' : none ? 'This vendor has no open bills to apply it to' : title} onClick={() => setOpen(true)}>{label}</button>
      {open && o && <ApplyModal endpoint={endpoint} title={title} o={o} onDone={() => { setOpen(false); opts.reload(); onDone(); }} onClose={() => setOpen(false)} />}
    </>
  );
}

function ApplyModal({ endpoint, title, o, onDone, onClose }: { endpoint: string; title: string; o: PurchaseApplyOptions; onDone: () => void; onClose: () => void }) {
  const fid = useId();
  const [billId, setBillId] = useState('');
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(todayIso());
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [busy, setBusy] = useState(false);
  const ready = !!billId && !!amount && !busy;
  const submit = async () => {
    setBusy(true); setError(null); setIssues([]);
    try { await api('POST', `${endpoint}/apply`, { billId, amount, date }); onDone(); } catch (e) { fail(e, setError, setIssues); setBusy(false); }
  };
  return (
    <Modal title={title} onClose={onClose} dismissible={false}>
      <form id={fid} onSubmit={(e) => { e.preventDefault(); if (ready) void submit(); }}>
        <p className="muted" style={{ marginTop: 0 }}>{o.remainder} available to apply.</p>
        <Err msg={error} />
        <label className="f">Bill</label>
        <Combobox autoFocus style={{ width: '100%' }} value={billId} onChange={(v) => { setBillId(v); setAmount(o.bills.find((b) => b.billId === v)?.suggested ?? ''); }}>
          <option value="">Choose…</option>{o.bills.map((b) => <option key={b.billId} value={b.billId}>{b.label} · owes {b.balance}</option>)}</Combobox>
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

type RefundSource = { vendorId: string; sourceKind: 'prepayment' | 'vendor_credit'; sourceId: string; remainder: string; accounts: Account[]; settings: Settings; onDone: () => void };

/** An action button that opens a modal to take what is left of a prepayment or vendor credit back from the vendor as money. */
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

function RefundModal({ vendorId, sourceKind, sourceId, remainder, accounts, settings, onDone, onClose }: RefundSource & { onClose: () => void }) {
  const fid = useId();
  const banks = bankAccounts(accounts, settings.receivablesAccountId, settings.prepaymentsAccountId);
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
    try { await api('POST', '/api/vendor-refunds', { vendorId, date, sourceKind, sourceId, amount, accountId, method, reference }); onDone(); } catch (e) { fail(e, setError, setIssues); setBusy(false); }
  };
  return (
    <Modal title="Get a refund from the vendor" onClose={onClose} dismissible={false}>
      <form id={fid} onSubmit={(e) => { e.preventDefault(); if (ready) void submit(); }}>
        <p className="muted" style={{ marginTop: 0 }}>{remainder} available to refund.</p>
        <Err msg={error} />
        <div className="row" style={{ alignItems: 'flex-start' }}>
          <div><label className="f">Amount</label><Field bare error={issueAt(issues, 'amount')}><input placeholder="0.00" autoFocus className="amt" value={amount} inputMode="decimal" onChange={(e) => setAmount(e.target.value)} /></Field></div>
          <div><label className="f">Date</label><Field bare error={issueAt(issues, 'date')}><DateInput value={date} onChange={(e) => setDate(e.target.value)} /></Field></div>
        </div>
        <label className="f" style={{ marginTop: 10 }}>Paid into</label>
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

function DocDetail({ tab, kind, doc, fmt, go, accounts, settings, onBack, reload }: {
  tab: string; kind: Kind; doc: AnyDoc; fmt: Fmt; go: Go; accounts: Account[]; settings: Settings; onBack: () => void; reload: () => void;
}) {
  const can = useCan()('sales.write');
  const base = BASE[kind];
  const [error, setError] = useState<string | null>(null);
  const posted = doc.status === 'posted';
  const act = async (fn: () => Promise<unknown>) => { setError(null); try { await fn(); reload(); } catch (e) { fail(e, setError); } };
  return (
    <>
      <div hidden={tab === 'files'}>
      <p className="sub">{doc.label} · <a href="#vendor" onClick={(e) => { e.preventDefault(); go('vendors', { vendorId: doc.vendorId }); }}>{doc.vendorName}</a> · {kind === 'bill' ? `billed ${fd(doc.billDate)}, due ${fd(doc.dueDate)}` : fd(doc.date)}{doc.vendorRef ? ` · their number ${doc.vendorRef}` : ''}</p>
      <Err msg={error} />
      {doc.status === 'voided' && <div className="banner warn">This {NOUN[kind]} was voided{doc.voidReason ? `: ${doc.voidReason}` : ''}. It stays on record and its number is not reused.</div>}
      {doc.memo && <div className="card" style={{ whiteSpace: 'pre-wrap' }}>{doc.memo}</div>}
      <div className="card">
        <SortTable>
          <thead><tr><th>Description</th><th className="num">Qty</th><th className="num">Unit price</th><th>Charged to</th><th className="num">Amount</th></tr></thead>
          <tbody>{(doc.lines ?? []).map((l) => (
            <tr key={l.lineNo}><td>{l.description}</td><td className="num">{l.quantity}</td><td className="num">{fmt(l.unitPrice)}</td><td className="muted">{l.accountCode} · {l.accountName}</td><td className="num">{fmt(l.net)}</td></tr>))}
          </tbody>
        </SortTable>
        <div className="totals"><span>Total<b>{fmt(doc.total)}</b></span></div>
        {kind === 'bill' ? (
          <div className="totals"><span>Paid and credited<b>{fmt(doc.applied)}</b></span>{doc.writtenOff && doc.writtenOff !== '0' && <span>Written off<b>{fmt(doc.writtenOff)}</b></span>}<span>Balance due<b>{fmt(doc.balance)}</b></span></div>
        ) : (
          <div className="totals"><span>Applied<b>{fmt(doc.applied)}</b></span><span>Refunded<b>{fmt(doc.refunded)}</b></span><span>Unused<b>{fmt(doc.remainder)}</b></span></div>
        )}
      </div>

      {(doc.applications ?? []).length > 0 && (
        <div className="card"><b>Applied</b>
          <DataList inline rows={(doc.applications ?? [])} rowKey={(a) => a.id} columns={[
              { key: 'c0', cell: (a) => <>{kind === 'bill' ? a.sourceLabel : a.billLabel}</> },
              { key: 'c1', className: 'muted', cell: (a) => <>{a.kind === 'payment' ? 'payment' : a.kind === 'prepayment' ? 'prepayment' : 'vendor credit'} · {fd(a.date)}</> },
              { key: 'c2', align: 'right', cell: (a) => <>{fmt(a.amount)}</> },
              { key: 'c3', cell: (a) => <>{!a.counted && <span className="chip rev">no longer counts</span>}</> },
              { key: 'c4', align: 'right', cell: (a) => <>{a.canUnapply && <button className="btn" disabled={!can} onClick={(ev) => { ev.stopPropagation(); const reason = prompt('Why unapply this?'); if (reason) void act(() => api('POST', `/api/bill-applications/${a.id}/unapply`, { reason })); }}>Unapply</button>}</> },
            ]} />
        </div>
      )}
      {kind === 'bill' && (doc.writeOffs ?? []).length > 0 && (
        <div className="card"><b>Written off</b>
          <DataList inline rows={(doc.writeOffs ?? [])} rowKey={(w) => w.id} columns={[
              { key: 'c0', cell: (w) => <>{w.label}</> },
              { key: 'c1', className: 'muted', cell: (w) => <>{fd(w.date)} · {w.reason}</> },
              { key: 'c2', align: 'right', cell: (w) => <>{fmt(w.amount)}</> },
              { key: 'c3', cell: (w) => <>{w.status === 'voided' && <span className="chip rev">voided</span>}</> },
              { key: 'c4', align: 'right', cell: (w) => <>{w.status === 'posted' && <button data-icon="void" title="Void" aria-label="Void" className="btn" disabled={!can} onClick={() => { const reason = prompt('Why void this write-off?'); if (reason) void act(() => api('POST', `/api/bill-write-offs/${w.id}/void`, { reason })); }}>Void</button>}</> },
            ]} />
        </div>
      )}
      {kind === 'vendor_credit' && (doc.refunds ?? []).length > 0 && (
        <div className="card"><b>Refunded</b>
          <DataList inline rows={(doc.refunds ?? [])} rowKey={(r) => r.id} columns={[
              { key: 'c0', cell: (r) => <>{r.label}</> },
              { key: 'c1', className: 'muted', cell: (r) => <>{fd(r.date)} · {r.method}</> },
              { key: 'c2', align: 'right', cell: (r) => <>{fmt(r.amount)}</> },
              { key: 'c3', cell: (r) => <>{r.status === 'voided' && <span className="chip rev">voided</span>}</> },
              { key: 'c4', align: 'right', cell: (r) => <>{r.status === 'posted' && <button data-icon="void" title="Void" aria-label="Void" className="btn" disabled={!can} onClick={() => { const reason = prompt('Why void this refund?'); if (reason) void act(() => api('POST', `/api/vendor-refunds/${r.id}/void`, { date: todayIso(), reason })); }}>Void</button>}</> },
            ]} />
        </div>
      )}

      {posted && can && <SlideoutActions><VoidButton base={base} id={doc.id} label={NOUN[kind]} onDone={reload} /></SlideoutActions>}
      {posted && kind === 'bill' && doc.balance !== '0' && (
        <SlideoutActions>
          <BillWriteOffButton billId={doc.id} balance={doc.balance} onDone={reload} />
          <button className="btn primary" disabled={!can} onClick={() => go('billpayments', { newFor: doc.vendorId, billId: doc.id, billBalance: doc.balance })}>Pay</button>
        </SlideoutActions>
      )}
      {posted && kind === 'vendor_credit' && doc.remainder !== '0' && (
        <>
          <SlideoutActions>
            <RefundButton vendorId={doc.vendorId} sourceKind="vendor_credit" sourceId={doc.id} remainder={doc.remainder} accounts={accounts} settings={settings} onDone={reload} />
            <ApplyButton endpoint={`/api/vendor-credits/${doc.id}`} title="Apply to a bill" onDone={reload} />
          </SlideoutActions>
        </>
      )}
      </div>
      <div hidden={tab !== 'files'}><Attachments kind={kind} id={doc.id} bare /></div>
    </>
  );
}

// ================================================================== bill write-offs

function BillWriteOffButton({ billId, balance, onDone }: { billId: string; balance: string; onDone: () => void }) {
  const can = useCan()('sales.write');
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn" disabled={!can} onClick={() => setOpen(true)}>Write off…</button>
      {open && <BillWriteOffModal billId={billId} balance={balance} onDone={() => { setOpen(false); onDone(); }} onClose={() => setOpen(false)} />}
    </>
  );
}

function BillWriteOffModal({ billId, balance, onDone, onClose }: { billId: string; balance: string; onDone: () => void; onClose: () => void }) {
  const fid = useId();
  const setting = useGet<{ accountId: string | null }>('/api/settings/bill-writeoff');
  const [amount, setAmount] = useState(balance);
  const [date, setDate] = useState(todayIso());
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [busy, setBusy] = useState(false);
  const missing = !!setting.data && !setting.data.accountId;
  const ready = !!reason.trim() && !!amount && !busy && !!setting.data && !missing;
  const submit = async () => {
    setBusy(true); setError(null); setIssues([]);
    try { await api('POST', `/api/bills/${billId}/write-off`, { amount, date, reason }); onDone(); } catch (e) { fail(e, setError, setIssues); setBusy(false); }
  };
  return (
    <Modal title="Write off the balance" onClose={onClose} dismissible={false}>
      <form id={fid} onSubmit={(e) => { e.preventDefault(); if (ready) void submit(); }}>
        <p className="muted" style={{ marginTop: 0 }}>This takes the amount out of what you owe and records it as income. Use it only when the vendor has forgiven the debt or you no longer owe it. Tax rules may treat forgiven debt as taxable income, so tell your tax preparer.</p>
        {missing && <div className="banner warn">Choose the income account for written-off bills in Settings first.</div>}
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

// ================================================================== bill payments

export function BillPayments({ fmt, go, params, accounts, settings }: { fmt: Fmt; go: Go; params?: any; accounts: Account[]; settings: Settings }) {
  const can = useCan()('sales.write');
  const [view, setView] = useState<string | null>(params?.id ?? (params?.newFor || params?.create ? 'new' : null));
  useOverlayExit(params, view);
  const list = useGet<BillPayment[]>('/api/bill-payments');
  const [q, setQ] = useSearch();
  const shown = (list.data ?? []).filter((p) => matches(q, p.label, p.vendorName, p.date, fd(p.date), p.method, p.status, fmt(p.amount), p.amount));
  const open = view ? (list.data ?? []).find((x) => x.id === view) : undefined;
  // amber while a prepayment is still unspent, green once settled, none when voided
  const tone = view === 'new' ? 'draft' : open?.status === 'posted' ? (open.remainder !== '0' ? 'draft' : 'posted') : open?.status === 'voided' ? 'danger' : undefined;
  const [tab, setTab] = useState('details');
  const close = () => { setView(null); list.reload(); };
  const openPayment = (id: string | null) => { setTab('details'); setView(id); };
  const payColumns: Column<BillPayment>[] = [
    { key: 'label', header: 'No.', sort: 'text', value: (p) => p.label, cell: (p) => p.label },
    { key: 'vendor', header: 'Vendor', sort: 'text', value: (p) => p.vendorName, cell: (p) => p.vendorName },
    { key: 'date', header: 'Date', sort: 'date', value: (p) => p.date, cell: (p) => fd(p.date) },
    { key: 'method', header: 'Method', sort: 'text', value: (p) => p.method, cell: (p) => <span className="muted">{p.method}</span> },
    { key: 'status', header: 'Status', sort: 'text', value: (p) => p.status, cell: (p) => <Chip s={p.status} /> },
    { key: 'amount', header: 'Amount', align: 'right', sort: 'amount', value: (p) => p.amount, cell: (p) => fmt(p.amount) },
    { key: 'prepaid', header: 'Prepaid', align: 'right', sort: 'amount', value: (p) => p.remainder, cell: (p) => fmt(p.remainder) },
  ];
  const payTable = useDataTable(shown, payColumns);
  return (
    <>
      <h1 className="sronly">Bill payments</h1>
      <ListBar query={q} onQuery={setQ} what="bill payments" tip="Money you paid to vendors. Anything not applied to a bill stays as a prepayment on the vendor's account." />
      <Err msg={list.error} />
      <FitCard>
        <DataTable table={payTable} rowKey={(p) => p.id} empty={q.trim() ? <NoMatches query={q} /> : 'No payments yet.'} isSelected={(p) => view === p.id} onRowClick={(_, p) => openPayment(p.id)} />
      </FitCard>
      {view === 'new' && (
        <Modal title="New vendor payment" dismissible={false} onClose={close}>
          <PaymentForm key="new" fmt={fmt} accounts={accounts} settings={settings} prefill={params} onClose={close} onOpen={(id) => { list.reload(); openPayment(id); }} />
        </Modal>
      )}
      {view && view !== 'new' && <Slideout tone={tone} title={open ? `${cap(open.status)} - ${open.vendorName}` : 'Bill payment'} onClose={close}
        tabs={[{ id: 'details', label: 'Details' }, { id: 'files', label: 'Files' }]} tab={tab} onTab={setTab}>
        <PaymentDetail key={view} onChanged={() => list.reload()} tab={tab} id={view} fmt={fmt} go={go} accounts={accounts} settings={settings} />
      </Slideout>}
    </>
  );
}

function PaymentForm({ fmt, accounts, settings, prefill, onOpen, onClose }: { fmt: Fmt; accounts: Account[]; settings: Settings; prefill?: any; onOpen: (id: string) => void; onClose: () => void }) {
  const can = useCan()('sales.write');
  const vendors = useGet<Vendor[]>('/api/vendors');
  const banks = bankAccounts(accounts, settings.receivablesAccountId, settings.prepaymentsAccountId);
  const [vendorId, setVendorId] = useState<string>(prefill?.newFor ?? '');
  const [date, setDate] = useState(todayIso());
  const [method, setMethod] = useState('check');
  const [accountId, setAccountId] = useState(banks[0]?.id ?? '');
  const [amount, setAmount] = useState<string>(prefill?.billBalance ?? '');
  const [reference, setReference] = useState('');
  const [memo, setMemo] = useState('');
  const [alloc, setAlloc] = useState<Record<string, string>>(prefill?.billId ? { [prefill.billId]: prefill.billBalance ?? '' } : {});
  const [preview, setPreview] = useState<BillPaymentPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [busy, setBusy] = useState(false);
  const detail = useGet<VendorDetail>(vendorId ? `/api/vendors/${vendorId}` : null);
  const open = detail.data?.openBills ?? [];
  const body = useMemo(() => ({
    vendorId, date, method, accountId, amount: amount.trim() || '0', reference, memo,
    allocations: Object.entries(alloc).filter(([, v]) => v.trim() !== '' && v.trim() !== '0').map(([billId, v]) => ({ billId, amount: v.trim() })),
  }), [vendorId, date, method, accountId, amount, reference, memo, alloc]);
  useEffect(() => { setIssues([]); setError(null); }, [body]);
  useEffect(() => {
    if (!vendorId) { setPreview(null); return; }
    const t = setTimeout(() => { api<BillPaymentPreview>('POST', '/api/bill-payments/preview', body).then(setPreview).catch(() => setPreview(null)); }, 250);
    return () => clearTimeout(t);
  }, [body, vendorId]);
  const merged = [...issues, ...(preview?.issues ?? [])];
  const allocIdx = (billId: string) => body.allocations.findIndex((a) => a.billId === billId); // matches the order the engine reports problems in
  const block = !vendorId ? 'Choose a vendor' : !accountId ? 'Choose a bank or cash account' : !preview ? 'Checking…' : !preview.valid ? (preview.issues[0]?.message ?? 'Complete the form first') : null;
  return (
    <div className="docform">
      <p className="sub">Tick off the bills this payment covers. Whatever is left over stays as a prepayment with the vendor.</p>
      <Err msg={error} issues={issues} />
      <div className="card"><div className="grid2">
        <Field label="Vendor" error={issueAt(merged, 'vendorId')}>
          <Combobox ariaLabel="Vendor" width="100%" placeholder="Choose a vendor…" value={vendorId} disabled={!can} onChange={(v) => { setVendorId(v); setAlloc({}); }}
            options={(vendors.data ?? []).filter((v) => !v.archived || v.id === vendorId).map((v) => ({ value: v.id, label: v.name }))} />
        </Field>
        <div className="row" style={{ alignItems: 'flex-start' }}>
          <div><label className="f">Amount paid</label><Field bare error={issueAt(merged, 'amount')}><input placeholder="0.00" className="amt" inputMode="decimal" value={amount} disabled={!can} onChange={(e) => setAmount(e.target.value)} /></Field></div>
          <div><label className="f">Date</label><Field bare error={issueAt(merged, 'date')}><DateInput value={date} disabled={!can} onChange={(e) => setDate(e.target.value)} /></Field></div>
        </div>
        <div><label className="f">Paid from</label><Field bare error={issueAt(merged, 'accountId')}><Combobox value={accountId} disabled={!can} onChange={(v) => setAccountId(v)}>{banks.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}</Combobox></Field>{banks.length === 0 && <p className="muted" role="note">{NO_BANK_HINT}</p>}</div>
        <div className="row"><div><label className="f">Method</label><Combobox value={method} disabled={!can} onChange={(v) => setMethod(v)}>{['cash', 'check', 'card', 'transfer', 'other'].map((m) => <option key={m}>{m}</option>)}</Combobox></div>
          <div><label className="f">Reference (check number…)</label><input placeholder="Reference" value={reference} disabled={!can} onChange={(e) => setReference(e.target.value)} /></div></div>
        <div><label className="f">Memo</label><input placeholder="Memo (optional)" style={{ width: '100%' }} value={memo} disabled={!can} onChange={(e) => setMemo(e.target.value)} /></div>
      </div></div>
      {vendorId && (
        <div className="card">
          <div className="row"><b>Apply to bills</b><span className="spacer" />
            <button className="btn" disabled={!can || !amount} onClick={async () => { try { const r = await api<{ allocations: { billId: string; amount: string }[] }>('POST', '/api/bill-payments/suggest', { vendorId, amount }); setAlloc(Object.fromEntries(r.allocations.map((a) => [a.billId, a.amount]))); } catch (e) { fail(e, setError); } }}>Fill oldest first</button></div>
          {open.length === 0 ? <p className="muted" style={{ marginBottom: 0 }}>This vendor has no open bills. The payment will be kept as a prepayment.</p> : (
            <SortTable style={{ marginTop: 6 }}>
              <thead><tr><th>Bill</th><th>Their number</th><th>Due</th><th className="num">Balance</th><th className="num">Apply</th></tr></thead>
              <tbody>{open.map((b) => (
                <tr key={b.id}><td>{b.label}</td><td className="muted">{b.vendorRef}</td><td className="muted">{fd(b.dueDate)}{b.daysOverdue > 0 ? ` · ${b.daysOverdue}d late` : ''}</td><td className="num">{fmt(b.balance)}</td>
                  <td className="num"><Field bare error={issueAt(merged, `allocations.${allocIdx(b.id)}.amount`)}><input placeholder="0.00" className={'amt' + (issueAt(merged, `allocations.${allocIdx(b.id)}.amount`) ? ' bad' : '')} inputMode="decimal" value={alloc[b.id] ?? ''} disabled={!can} onChange={(e) => setAlloc({ ...alloc, [b.id]: e.target.value })} /></Field></td></tr>))}
              </tbody>
            </SortTable>
          )}
          <div className="totals">
            {preview?.allocated != null ? (<><span>Applied to bills<b>{fmt(preview.allocated)}</b></span><span>Kept as prepayment<b>{fmt(preview.unapplied ?? '0')}</b></span></>) : <span className="muted">Enter an amount to see how it is split</span>}
          </div>
        </div>
      )}
      <ModalActions>
        <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" disabled={busy} onClick={onClose}>Cancel</button><span className="spacer" />
        {block && <span className="muted">{block}</span>}
        <button className="btn primary" disabled={busy || !can || !!block} title={block ?? ''} onClick={async () => { setBusy(true); setError(null); try { const p = await api<BillPayment>('POST', '/api/bill-payments', body); onOpen(p.id); } catch (e) { fail(e, setError, setIssues); } finally { setBusy(false); } }}>Record payment</button>
      </ModalActions>
    </div>
  );
}

function PaymentDetail({ onChanged, tab, id, fmt, go, accounts, settings }: { onChanged?: () => void; tab: string; id: string; fmt: Fmt; go: Go; accounts: Account[]; settings: Settings }) {
  const can = useCan()('sales.write');
  const pay = useGet<BillPayment>(`/api/bill-payments/${id}`);
  const checkInfo = useGet<BillPaymentCheck>(`/api/bill-payments/${id}/check`);
  const refresh = () => { pay.reload(); checkInfo.reload(); onChanged?.(); }; // the screen's own copy and the header above it
  const [error, setError] = useState<string | null>(null);
  const p = pay.data;
  if (!p) return pay.error ? <Err msg={pay.error} /> : <span className="muted">Loading…</span>;
  const posted = p.status === 'posted';
  const act = async (fn: () => Promise<unknown>) => { setError(null); try { await fn(); refresh(); } catch (e) { fail(e, setError); } };
  return (
    <>
      {posted && can && <SlideoutActions>{p.method === 'check' && <PrintCheckButton paymentId={p.id} fmt={fmt} onDone={refresh} />}<VoidButton base="bill-payments" id={p.id} label="payment" onDone={refresh} /></SlideoutActions>}
      <div hidden={tab === 'files'}>
      <p className="sub">{p.label} · <a href="#v" onClick={(e) => { e.preventDefault(); go('vendors', { vendorId: p.vendorId }); }}>{p.vendorName}</a> · {fd(p.date)} · {p.method}{p.reference ? ` · ${p.reference}` : ''} · from {p.accountName}{checkInfo.data?.check ? ` · check ${checkInfo.data.check.number}` : ''}</p>
      <Err msg={error} />
      {p.status === 'voided' && <div className="banner warn">This payment was voided{p.voidReason ? `: ${p.voidReason}` : ''}. It stays on record and the bills it paid are open again.{checkInfo.data?.check ? ` Check number ${checkInfo.data.check.number} was printed for it. It is now void: destroy the paper check, and its number is not used again.` : ''}</div>}
      <div className="card">
        <div className="totals" style={{ justifyContent: 'flex-start' }}><span>Paid<b>{fmt(p.amount)}</b></span><span>Applied<b>{fmt(p.applied)}</b></span><span>Refunded<b>{fmt(p.refunded)}</b></span><span>Prepayment left<b>{fmt(p.remainder)}</b></span></div>
        {p.memo && <p style={{ whiteSpace: 'pre-wrap' }}>{p.memo}</p>}
      </div>
      {(p.applications ?? []).length > 0 && (
        <div className="card"><b>Applied to</b>
          <DataList inline rows={(p.applications ?? [])} rowKey={(a) => a.id} onRowClick={(_, a) => go('bills', { id: a.billId })} columns={[
              { key: 'c0', cell: (a) => <>{a.billLabel}</> },
              { key: 'c1', className: 'muted', cell: (a) => <>{a.kind === 'payment' ? 'when paid' : 'applied later'} · {fd(a.date)}</> },
              { key: 'c2', align: 'right', cell: (a) => <>{fmt(a.amount)}</> },
              { key: 'c3', cell: (a) => <>{!a.counted && <span className="chip rev">no longer counts</span>}</> },
              { key: 'c4', align: 'right', cell: (a) => <>{a.canUnapply && <button className="btn" disabled={!can} onClick={() => { const reason = prompt('Why unapply this?'); if (reason) void act(() => api('POST', `/api/bill-applications/${a.id}/unapply`, { reason })); }}>Unapply</button>}</> },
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
              { key: 'c4', align: 'right', cell: (r) => <>{r.status === 'posted' && <button data-icon="void" title="Void" aria-label="Void" className="btn" disabled={!can} onClick={() => { const reason = prompt('Why void this refund?'); if (reason) void act(() => api('POST', `/api/vendor-refunds/${r.id}/void`, { date: todayIso(), reason })); }}>Void</button>}</> },
            ]} />
        </div>
      )}
      {posted && p.remainder !== '0' && (
        <>
          <SlideoutActions>
            <RefundButton vendorId={p.vendorId} sourceKind="prepayment" sourceId={p.id} remainder={p.remainder} accounts={accounts} settings={settings} onDone={refresh} />
            <ApplyButton endpoint={`/api/bill-payments/${p.id}`} title="Apply the prepayment to a bill" label="Prepayment" onDone={refresh} />
          </SlideoutActions>
        </>
      )}
      </div>
      <div hidden={tab !== 'files'}><Attachments kind="bill_payment" id={p.id} bare /></div>
    </>
  );
}

// ================================================================== printing a check

/** Opens the Print check dialog of a posted payment made by check. Everything shown comes from the engine; the check itself is a PDF it makes. */
function PrintCheckButton({ paymentId, fmt, onDone }: { paymentId: string; fmt: Fmt; onDone: () => void }) {
  const can = useCan()('sales.write');
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn" disabled={!can} onClick={() => setOpen(true)}>Print check…</button>
      {open && <PrintCheckModal paymentId={paymentId} fmt={fmt} onDone={() => { setOpen(false); onDone(); }} onClose={() => setOpen(false)} />}
    </>
  );
}

function PrintCheckModal({ paymentId, fmt, onDone, onClose }: { paymentId: string; fmt: Fmt; onDone: () => void; onClose: () => void }) {
  const fid = useId();
  const info = useGet<BillPaymentCheck>(`/api/bill-payments/${paymentId}/check`);
  const c = info.data;
  const [number, setNumber] = useState<string | null>(null); // what the person typed; until then the engine's next number
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const shown = number ?? (c?.nextNumber != null ? String(c.nextNumber) : '');
  const numberOk = /^[1-9]\d{0,7}$/.test(shown.trim());
  const printed = !!c?.check && c.check.status === 'issued';
  const ready = !!c && c.canPrint && !busy && (printed || numberOk);
  const submit = async () => {
    setBusy(true); setError(null);
    try {
      await openFilePost(`/api/bill-payments/${paymentId}/check`, printed ? { reprint: true } : { nextNumber: Number(shown.trim()) });
      toast('The check was opened in a new tab to print.'); onDone();
    } catch (e) { setError(e instanceof ApiFailure ? e.message : 'Could not print the check.'); setBusy(false); }
  };
  return (
    <Modal title="Print check" onClose={onClose} dismissible={false}>
      <form id={fid} onSubmit={(e) => { e.preventDefault(); if (ready) void submit(); }}>
        <Err msg={error ?? info.error} />
        {!c ? <span className="muted">Loading…</span> : (
          <>
            {c.problem && <div className="banner warn">{c.problem}</div>}
            {printed && c.canPrint && <div className="banner warn">Check number {c.check!.number} was already printed{c.check!.timesPrinted > 1 ? ` ${c.check!.timesPrinted} times` : ''}. Print it again only if the first is lost or spoiled, and destroy the first.</div>}
            <table><tbody>
              <tr><td className="muted">Pay to</td><td>{c.payee}</td></tr>
              <tr><td className="muted">Amount</td><td>{fmt(c.amount)}</td></tr>
              <tr><td className="muted">In words</td><td>{c.amountInWords ?? '—'}</td></tr>
              <tr><td className="muted">Date</td><td>{fd(c.date)}</td></tr>
              <tr><td className="muted">Written on</td><td>{c.accountName}</td></tr>
            </tbody></table>
            {c.check ? <p style={{ marginBottom: 0 }}>Check number <b>{c.check.number}</b>{c.check.status === 'voided' ? ' (void)' : ''}</p> : (
              <>
                <label className="f" style={{ marginTop: 10 }} htmlFor={`${fid}-n`}>Check number</label>
                <input id={`${fid}-n`} className="amt" inputMode="numeric" maxLength={8} autoFocus disabled={!c.canPrint} value={shown} onChange={(e) => setNumber(e.target.value)} />
                <p className="muted" style={{ marginBottom: 0 }}>{c.nextNumber === null
                  ? 'This account has not printed a check yet. Enter the number of the first check in your stock; the next checks count up from it.'
                  : 'The next check number on this account. You can raise it (a new box of checks), never lower it, so a number is never used twice.'}</p>
              </>
            )}
            <p className="muted" style={{ marginBottom: 0 }}>The bank's routing and account numbers are not printed: use pre-printed check stock, or have your bank print them.</p>
          </>
        )}
        <ModalActions>
          <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose}>Cancel</button><span className="spacer" />
          <button type="submit" form={fid} className="btn primary" disabled={!ready}>{printed ? 'Print again' : 'Print check'}</button>
        </ModalActions>
      </form>
    </Modal>
  );
}

// ================================================================== aging report

export function ApAgingView({ fmt }: { fmt: Fmt }) {
  const [asOf, setAsOf] = useState<string | undefined>(undefined);
  const a = useGet<ApAging>('/api/reports/ap-aging' + (asOf ? `?asOf=${asOf}` : ''));
  const cols: [keyof ApAging['totals'], string][] = [['current', 'Not yet due'], ['days1to30', '1–30 days late'], ['days31to60', '31–60'], ['days61to90', '61–90'], ['over90', 'Over 90']];
  return (
    <FitCard>
      <div className="row"><b>Payables aging</b><AccrualOnly why="It shows what is owed to vendors today." /><label className="muted">as of <DateInput aria-label="Aging as of date" value={asOf ?? a.data?.asOf ?? ''} onChange={(e) => setAsOf(e.target.value || undefined)} /></label>{asOf && <button className="btn" onClick={() => setAsOf(undefined)}>Today</button>}<span className="spacer" /><button data-icon="refresh" title="Refresh" aria-label="Refresh" className="btn" onClick={a.reload}>Refresh</button></div>
      <Err msg={a.error} />
      {a.data && (
        <div className="scrolltable">
          <SortTable style={{ marginTop: 8 }}>
            <thead><tr><th>Vendor</th>{cols.map(([, l]) => <th key={l} className="num">{l}</th>)}<th className="num">You owe</th><th className="num">Vendor credits</th><th className="num">Prepayments</th></tr></thead>
            <tbody>
              {a.data.vendors.map((v) => (
                <tr key={v.vendorId}><td>{v.vendorName}</td>{cols.map(([k]) => <td key={k} className="num">{fmt(v[k as keyof typeof v] as string)}</td>)}<td className="num"><b>{fmt(v.owed)}</b></td><td className="num">{fmt(v.vendorCreditCredit)}</td><td className="num">{fmt(v.prepayments)}</td></tr>))}
              <tr><td><b>Total</b></td>{cols.map(([k]) => <td key={k} className="num"><b>{fmt(a.data!.totals[k])}</b></td>)}<td className="num"><b>{fmt(a.data.totals.owed)}</b></td><td className="num"><b>{fmt(a.data.totals.vendorCreditCredit)}</b></td><td className="num"><b>{fmt(a.data.totals.prepayments)}</b></td></tr>
            </tbody>
          </SortTable>
          <div style={{ marginTop: 14 }}>
            <b>Proof that it ties to the books</b>
            <table style={{ marginTop: 6 }}><tbody>
              <tr><td>You owe vendors on bills</td><td className="num">{fmt(a.data.reconciliation.billsTotal)}</td></tr>
              <tr><td>Less vendor credits not yet used</td><td className="num">{fmt(a.data.reconciliation.vendorCreditCredit)}</td></tr>
              <tr><td>Accounts payable in the ledger</td><td className="num">{fmt(a.data.reconciliation.payablesLedger)} {a.data.reconciliation.payablesAgrees ? <span className="chip posted">agrees</span> : <span className="chip rev">does not agree</span>}</td></tr>
              <tr><td>Prepayments held by vendors</td><td className="num">{fmt(a.data.reconciliation.prepayments)}</td></tr>
              <tr><td>Vendor prepayments in the ledger</td><td className="num">{fmt(a.data.reconciliation.prepaymentsLedger)} {a.data.reconciliation.prepaymentsAgree ? <span className="chip posted">agrees</span> : <span className="chip rev">does not agree</span>}</td></tr>
            </tbody></table>
          {!asOf && <HandPostedPanel side="payable" fmt={fmt} onChanged={a.reload} />}
          </div>
        </div>
      )}
    </FitCard>
  );
}
