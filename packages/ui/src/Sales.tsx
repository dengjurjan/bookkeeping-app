// Sales screens. Rule: nothing here works out money. Totals, balances, suggested amounts and "can this be done?" all come
// from the engine, and a button is switched off whenever the engine says the action would be refused.
import { confirmBox } from './Confirm';
import { FitCard } from './FitCard.tsx';
import { ListBar, NoMatches, matches, useSearch } from './ListBar.tsx';
import { Fragment, useEffect, useMemo, useState } from 'react';
import {
  api, ApiFailure, openFile,
  type Account, type ApplyOptions, type Aging, type CheckResult, type CreditMemo, type Customer, type CustomerDetail, type DocPreview, type Invoice, type Issue,
  type Payment, type PaymentPreview, type Settings, type TaxRate,
} from './api.ts';
import { Notify, toast } from './Toast.tsx';
import { useCan } from './Auth.tsx';
import { Attachments } from './Productivity.tsx';
import { gridEnter, gridPaste, pastedNumber } from './grid.ts';

export type Go = (tab: string, params?: any) => void;
export type Fmt = (v: string) => string;
export const todayIso = () => new Date().toISOString().slice(0, 10);

export function useGet<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!path) { setData(null); return; }
    let live = true;
    api<T>('GET', path).then((d) => { if (live) { setData(d); setError(null); } }).catch((e) => { if (live) setError(e instanceof Error ? e.message : 'Failed to load'); });
    return () => { live = false; };
  }, [path, tick]);
  return { data, error, reload: () => setTick((t) => t + 1) };
}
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

export function Customers({ fmt, go, params, defaultTerms }: { fmt: Fmt; go: Go; params?: any; defaultTerms: number }) {
  const can = useCan()('sales.write');
  const [view, setView] = useState<string | null>(params?.customerId ?? (params?.create ? 'new' : null));
  const [showArchived, setShowArchived] = useState(false);
  const list = useGet<Customer[]>('/api/customers');
  const [q, setQ] = useSearch();
  if (view) return <CustomerView id={view} fmt={fmt} go={go} defaultTerms={defaultTerms} onBack={() => { setView(null); list.reload(); }} onOpen={(id) => setView(id)} />;
  const rows = (list.data ?? []).filter((c) => (showArchived || !c.archived) && matches(q, c.name, c.email, c.phone, `${c.termsDays} days`, fmt(c.owes), c.owes));
  return (
    <>
      <h1 className="sronly">Customers</h1>
      <ListBar query={q} onQuery={setQ} what="customers" tip="Who you sell to, what they owe, and any credit they hold with you."><label className="muted"><input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} /> Show archived</label></ListBar>
      <Err msg={list.error} />
      <FitCard>
        {rows.length === 0 ? (q.trim() ? <NoMatches query={q} /> : <span className="muted">No customers yet. Add your first one.</span>) : (
          <div className="scrolltable"><table>
            <thead><tr><th>Customer</th><th>Terms</th><th className="num">Owes</th><th className="num">Credit memos</th><th className="num">Unapplied payments</th><th /></tr></thead>
            <tbody>{rows.map((c) => (
              <tr key={c.id} className="click" onClick={() => setView(c.id)}>
                <td>{c.name}</td><td className="muted">{c.termsDays} days</td><td className="num">{fmt(c.owes)}</td>
                <td className="num">{fmt(c.creditMemoCredit)}</td><td className="num">{fmt(c.unappliedPayments)}</td>
                <td>{c.archived && <span className="chip draft">archived</span>}</td>
              </tr>))}
            </tbody>
          </table></div>
        )}
      </FitCard>
    </>
  );
}

function CustomerView({ id, fmt, go, defaultTerms, onBack, onOpen }: { id: string; fmt: Fmt; go: Go; defaultTerms: number; onBack: () => void; onOpen: (id: string) => void }) {
  const can = useCan()('sales.write');
  const isNew = id === 'new';
  const detail = useGet<CustomerDetail>(isNew ? null : `/api/customers/${id}`);
  const archiveCheck = useGet<{ ok: boolean; message?: string }>(isNew ? null : `/api/customers/${id}/archive-check`);
  const [form, setForm] = useState({ ...blankCustomer, termsDays: String(defaultTerms) }); // a new customer starts with the company's default terms
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const c = detail.data;
  useEffect(() => {
    if (c) setForm({ name: c.name, email: c.email, phone: c.phone, address: c.address, taxId: c.taxId, termsDays: String(c.termsDays), notes: c.notes });
  }, [c?.id, c?.name, c?.email, c?.phone, c?.address, c?.taxId, c?.termsDays, c?.notes]);
  const set = (k: keyof typeof blankCustomer, v: string) => { setForm({ ...form, [k]: v }); };
  const act = async (fn: () => Promise<unknown>, after?: () => void) => {
    setError(null); setIssues([]);
    try { await fn(); detail.reload(); archiveCheck.reload(); after?.(); } catch (e) { fail(e, setError, setIssues); }
  };
  const save = () => act(async () => {
    const body = { ...form, termsDays: Number(form.termsDays) };
    if (isNew) { const r = await api<Customer>('POST', '/api/customers', body); onOpen(r.id); } else { await api('PUT', `/api/customers/${id}`, body); toast('Customer saved.'); }
  });
  const f = (label: string, key: keyof typeof blankCustomer, node: React.ReactNode) => (
    <div><label className="f">{label}</label>{node}{issueAt(issues, key === 'taxId' ? 'taxId' : key) && <div className="fielderr">{issueAt(issues, key)}</div>}</div>
  );
  return (
    <>
      <div className="row"><h1>{isNew ? 'New customer' : c?.name ?? 'Customer'}</h1>{c?.archived && <span className="chip draft">archived</span>}<span className="spacer" /><button className="btn" onClick={onBack}>Back</button></div>
      <Err msg={error ?? detail.error} issues={issues} />
      <div className="card"><div className="grid2">
        {f('Name', 'name', <input style={{ width: '100%' }} value={form.name} disabled={!can} className={issueAt(issues, 'name') ? 'bad' : ''} onChange={(e) => set('name', e.target.value)} />)}
        {f('Payment terms (days)', 'termsDays', <input style={{ width: 100 }} inputMode="numeric" value={form.termsDays} disabled={!can} onChange={(e) => set('termsDays', e.target.value)} />)}
        {f('Email', 'email', <input style={{ width: '100%' }} value={form.email} disabled={!can} onChange={(e) => set('email', e.target.value)} />)}
        {f('Phone', 'phone', <input style={{ width: '100%' }} value={form.phone} disabled={!can} onChange={(e) => set('phone', e.target.value)} />)}
        {f('Address', 'address', <textarea rows={3} style={{ width: '100%', font: 'inherit' }} value={form.address} disabled={!can} onChange={(e) => set('address', e.target.value)} />)}
        {f('Tax ID', 'taxId', <input value={form.taxId} disabled={!can} onChange={(e) => set('taxId', e.target.value)} />)}
      </div>
        <div style={{ marginTop: 12 }}><label className="f">Notes</label><textarea rows={2} style={{ width: '100%', font: 'inherit' }} value={form.notes} disabled={!can} onChange={(e) => set('notes', e.target.value)} /></div>
        <div className="row" style={{ marginTop: 12 }}>
          <button className="btn primary" disabled={!can || !form.name.trim()} onClick={save}>{isNew ? 'Create customer' : 'Save changes'}</button>
          {c && !c.archived && <button className="btn" disabled={!can || archiveCheck.data?.ok === false} title={archiveCheck.data?.ok === false ? archiveCheck.data.message : ''} onClick={() => act(() => api('POST', `/api/customers/${id}/archive`))}>Archive</button>}
          {c?.archived && <button className="btn" disabled={!can} onClick={() => act(() => api('POST', `/api/customers/${id}/unarchive`))}>Restore</button>}
          {c && !c.hasDocuments && <button className="btn danger" disabled={!can} onClick={async () => { if (await confirmBox(`Delete ${c.name}?`)) void act(() => api('DELETE', `/api/customers/${id}`), onBack); }}>Delete</button>}
        </div>
        {c && !c.archived && archiveCheck.data?.ok === false && <p className="muted" style={{ marginBottom: 0 }}>Cannot archive yet: {archiveCheck.data.message}</p>}
      </div>
      {c && <Attachments kind="customer" id={id} />}
      {c && (
        <>
          <div className="row" style={{ marginBottom: 12 }}>
            <button className="btn primary" disabled={!can || c.archived} onClick={() => go('invoices', { newFor: id })}>New invoice</button>
            <button className="btn" disabled={!can || c.archived} onClick={() => go('payments', { newFor: id })}>Record payment</button>
            <button className="btn" disabled={!can || c.archived} onClick={() => go('creditmemos', { newFor: id })}>New credit memo</button>
          </div>
          <div className="card">
            <div className="row"><b>Owes</b><span className="spacer" /><b>{fmt(c.owes)}</b></div>
            {c.openInvoices.length === 0 ? <p className="muted" style={{ marginBottom: 0 }}>No open invoices.</p> : (
              <table style={{ marginTop: 6 }}><thead><tr><th>Invoice</th><th>Due</th><th>Status</th><th className="num">Balance</th></tr></thead><tbody>
                {c.openInvoices.map((i) => <tr key={i.id} className="click" onClick={() => go('invoices', { id: i.id })}><td>{i.label}</td><td>{i.dueDate}</td><td><Chip s={i.displayStatus} /></td><td className="num">{fmt(i.balance)}</td></tr>)}
              </tbody></table>
            )}
          </div>
          {(c.credits.payments.length > 0 || c.credits.creditMemos.length > 0) && (
            <div className="card"><b>Credit this customer holds</b>
              <table style={{ marginTop: 6 }}><tbody>
                {c.credits.payments.map((p) => <tr key={p.id} className="click" onClick={() => go('payments', { id: p.id })}><td>{p.label}</td><td className="muted">unapplied payment · {p.date}</td><td className="num">{fmt(p.remainder)}</td></tr>)}
                {c.credits.creditMemos.map((m) => <tr key={m.id} className="click" onClick={() => go('creditmemos', { id: m.id })}><td>{m.label}</td><td className="muted">credit memo · {m.date}</td><td className="num">{fmt(m.remainder)}</td></tr>)}
              </tbody></table>
            </div>
          )}
        </>
      )}
    </>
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
  const [filter, setFilter] = useState('all');
  const list = useGet<(Invoice | CreditMemo)[]>(`/api/${base}?status=${filter}`);
  const [q, setQ] = useSearch();
  const shown = (list.data ?? []).filter((d) => matches(q, d.label, d.customerName, d.date, (d as Invoice).dueDate, d.displayStatus, fmt(d.total), d.total));
  const filters = kind === 'invoice' ? ['all', 'draft', 'open', 'overdue', 'paid', 'voided'] : ['all', 'draft', 'available', 'used', 'voided'];
  if (view) return <DocView kind={kind} id={view} prefillCustomer={params?.newFor} fmt={fmt} go={go} accounts={accounts} settings={settings} onBack={() => { setView(null); list.reload(); }} onOpen={(id) => setView(id)} />;
  return (
    <>
      <h1 className="sronly">{kind === 'invoice' ? 'Invoices' : 'Credit memos'}</h1>
      <ListBar query={q} onQuery={setQ} what={kind === 'invoice' ? 'invoices' : 'credit memos'} tip={kind === 'invoice' ? 'Once posted, an invoice is locked. A mistake is fixed by voiding it and issuing a new one.' : 'A credit memo reduces what a customer owes. Apply it to an invoice or refund it.'} />
      <div className="row" style={{ marginBottom: 12 }}>{filters.map((f) => <button key={f} className={'btn' + (filter === f ? ' primary' : '')} onClick={() => setFilter(f)}>{f}</button>)}</div>
      <Err msg={list.error} />
      <FitCard>
        {shown.length === 0 ? (q.trim() ? <NoMatches query={q} /> : <span className="muted">Nothing here yet.</span>) : (
          <div className="scrolltable"><table>
            <thead><tr><th>No.</th><th>Customer</th><th>Date</th>{kind === 'invoice' && <th>Due</th>}<th>Status</th><th className="num">Total</th><th className="num">{kind === 'invoice' ? 'Balance' : 'Unused'}</th></tr></thead>
            <tbody>{shown.map((d) => (
              <tr key={d.id} className="click" onClick={() => setView(d.id)}>
                <td>{d.label}</td><td>{d.customerName}</td><td>{d.date}</td>{kind === 'invoice' && <td>{(d as Invoice).dueDate}</td>}
                <td><Chip s={d.displayStatus} />{kind === 'invoice' && (d as Invoice).daysOverdue > 0 && <span className="muted"> {(d as Invoice).daysOverdue}d late</span>}</td>
                <td className="num">{fmt(d.total)}</td><td className="num">{fmt(kind === 'invoice' ? (d as Invoice).balance : (d as CreditMemo).remainder)}</td>
              </tr>))}
            </tbody>
          </table></div>
        )}
      </FitCard>
    </>
  );
}

function DocView(p: { kind: Kind; id: string; prefillCustomer?: string; fmt: Fmt; go: Go; accounts: Account[]; settings: Settings; onBack: () => void; onOpen: (id: string) => void }) {
  const isNew = p.id === 'new';
  const doc = useGet<AnyDoc>(isNew ? null : `/api/${BASE[p.kind]}/${p.id}`);
  if (!isNew && doc.error) return <><div className="row"><button className="btn" onClick={p.onBack}>Back</button></div><Err msg={doc.error} /></>;
  if (!isNew && !doc.data) return <span className="muted">Loading…</span>;
  if (isNew || doc.data!.status === 'draft')
    return <DocEditor {...p} doc={isNew ? undefined : doc.data!} />;
  return <DocDetail {...p} doc={doc.data!} reload={doc.reload} />;
}

type EditLine = { description: string; quantity: string; unitPrice: string; revenueAccountId: string; taxRateId: string };

function DocEditor({ kind, doc, prefillCustomer, fmt, accounts, settings, onBack, onOpen }: {
  kind: Kind; doc?: AnyDoc; prefillCustomer?: string; fmt: Fmt; accounts: Account[]; settings: Settings; onBack: () => void; onOpen: (id: string) => void;
}) {
  const base = BASE[kind];
  const can = useCan()('sales.write');
  const customers = useGet<Customer[]>('/api/customers');
  const taxRates = useGet<TaxRate[]>('/api/tax-rates');
  const revenue = useMemo(() => accounts.filter((a) => a.type === 'revenue' && !a.archived), [accounts]);
  const blank = (): EditLine => ({ description: '', quantity: '1', unitPrice: '', revenueAccountId: revenue[0]?.id ?? '', taxRateId: '' });
  const [customerId, setCustomerId] = useState(doc?.customerId ?? prefillCustomer ?? '');
  const [date, setDate] = useState(doc?.date ?? todayIso());
  const [dueDate, setDueDate] = useState(kind === 'invoice' ? doc?.dueDate ?? '' : '');
  const [related, setRelated] = useState((kind === 'credit_memo' && doc?.relatedInvoiceId) || '');
  const [reference, setReference] = useState(doc?.reference ?? '');
  const [memo, setMemo] = useState(doc?.memo ?? '');
  const [lines, setLines] = useState<EditLine[]>(
    doc?.lines?.length ? doc.lines.map((l) => ({ description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, revenueAccountId: l.revenueAccountId, taxRateId: l.taxRateId ?? '' })) : [blank()],
  );
  const [preview, setPreview] = useState<DocPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [busy, setBusy] = useState(false);
  const customerInvoices = useGet<Invoice[]>(kind === 'credit_memo' && customerId ? `/api/invoices?customerId=${customerId}&status=all` : null);

  const body = useMemo(() => ({
    customerId, ...(kind === 'invoice' ? { issueDate: date, dueDate: dueDate || undefined, reference } : { date, relatedInvoiceId: related || null }), memo,
    lines: lines.map((l) => ({ description: l.description, quantity: l.quantity.trim() || '0', unitPrice: l.unitPrice.trim() || '0', revenueAccountId: l.revenueAccountId, taxRateId: l.taxRateId || null })),
  }), [customerId, date, dueDate, related, reference, memo, lines, kind]);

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
      });
      out[at] = l;
    });
    return out;
  });
  const postBlock = !customerId ? 'Choose a customer' : !preview ? 'Checking…' : !preview.valid ? 'Complete the form first' : preview.total === '0' ? 'The total must be more than zero' : null;
  const canSave = !!customerId && !!preview?.valid;
  const save = async (andPost: boolean) => {
    setBusy(true); setError(null); setIssues([]);
    try {
      const saved = doc ? await api<{ id: string }>('PUT', `/api/${base}/${doc.id}`, body) : await api<{ id: string }>('POST', `/api/${base}`, body);
      if (andPost) await api('POST', `/api/${base}/${saved.id}/post`);
      onOpen(saved.id);
    } catch (e) { fail(e, setError, setIssues); } finally { setBusy(false); }
  };
  const del = async () => { if (doc && await confirmBox('Delete this draft?')) { try { await api('DELETE', `/api/${base}/${doc.id}`); onBack(); } catch (e) { fail(e, setError, setIssues); } } };
  const merged = [...issues, ...(preview?.issues ?? [])];
  const inv = (customerInvoices.data ?? []).filter((i) => i.status === 'posted');

  return (
    <div onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !postBlock && can) { e.preventDefault(); void save(true); } }}>
      <div className="row"><h1>{doc ? `Edit draft ${NOUN[kind]}` : `New ${NOUN[kind]}`}</h1><span className="chip draft">draft</span><span className="spacer" /><button className="btn" onClick={onBack}>Back</button></div>
      <p className="sub">Ctrl or Cmd + Enter saves and posts. Every figure below is calculated by the engine.</p>
      <Err msg={error} issues={issues} />
      <div className="card"><div className="grid2">
        <div><label className="f">Customer</label>
          <select style={{ width: '100%' }} value={customerId} disabled={!can} onChange={(e) => { setCustomerId(e.target.value); setRelated(''); }} className={issueAt(merged, 'customerId') ? 'bad' : ''}>
            <option value="">Choose a customer…</option>
            {(customers.data ?? []).filter((c) => !c.archived || c.id === customerId).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>{issueAt(merged, 'customerId') && <div className="fielderr">{issueAt(merged, 'customerId')}</div>}</div>
        <div className="row" style={{ alignItems: 'flex-start' }}>
          <div><label className="f">{kind === 'invoice' ? 'Invoice date' : 'Date'}</label><input type="date" value={date} disabled={!can} onChange={(e) => setDate(e.target.value)} className={issueAt(merged, kind === 'invoice' ? 'issueDate' : 'date') ? 'bad' : ''} /></div>
          {kind === 'invoice' && <div><label className="f">Due date</label><input type="date" value={dueDate} disabled={!can} onChange={(e) => setDueDate(e.target.value)} />
            <div className="muted" style={{ fontSize: 11 }}>{dueDate ? '' : preview?.dueDate ? `Terms: due ${preview.dueDate}` : ''}</div></div>}
        </div>
        {kind === 'invoice' ? <div><label className="f">Reference (their PO number)</label><input value={reference} disabled={!can} onChange={(e) => setReference(e.target.value)} /></div>
          : <div><label className="f">Related invoice (optional)</label>
              <select value={related} disabled={!can || !customerId} onChange={(e) => setRelated(e.target.value)}><option value="">None</option>{inv.map((i) => <option key={i.id} value={i.id}>{i.label} · {fmt(i.total)}</option>)}</select></div>}
        <div><label className="f">Memo</label><input style={{ width: '100%' }} value={memo} disabled={!can} maxLength={500} onChange={(e) => setMemo(e.target.value)} /></div>
      </div></div>
      <div className="card">
        <table>
          <thead><tr><th>Description</th><th className="num">Qty</th><th className="num">Unit price</th><th>Revenue account</th><th>Tax</th><th className="num">Amount</th><th /></tr></thead>
          <tbody onKeyDown={(e) => { if (can) gridEnter(e, () => setLines((ls) => [...ls, blank()])); }} onPaste={(e) => { if (can) gridPaste(e, pasteLines); }}>{lines.map((l, i) => (
            <tr key={i}>
              <td><input style={{ width: '100%', minWidth: 140 }} value={l.description} disabled={!can} className={issueAt(merged, `lines.${i}.description`) ? 'bad' : ''} onChange={(e) => setLine(i, { description: e.target.value })} />
                {issueAt(merged, `lines.${i}.description`) && <div className="fielderr">{issueAt(merged, `lines.${i}.description`)}</div>}</td>
              <td className="num"><input className={'amt' + (issueAt(merged, `lines.${i}.quantity`) ? ' bad' : '')} style={{ width: 80 }} inputMode="decimal" value={l.quantity} disabled={!can} onChange={(e) => setLine(i, { quantity: e.target.value })} />
                {issueAt(merged, `lines.${i}.quantity`) && <div className="fielderr">{issueAt(merged, `lines.${i}.quantity`)}</div>}</td>
              <td className="num"><input className={'amt' + (issueAt(merged, `lines.${i}.unitPrice`) ? ' bad' : '')} style={{ width: 110 }} inputMode="decimal" value={l.unitPrice} disabled={!can} onChange={(e) => setLine(i, { unitPrice: e.target.value })} />
                {issueAt(merged, `lines.${i}.unitPrice`) && <div className="fielderr">{issueAt(merged, `lines.${i}.unitPrice`)}</div>}</td>
              <td><select value={l.revenueAccountId} disabled={!can} className={issueAt(merged, `lines.${i}.revenueAccountId`) ? 'bad' : ''} onChange={(e) => setLine(i, { revenueAccountId: e.target.value })}>
                <option value="">Choose…</option>{revenue.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}</select></td>
              <td><select value={l.taxRateId} disabled={!can} onChange={(e) => setLine(i, { taxRateId: e.target.value })}>
                <option value="">No tax</option>{(taxRates.data ?? []).filter((t) => !t.archived || t.id === l.taxRateId).map((t) => <option key={t.id} value={t.id}>{t.name} ({t.ratePercent}%)</option>)}</select></td>
              <td className="num">{preview?.valid ? fmt(preview.lines[i]?.amount ?? '0') : <span className="muted">—</span>}</td>
              <td>{can && lines.length > 1 && <button className="btn" aria-label="Remove line" onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}>×</button>}</td>
            </tr>))}
          </tbody>
        </table>
        {can && <div style={{ paddingTop: 10 }}><button className="btn" onClick={() => setLines((ls) => [...ls, blank()])}>Add line</button></div>}
        <div className="totals">
          {preview?.valid ? (<><span>Subtotal<b>{fmt(preview.subtotal!)}</b></span><span>Tax<b>{fmt(preview.taxTotal!)}</b></span><span>Total<b>{fmt(preview.total!)}</b></span></>)
            : <span className="muted">{customerId ? `Complete the lines to see totals${preview?.issues[0] ? ` — ${preview.issues[0].message}` : ''}` : 'Choose a customer to begin'}</span>}
        </div>
        <div className="muted" style={{ textAlign: 'right', fontSize: 12 }}>{settings.amountDecimals} decimal places · tax rounded {settings.taxRounding === 'line' ? 'per line' : 'once per document'}</div>
      </div>
      {doc && <Attachments kind={kind} id={doc.id} />}
      <div className="row">
        <button className="btn" disabled={busy || !can || !canSave} title={canSave ? '' : 'Complete the form first'} onClick={() => save(false)}>Save draft</button>
        <button className="btn primary" disabled={busy || !can || !!postBlock} title={postBlock ?? ''} onClick={() => save(true)}>Post {NOUN[kind]}</button>
        {doc && <button className="btn danger" disabled={busy || !can} onClick={del}>Delete draft</button>}
        {postBlock && <span className="muted">{postBlock}</span>}
      </div>
    </div>
  );
}

/** Void, with the engine saying up front whether it can be done on the chosen date. */
function VoidPanel({ base, id, label, onDone }: { base: string; id: string; label: string; onDone: () => void }) {
  const can = useCan()('sales.write');
  const [date, setDate] = useState(todayIso());
  const [reason, setReason] = useState('');
  const [check, setCheck] = useState<CheckResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const t = setTimeout(() => { api<CheckResult>('POST', `/api/${base}/${id}/void-check`, { date }).then(setCheck).catch(() => setCheck(null)); }, 150);
    return () => clearTimeout(t);
  }, [base, id, date]);
  const blocked = !check || !check.ok || reason.trim().length < 3;
  return (
    <div className="card"><b>Void {label}</b>
      <p className="muted" style={{ margin: '4px 0 10px' }}>Voiding keeps the record and its number and adds a mirror entry to the books. Use it to correct a mistake.</p>
      <Err msg={error} />
      <div className="row" style={{ alignItems: 'flex-end' }}>
        <div><label className="f">Void date</label><input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></div>
        <div><label className="f">Reason</label><input style={{ width: 260 }} value={reason} placeholder="At least 3 characters" onChange={(e) => setReason(e.target.value)} /></div>
        <button className="btn danger" disabled={!can || blocked} onClick={async () => { try { await api('POST', `/api/${base}/${id}/void`, { date, reason }); onDone(); } catch (e) { fail(e, setError); } }}>Void {label}</button>
      </div>
      {check && !check.ok && <div className="fielderr" style={{ marginTop: 8 }}>{check.message}</div>}
    </div>
  );
}

function ApplyPanel({ endpoint, onDone, title }: { endpoint: string; onDone: () => void; title: string }) {
  const can = useCan()('sales.write');
  const opts = useGet<ApplyOptions>(`${endpoint}/apply-options`);
  const [invoiceId, setInvoiceId] = useState('');
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(todayIso());
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const o = opts.data;
  if (!o || o.invoices.length === 0) return <div className="card"><b>{title}</b><p className="muted" style={{ marginBottom: 0 }}>{o ? 'This customer has no open invoices to apply it to.' : 'Loading…'}</p></div>;
  return (
    <div className="card"><b>{title}</b> <span className="muted">· {o.remainder} available</span>
      <Err msg={error} />
      <div className="row" style={{ alignItems: 'flex-end', marginTop: 8 }}>
        <div><label className="f">Invoice</label>
          <select value={invoiceId} onChange={(e) => { setInvoiceId(e.target.value); setAmount(o.invoices.find((i) => i.invoiceId === e.target.value)?.suggested ?? ''); }}>
            <option value="">Choose…</option>{o.invoices.map((i) => <option key={i.invoiceId} value={i.invoiceId}>{i.label} · owes {i.balance}</option>)}</select></div>
        <div><label className="f">Amount</label><input className={'amt' + (issueAt(issues, 'amount') ? ' bad' : '')} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />{issueAt(issues, 'amount') && <div className="fielderr">{issueAt(issues, 'amount')}</div>}</div>
        <div><label className="f">Date</label><input type="date" value={date} onChange={(e) => setDate(e.target.value)} />{issueAt(issues, 'date') && <div className="fielderr">{issueAt(issues, 'date')}</div>}</div>
        <button className="btn primary" disabled={!can || !invoiceId || !amount} onClick={async () => { setError(null); setIssues([]); try { await api('POST', `${endpoint}/apply`, { invoiceId, amount, date }); onDone(); } catch (e) { fail(e, setError, setIssues); } }}>Apply</button>
      </div>
    </div>
  );
}

function RefundPanel({ customerId, sourceKind, sourceId, remainder, accounts, settings, onDone }: {
  customerId: string; sourceKind: 'payment' | 'credit_memo'; sourceId: string; remainder: string; accounts: Account[]; settings: Settings; onDone: () => void;
}) {
  const can = useCan()('sales.write');
  const banks = accounts.filter((a) => a.type === 'asset' && !a.archived && a.id !== settings.receivablesAccountId);
  const [amount, setAmount] = useState(remainder);
  const [accountId, setAccountId] = useState(banks[0]?.id ?? '');
  const [method, setMethod] = useState('check');
  const [date, setDate] = useState(todayIso());
  const [reference, setReference] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  return (
    <div className="card"><b>Refund money to the customer</b> <span className="muted">· {remainder} available</span>
      <Err msg={error} />
      <div className="row" style={{ alignItems: 'flex-end', marginTop: 8 }}>
        <div><label className="f">Amount</label><input className={'amt' + (issueAt(issues, 'amount') ? ' bad' : '')} value={amount} inputMode="decimal" onChange={(e) => setAmount(e.target.value)} />{issueAt(issues, 'amount') && <div className="fielderr">{issueAt(issues, 'amount')}</div>}</div>
        <div><label className="f">Paid from</label><select value={accountId} onChange={(e) => setAccountId(e.target.value)}>{banks.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}</select></div>
        <div><label className="f">Method</label><select value={method} onChange={(e) => setMethod(e.target.value)}>{['cash', 'check', 'card', 'transfer', 'other'].map((m) => <option key={m}>{m}</option>)}</select></div>
        <div><label className="f">Date</label><input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></div>
        <div><label className="f">Reference</label><input value={reference} onChange={(e) => setReference(e.target.value)} /></div>
        <button className="btn primary" disabled={!can || !accountId || !amount} onClick={async () => { setError(null); setIssues([]); try { await api('POST', '/api/refunds', { customerId, date, sourceKind, sourceId, amount, accountId, method, reference }); onDone(); } catch (e) { fail(e, setError, setIssues); } }}>Refund</button>
      </div>
    </div>
  );
}

function DocDetail({ kind, doc, fmt, go, accounts, settings, onBack, reload }: {
  kind: Kind; doc: AnyDoc; fmt: Fmt; go: Go; accounts: Account[]; settings: Settings; onBack: () => void; reload: () => void;
}) {
  const can = useCan()('sales.write');
  const base = BASE[kind];
  const [error, setError] = useState<string | null>(null);
  const [wo, setWo] = useState<{ amount: string; date: string; reason: string } | null>(null);
  const [woIssues, setWoIssues] = useState<Issue[]>([]);
  const posted = doc.status === 'posted';
  const act = async (fn: () => Promise<unknown>) => { setError(null); try { await fn(); reload(); } catch (e) { fail(e, setError); } };
  return (
    <>
      <div className="row"><h1>{doc.label}</h1><Chip s={doc.displayStatus} /><span className="spacer" />
        {kind === 'invoice' && <button className="btn" onClick={() => openFile(`/api/invoices/${doc.id}/pdf`).catch((e) => fail(e, setError))}>PDF</button>}
        <button className="btn" onClick={onBack}>Back</button></div>
      <p className="sub"><a href="#customer" onClick={(e) => { e.preventDefault(); go('customers', { customerId: doc.customerId }); }}>{doc.customerName}</a> · {kind === 'invoice' ? `issued ${doc.issueDate}, due ${doc.dueDate}` : doc.date}{doc.reference ? ` · ref ${doc.reference}` : ''}</p>
      <Err msg={error} />
      {doc.status === 'voided' && <div className="banner warn">This {NOUN[kind]} was voided{doc.voidReason ? `: ${doc.voidReason}` : ''}. It stays on record and its number is not reused.</div>}
      {doc.memo && <div className="card" style={{ whiteSpace: 'pre-wrap' }}>{doc.memo}</div>}
      <div className="card">
        <table>
          <thead><tr><th>Description</th><th className="num">Qty</th><th className="num">Unit price</th><th>Account</th><th>Tax</th><th className="num">Amount</th></tr></thead>
          <tbody>{(doc.lines ?? []).map((l) => (
            <tr key={l.lineNo}><td>{l.description}</td><td className="num">{l.quantity}</td><td className="num">{fmt(l.unitPrice)}</td><td className="muted">{l.accountCode} · {l.accountName}</td>
              <td className="muted">{l.taxName ? `${l.taxName} (${l.taxPercent}%)` : ''}</td><td className="num">{fmt(l.net)}</td></tr>))}
          </tbody>
        </table>
        <div className="totals"><span>Subtotal<b>{fmt(doc.subtotal)}</b></span><span>Tax<b>{fmt(doc.taxTotal)}</b></span><span>Total<b>{fmt(doc.total)}</b></span></div>
        {kind === 'invoice' ? (
          <div className="totals"><span>Paid and credited<b>{fmt(doc.applied)}</b></span>{doc.writtenOff !== '0' && <span>Written off<b>{fmt(doc.writtenOff)}</b></span>}<span>Balance due<b>{fmt(doc.balance)}</b></span></div>
        ) : (
          <div className="totals"><span>Applied<b>{fmt(doc.applied)}</b></span><span>Refunded<b>{fmt(doc.refunded)}</b></span><span>Unused<b>{fmt(doc.remainder)}</b></span></div>
        )}
      </div>

      {(doc.applications ?? []).length > 0 && (
        <div className="card"><b>Applied</b>
          <table style={{ marginTop: 6 }}><tbody>{(doc.applications ?? []).map((a) => (
            <tr key={a.id}><td>{kind === 'invoice' ? a.sourceLabel : a.invoiceLabel}</td><td className="muted">{a.kind === 'payment' ? 'payment' : a.kind === 'deposit' ? 'unapplied payment' : 'credit memo'} · {a.date}</td>
              <td className="num">{fmt(a.amount)}</td><td>{!a.counted && <span className="chip rev">no longer counts</span>}</td>
              <td className="num">{a.canUnapply && <button className="btn" disabled={!can} onClick={() => { const reason = prompt('Why unapply this?'); if (reason) void act(() => api('POST', `/api/applications/${a.id}/unapply`, { reason })); }}>Unapply</button>}</td></tr>))}
          </tbody></table>
        </div>
      )}
      {kind === 'invoice' && (doc.writeOffs ?? []).length > 0 && (
        <div className="card"><b>Written off</b>
          <table style={{ marginTop: 6 }}><tbody>{(doc.writeOffs ?? []).map((w) => (
            <tr key={w.id}><td>{w.label}</td><td className="muted">{w.date} · {w.reason}</td><td className="num">{fmt(w.amount)}</td><td>{w.status === 'voided' && <span className="chip rev">voided</span>}</td>
              <td className="num">{w.status === 'posted' && <button className="btn" disabled={!can} onClick={() => { const reason = prompt('Why void this write-off?'); if (reason) void act(() => api('POST', `/api/write-offs/${w.id}/void`, { reason })); }}>Void</button>}</td></tr>))}
          </tbody></table>
        </div>
      )}
      {kind === 'credit_memo' && (doc.refunds ?? []).length > 0 && (
        <div className="card"><b>Refunded</b>
          <table style={{ marginTop: 6 }}><tbody>{(doc.refunds ?? []).map((r) => (
            <tr key={r.id}><td>{r.label}</td><td className="muted">{r.date} · {r.method}</td><td className="num">{fmt(r.amount)}</td><td>{r.status === 'voided' && <span className="chip rev">voided</span>}</td>
              <td className="num">{r.status === 'posted' && <button className="btn" disabled={!can} onClick={() => { const reason = prompt('Why void this refund?'); if (reason) void act(() => api('POST', `/api/refunds/${r.id}/void`, { reason })); }}>Void</button>}</td></tr>))}
          </tbody></table>
        </div>
      )}

      {posted && kind === 'invoice' && doc.balance !== '0' && (
        <div className="row" style={{ marginBottom: 12 }}>
          <button className="btn primary" disabled={!can} onClick={() => go('payments', { newFor: doc.customerId, invoiceId: doc.id, invoiceBalance: doc.balance })}>Record payment</button>
          <button className="btn" disabled={!can} onClick={() => setWo({ amount: doc.balance, date: todayIso(), reason: '' })}>Write off…</button>
        </div>
      )}
      {wo && (
        <div className="card"><b>Write off the uncollectible balance</b>
          <p className="muted" style={{ margin: '4px 0 10px' }}>This moves the amount to bad debt expense. Use it only when the customer will not pay.</p>
          <div className="row" style={{ alignItems: 'flex-end' }}>
            <div><label className="f">Amount</label><input className={'amt' + (issueAt(woIssues, 'amount') ? ' bad' : '')} value={wo.amount} onChange={(e) => setWo({ ...wo, amount: e.target.value })} />{issueAt(woIssues, 'amount') && <div className="fielderr">{issueAt(woIssues, 'amount')}</div>}</div>
            <div><label className="f">Date</label><input type="date" value={wo.date} onChange={(e) => setWo({ ...wo, date: e.target.value })} /></div>
            <div><label className="f">Reason</label><input style={{ width: 260 }} value={wo.reason} onChange={(e) => setWo({ ...wo, reason: e.target.value })} /></div>
            <button className="btn danger" disabled={!can || !wo.reason.trim()} onClick={async () => { setWoIssues([]); try { await api('POST', `/api/invoices/${doc.id}/write-off`, wo); setWo(null); reload(); } catch (e) { fail(e, setError, setWoIssues); } }}>Write off</button>
            <button className="btn cancel" onClick={() => setWo(null)}>Cancel</button>
          </div>
        </div>
      )}
      {posted && kind === 'credit_memo' && doc.remainder !== '0' && (
        <>
          <ApplyPanel endpoint={`/api/credit-memos/${doc.id}`} title="Apply to an invoice" onDone={reload} />
          <RefundPanel customerId={doc.customerId} sourceKind="credit_memo" sourceId={doc.id} remainder={doc.remainder} accounts={accounts} settings={settings} onDone={reload} />
        </>
      )}
      <Attachments kind={kind} id={doc.id} />
      {posted && can && <VoidPanel base={base} id={doc.id} label={NOUN[kind]} onDone={reload} />}
    </>
  );
}

// ================================================================== payments

export function Payments({ fmt, go, params, accounts, settings }: { fmt: Fmt; go: Go; params?: any; accounts: Account[]; settings: Settings }) {
  const can = useCan()('sales.write');
  const [view, setView] = useState<string | null>(params?.id ?? (params?.newFor || params?.create ? 'new' : null));
  const list = useGet<Payment[]>('/api/payments');
  const [q, setQ] = useSearch();
  const shown = (list.data ?? []).filter((p) => matches(q, p.label, p.customerName, p.date, p.method, p.status, fmt(p.amount), p.amount));
  if (view === 'new') return <PaymentForm fmt={fmt} accounts={accounts} settings={settings} prefill={params} onBack={() => { setView(null); list.reload(); }} onOpen={(id) => setView(id)} />;
  if (view) return <PaymentDetail id={view} fmt={fmt} go={go} accounts={accounts} settings={settings} onBack={() => { setView(null); list.reload(); }} />;
  return (
    <>
      <h1 className="sronly">Payments</h1>
      <ListBar query={q} onQuery={setQ} what="payments" tip="Money received from customers. Anything not applied to an invoice stays as credit on the customer's account." />
      <Err msg={list.error} />
      <FitCard>
        {shown.length === 0 ? (q.trim() ? <NoMatches query={q} /> : <span className="muted">No payments yet.</span>) : (
          <div className="scrolltable"><table>
            <thead><tr><th>No.</th><th>Customer</th><th>Date</th><th>Method</th><th>Status</th><th className="num">Amount</th><th className="num">Unapplied</th></tr></thead>
            <tbody>{shown.map((p) => (
              <tr key={p.id} className="click" onClick={() => setView(p.id)}><td>{p.label}</td><td>{p.customerName}</td><td>{p.date}</td><td className="muted">{p.method}</td>
                <td><Chip s={p.status} /></td><td className="num">{fmt(p.amount)}</td><td className="num">{fmt(p.remainder)}</td></tr>))}
            </tbody>
          </table></div>
        )}
      </FitCard>
    </>
  );
}

function PaymentForm({ fmt, accounts, settings, prefill, onBack, onOpen }: { fmt: Fmt; accounts: Account[]; settings: Settings; prefill?: any; onBack: () => void; onOpen: (id: string) => void }) {
  const can = useCan()('sales.write');
  const customers = useGet<Customer[]>('/api/customers');
  const banks = accounts.filter((a) => a.type === 'asset' && !a.archived && a.id !== settings.receivablesAccountId);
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
  const block = !customerId ? 'Choose a customer' : !preview ? 'Checking…' : !preview.valid ? (preview.issues[0]?.message ?? 'Complete the form first') : null;
  return (
    <>
      <div className="row"><h1>Record payment</h1><span className="spacer" /><button className="btn" onClick={onBack}>Back</button></div>
      <p className="sub">Tick off the invoices this payment covers. Whatever is left over stays as credit for the customer.</p>
      <Err msg={error} issues={issues} />
      <div className="card"><div className="grid2">
        <div><label className="f">Customer</label><select style={{ width: '100%' }} value={customerId} disabled={!can} onChange={(e) => { setCustomerId(e.target.value); setAlloc({}); }}>
          <option value="">Choose a customer…</option>{(customers.data ?? []).filter((c) => !c.archived).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></div>
        <div className="row" style={{ alignItems: 'flex-start' }}>
          <div><label className="f">Amount received</label><input className={'amt' + (issueAt(merged, 'amount') ? ' bad' : '')} inputMode="decimal" value={amount} disabled={!can} onChange={(e) => setAmount(e.target.value)} />{issueAt(merged, 'amount') && <div className="fielderr">{issueAt(merged, 'amount')}</div>}</div>
          <div><label className="f">Date</label><input type="date" value={date} disabled={!can} onChange={(e) => setDate(e.target.value)} className={issueAt(merged, 'date') ? 'bad' : ''} />{issueAt(merged, 'date') && <div className="fielderr">{issueAt(merged, 'date')}</div>}</div>
        </div>
        <div><label className="f">Deposited into</label><select value={accountId} disabled={!can} onChange={(e) => setAccountId(e.target.value)}>{banks.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}</select></div>
        <div className="row"><div><label className="f">Method</label><select value={method} disabled={!can} onChange={(e) => setMethod(e.target.value)}>{['cash', 'check', 'card', 'transfer', 'other'].map((m) => <option key={m}>{m}</option>)}</select></div>
          <div><label className="f">Reference (check number…)</label><input value={reference} disabled={!can} onChange={(e) => setReference(e.target.value)} /></div></div>
        <div><label className="f">Memo</label><input style={{ width: '100%' }} value={memo} disabled={!can} onChange={(e) => setMemo(e.target.value)} /></div>
      </div></div>
      {customerId && (
        <div className="card">
          <div className="row"><b>Apply to invoices</b><span className="spacer" />
            <button className="btn" disabled={!can || !amount} onClick={async () => { try { const r = await api<{ allocations: { invoiceId: string; amount: string }[] }>('POST', '/api/payments/suggest', { customerId, amount }); setAlloc(Object.fromEntries(r.allocations.map((a) => [a.invoiceId, a.amount]))); } catch (e) { fail(e, setError); } }}>Fill oldest first</button></div>
          {open.length === 0 ? <p className="muted" style={{ marginBottom: 0 }}>This customer has no open invoices. The payment will be kept as credit.</p> : (
            <table style={{ marginTop: 6 }}>
              <thead><tr><th>Invoice</th><th>Due</th><th className="num">Balance</th><th className="num">Apply</th></tr></thead>
              <tbody>{open.map((i) => (
                <tr key={i.id}><td>{i.label}</td><td className="muted">{i.dueDate}{i.daysOverdue > 0 ? ` · ${i.daysOverdue}d late` : ''}</td><td className="num">{fmt(i.balance)}</td>
                  <td className="num"><input className={'amt' + (issueAt(merged, `allocations.${allocIdx(i.id)}.amount`) ? ' bad' : '')} inputMode="decimal" value={alloc[i.id] ?? ''} disabled={!can} onChange={(e) => setAlloc({ ...alloc, [i.id]: e.target.value })} />
                    {issueAt(merged, `allocations.${allocIdx(i.id)}.amount`) && <div className="fielderr">{issueAt(merged, `allocations.${allocIdx(i.id)}.amount`)}</div>}</td></tr>))}
              </tbody>
            </table>
          )}
          <div className="totals">
            {preview?.allocated != null ? (<><span>Applied to invoices<b>{fmt(preview.allocated)}</b></span><span>Kept as credit<b>{fmt(preview.unapplied ?? '0')}</b></span></>) : <span className="muted">Enter an amount to see how it is split</span>}
          </div>
        </div>
      )}
      <div className="row">
        <button className="btn primary" disabled={busy || !can || !!block} title={block ?? ''} onClick={async () => { setBusy(true); setError(null); try { const p = await api<Payment>('POST', '/api/payments', body); onOpen(p.id); } catch (e) { fail(e, setError, setIssues); } finally { setBusy(false); } }}>Record payment</button>
        {block && <span className="muted">{block}</span>}
      </div>
    </>
  );
}

function PaymentDetail({ id, fmt, go, accounts, settings, onBack }: { id: string; fmt: Fmt; go: Go; accounts: Account[]; settings: Settings; onBack: () => void }) {
  const can = useCan()('sales.write');
  const pay = useGet<Payment>(`/api/payments/${id}`);
  const [error, setError] = useState<string | null>(null);
  const p = pay.data;
  if (!p) return <><div className="row"><button className="btn" onClick={onBack}>Back</button></div><Err msg={pay.error} /></>;
  const posted = p.status === 'posted';
  return (
    <>
      <div className="row"><h1>{p.label}</h1><Chip s={p.status} /><span className="spacer" /><button className="btn" onClick={onBack}>Back</button></div>
      <p className="sub"><a href="#c" onClick={(e) => { e.preventDefault(); go('customers', { customerId: p.customerId }); }}>{p.customerName}</a> · {p.date} · {p.method}{p.reference ? ` · ${p.reference}` : ''} · into {p.accountName}</p>
      <Err msg={error} />
      {p.status === 'voided' && <div className="banner warn">This payment was voided{p.voidReason ? `: ${p.voidReason}` : ''}. It stays on record and the invoices it paid are open again.</div>}
      <div className="card">
        <div className="totals" style={{ justifyContent: 'flex-start' }}><span>Received<b>{fmt(p.amount)}</b></span><span>Applied<b>{fmt(p.applied)}</b></span><span>Refunded<b>{fmt(p.refunded)}</b></span><span>Unapplied credit<b>{fmt(p.remainder)}</b></span></div>
        {p.memo && <p style={{ whiteSpace: 'pre-wrap' }}>{p.memo}</p>}
      </div>
      {(p.applications ?? []).length > 0 && (
        <div className="card"><b>Applied to</b>
          <table style={{ marginTop: 6 }}><tbody>{(p.applications ?? []).map((a) => (
            <tr key={a.id} className="click"><td onClick={() => go('invoices', { id: a.invoiceId })}>{a.invoiceLabel}</td><td className="muted">{a.kind === 'payment' ? 'when recorded' : 'applied later'} · {a.date}</td>
              <td className="num">{fmt(a.amount)}</td><td>{!a.counted && <span className="chip rev">no longer counts</span>}</td>
              <td className="num">{a.canUnapply && <button className="btn" disabled={!can} onClick={async () => { const reason = prompt('Why unapply this?'); if (reason) { try { await api('POST', `/api/applications/${a.id}/unapply`, { reason }); pay.reload(); } catch (e) { fail(e, setError); } } }}>Unapply</button>}</td></tr>))}
          </tbody></table>
        </div>
      )}
      {(p.refunds ?? []).length > 0 && (
        <div className="card"><b>Refunded</b>
          <table style={{ marginTop: 6 }}><tbody>{(p.refunds ?? []).map((r) => (
            <tr key={r.id}><td>{r.label}</td><td className="muted">{r.date} · {r.method}</td><td className="num">{fmt(r.amount)}</td><td>{r.status === 'voided' && <span className="chip rev">voided</span>}</td>
              <td className="num">{r.status === 'posted' && <button className="btn" disabled={!can} onClick={async () => { const reason = prompt('Why void this refund?'); if (reason) { try { await api('POST', `/api/refunds/${r.id}/void`, { reason }); pay.reload(); } catch (e) { fail(e, setError); } } }}>Void</button>}</td></tr>))}
          </tbody></table>
        </div>
      )}
      {posted && p.remainder !== '0' && (
        <>
          <ApplyPanel endpoint={`/api/payments/${p.id}`} title="Apply the unapplied balance to an invoice" onDone={pay.reload} />
          <RefundPanel customerId={p.customerId} sourceKind="payment" sourceId={p.id} remainder={p.remainder} accounts={accounts} settings={settings} onDone={pay.reload} />
        </>
      )}
      <Attachments kind="payment" id={p.id} />
      {posted && can && <VoidPanel base="payments" id={p.id} label="payment" onDone={pay.reload} />}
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
      <table>
        <thead><tr><th>Name</th><th className="num">Rate</th><th>Tax you owe is kept in</th><th /></tr></thead>
        <tbody>{(list.data ?? []).map((t) => (
          <tr key={t.id}>
            {editing?.id === t.id ? (<>
              <td><input value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} /></td>
              <td className="num"><input className="amt" style={{ width: 80 }} disabled={editing.used} value={editing.ratePercent} onChange={(e) => setEditing({ ...editing, ratePercent: e.target.value })} />%</td>
              <td><select disabled={editing.used} value={editing.accountId} onChange={(e) => setEditing({ ...editing, accountId: e.target.value })}>{liabilities.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}</select></td>
              <td className="num"><button className="btn primary" onClick={() => run(() => api('PUT', `/api/tax-rates/${t.id}`, { name: editing.name, ratePercent: editing.ratePercent, accountId: editing.accountId }))}>Save</button> <button className="btn cancel" onClick={() => setEditing(null)}>Cancel</button></td>
            </>) : (<>
              <td>{t.name} {t.archived && <span className="chip draft">archived</span>}</td><td className="num">{t.ratePercent}%</td><td className="muted">{t.accountCode} · {t.accountName}</td>
              <td className="num">
                <button className="btn" disabled={!can} onClick={() => setEditing({ id: t.id, name: t.name, ratePercent: t.ratePercent, accountId: t.accountId, used: t.used })}>Edit</button>{' '}
                <button className="btn" disabled={!can} onClick={() => run(() => api('POST', `/api/tax-rates/${t.id}/${t.archived ? 'unarchive' : 'archive'}`))}>{t.archived ? 'Restore' : 'Archive'}</button>{' '}
                {!t.used && <button className="btn danger" disabled={!can} onClick={async () => { if (await confirmBox(`Delete ${t.name}?`)) void run(() => api('DELETE', `/api/tax-rates/${t.id}`)); }}>Delete</button>}
              </td></>)}
          </tr>))}
        </tbody>
      </table>
      {can && (
        <div className="row" style={{ marginTop: 12, alignItems: 'flex-start' }}>
          <div><label className="f">Name</label><input value={form.name} className={issueAt(issues, 'name') ? 'bad' : ''} onChange={(e) => setForm({ ...form, name: e.target.value })} /></div>
          <div><label className="f">Rate (%)</label><input className={'amt' + (issueAt(issues, 'ratePercent') ? ' bad' : '')} style={{ width: 90 }} inputMode="decimal" value={form.ratePercent} onChange={(e) => setForm({ ...form, ratePercent: e.target.value })} />{issueAt(issues, 'ratePercent') && <div className="fielderr">{issueAt(issues, 'ratePercent')}</div>}</div>
          <div><label className="f">Tax is kept in</label><select value={form.accountId} onChange={(e) => setForm({ ...form, accountId: e.target.value })}>{liabilities.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}</select></div>
          <div style={{ paddingTop: 18 }}><button className="btn primary" disabled={!form.name.trim() || !form.ratePercent.trim()} onClick={async () => { if (await run(() => api('POST', '/api/tax-rates', form))) setForm({ ...form, name: '', ratePercent: '' }); }}>Add rate</button></div>
        </div>
      )}
    </div>
  );
}

// ================================================================== aging report

export function AgingView({ fmt }: { fmt: Fmt }) {
  const a = useGet<Aging>('/api/reports/ar-aging');
  const cols: [keyof Aging['totals'], string][] = [['current', 'Not yet due'], ['days1to30', '1–30 days late'], ['days31to60', '31–60'], ['days61to90', '61–90'], ['over90', 'Over 90']];
  return (
    <FitCard>
      <div className="row"><b>Receivables aging</b><span className="muted">as of {a.data?.asOf ?? 'today'}</span><span className="spacer" /><button className="btn" onClick={a.reload}>Refresh</button></div>
      <Err msg={a.error} />
      {a.data && (
        <div className="scrolltable">
          <table style={{ marginTop: 8 }}>
            <thead><tr><th>Customer</th>{cols.map(([, l]) => <th key={l} className="num">{l}</th>)}<th className="num">Owes</th><th className="num">Credit memos</th><th className="num">Unapplied payments</th></tr></thead>
            <tbody>
              {a.data.customers.map((c) => (
                <tr key={c.customerId}><td>{c.customerName}</td>{cols.map(([k]) => <td key={k} className="num">{fmt(c[k as keyof typeof c] as string)}</td>)}<td className="num"><b>{fmt(c.owed)}</b></td><td className="num">{fmt(c.creditMemoCredit)}</td><td className="num">{fmt(c.unappliedPayments)}</td></tr>))}
              <tr><td><b>Total</b></td>{cols.map(([k]) => <td key={k} className="num"><b>{fmt(a.data!.totals[k])}</b></td>)}<td className="num"><b>{fmt(a.data.totals.owed)}</b></td><td className="num"><b>{fmt(a.data.totals.creditMemoCredit)}</b></td><td className="num"><b>{fmt(a.data.totals.unappliedPayments)}</b></td></tr>
            </tbody>
          </table>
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
        </div>
      )}
    </FitCard>
  );
}
void Fragment;
