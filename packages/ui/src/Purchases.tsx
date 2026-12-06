// Purchase screens. Rule: nothing here works out money. Totals, balances, suggested amounts and "can this be done?" all come
// from the engine, and a button is switched off whenever the engine says the action would be refused.
import { confirmBox } from './Confirm';
import { FitCard } from './FitCard.tsx';
import { ListBar, NoMatches, matches, useSearch } from './ListBar.tsx';
import { useEffect, useMemo, useState } from 'react';
import {
  api,
  type Account, type ApAging, type Bill, type BillPayment, type BillPaymentPreview, type CheckResult, type Issue, type PurchaseApplyOptions,
  type PurchasePreview, type Settings, type Vendor, type VendorCredit, type VendorDetail,
} from './api.ts';
import { toast } from './Toast.tsx';
import { useCan } from './Auth.tsx';
import { Attachments } from './Productivity.tsx';
import { gridEnter, gridPaste, pastedNumber } from './grid.ts';
import { Chip, Err, fail, issueAt, todayIso, useGet, type Fmt, type Go } from './Sales.tsx';

// ================================================================== vendors

const blankVendor = { name: '', email: '', phone: '', address: '', taxId: '', termsDays: '30', notes: '' };

export function Vendors({ fmt, go, params, defaultTerms }: { fmt: Fmt; go: Go; params?: any; defaultTerms: number }) {
  const can = useCan()('sales.write');
  const [view, setView] = useState<string | null>(params?.vendorId ?? (params?.create ? 'new' : null));
  const [showArchived, setShowArchived] = useState(false);
  const list = useGet<Vendor[]>('/api/vendors');
  const [q, setQ] = useSearch();
  if (view) return <VendorView id={view} fmt={fmt} go={go} defaultTerms={defaultTerms} onBack={() => { setView(null); list.reload(); }} onOpen={(id) => setView(id)} />;
  const rows = (list.data ?? []).filter((v) => (showArchived || !v.archived) && matches(q, v.name, v.email, v.phone, `${v.termsDays} days`, fmt(v.owed), v.owed));
  return (
    <>
      <h1 className="sronly">Vendors</h1>
      <ListBar query={q} onQuery={setQ} what="vendors" tip="Who you buy from, what you owe them, and any credit they hold for you."><label className="muted"><input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} /> Show archived</label></ListBar>
      <Err msg={list.error} />
      <FitCard>
        {rows.length === 0 ? (q.trim() ? <NoMatches query={q} /> : <span className="muted">No vendors yet. Add your first one.</span>) : (
          <div className="scrolltable"><table>
            <thead><tr><th>Vendor</th><th>Terms</th><th className="num">You owe</th><th className="num">Vendor credits</th><th className="num">Prepayments</th><th /></tr></thead>
            <tbody>{rows.map((v) => (
              <tr key={v.id} className="click" onClick={() => setView(v.id)}>
                <td>{v.name}</td><td className="muted">{v.termsDays} days</td><td className="num">{fmt(v.owed)}</td>
                <td className="num">{fmt(v.vendorCreditCredit)}</td><td className="num">{fmt(v.prepayments)}</td>
                <td>{v.archived && <span className="chip draft">archived</span>}</td>
              </tr>))}
            </tbody>
          </table></div>
        )}
      </FitCard>
    </>
  );
}

function VendorView({ id, fmt, go, defaultTerms, onBack, onOpen }: { id: string; fmt: Fmt; go: Go; defaultTerms: number; onBack: () => void; onOpen: (id: string) => void }) {
  const can = useCan()('sales.write');
  const isNew = id === 'new';
  const detail = useGet<VendorDetail>(isNew ? null : `/api/vendors/${id}`);
  const archiveCheck = useGet<{ ok: boolean; message?: string }>(isNew ? null : `/api/vendors/${id}/archive-check`);
  const [form, setForm] = useState({ ...blankVendor, termsDays: String(defaultTerms) }); // a new vendor starts with the company's default terms
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const v = detail.data;
  useEffect(() => {
    if (v) setForm({ name: v.name, email: v.email, phone: v.phone, address: v.address, taxId: v.taxId, termsDays: String(v.termsDays), notes: v.notes });
  }, [v?.id, v?.name, v?.email, v?.phone, v?.address, v?.taxId, v?.termsDays, v?.notes]);
  const set = (k: keyof typeof blankVendor, val: string) => { setForm({ ...form, [k]: val }); };
  const act = async (fn: () => Promise<unknown>, after?: () => void) => {
    setError(null); setIssues([]);
    try { await fn(); detail.reload(); archiveCheck.reload(); after?.(); } catch (e) { fail(e, setError, setIssues); }
  };
  const save = () => act(async () => {
    const body = { ...form, termsDays: Number(form.termsDays) };
    if (isNew) { const r = await api<Vendor>('POST', '/api/vendors', body); onOpen(r.id); } else { await api('PUT', `/api/vendors/${id}`, body); toast('Vendor saved.'); }
  });
  const f = (label: string, key: keyof typeof blankVendor, node: React.ReactNode) => (
    <div><label className="f">{label}</label>{node}{issueAt(issues, key) && <div className="fielderr">{issueAt(issues, key)}</div>}</div>
  );
  return (
    <>
      <div className="row"><h1>{isNew ? 'New vendor' : v?.name ?? 'Vendor'}</h1>{v?.archived && <span className="chip draft">archived</span>}<span className="spacer" /><button className="btn" onClick={onBack}>Back</button></div>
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
          <button className="btn primary" disabled={!can || !form.name.trim()} onClick={save}>{isNew ? 'Create vendor' : 'Save changes'}</button>
          {v && !v.archived && <button className="btn" disabled={!can || archiveCheck.data?.ok === false} title={archiveCheck.data?.ok === false ? archiveCheck.data.message : ''} onClick={() => act(() => api('POST', `/api/vendors/${id}/archive`))}>Archive</button>}
          {v?.archived && <button className="btn" disabled={!can} onClick={() => act(() => api('POST', `/api/vendors/${id}/unarchive`))}>Restore</button>}
          {v && !v.hasDocuments && <button className="btn danger" disabled={!can} onClick={async () => { if (await confirmBox(`Delete ${v.name}?`)) void act(() => api('DELETE', `/api/vendors/${id}`), onBack); }}>Delete</button>}
        </div>
        {v && !v.archived && archiveCheck.data?.ok === false && <p className="muted" style={{ marginBottom: 0 }}>Cannot archive yet: {archiveCheck.data.message}</p>}
      </div>
      {v && <Attachments kind="vendor" id={id} />}
      {v && (
        <>
          <div className="row" style={{ marginBottom: 12 }}>
            <button className="btn primary" disabled={!can || v.archived} onClick={() => go('bills', { newFor: id })}>New bill</button>
            <button className="btn" disabled={!can || v.archived} onClick={() => go('billpayments', { newFor: id })}>Pay vendor</button>
            <button className="btn" disabled={!can || v.archived} onClick={() => go('vendorcredits', { newFor: id })}>New vendor credit</button>
          </div>
          <div className="card">
            <div className="row"><b>You owe</b><span className="spacer" /><b>{fmt(v.owed)}</b></div>
            {v.openBills.length === 0 ? <p className="muted" style={{ marginBottom: 0 }}>No open bills.</p> : (
              <table style={{ marginTop: 6 }}><thead><tr><th>Bill</th><th>Their number</th><th>Due</th><th>Status</th><th className="num">Balance</th></tr></thead><tbody>
                {v.openBills.map((b) => <tr key={b.id} className="click" onClick={() => go('bills', { id: b.id })}><td>{b.label}</td><td className="muted">{b.vendorRef}</td><td>{b.dueDate}</td><td><Chip s={b.displayStatus} /></td><td className="num">{fmt(b.balance)}</td></tr>)}
              </tbody></table>
            )}
          </div>
          {(v.credits.prepayments.length > 0 || v.credits.vendorCredits.length > 0) && (
            <div className="card"><b>Credit this vendor holds for you</b>
              <table style={{ marginTop: 6 }}><tbody>
                {v.credits.prepayments.map((p) => <tr key={p.id} className="click" onClick={() => go('billpayments', { id: p.id })}><td>{p.label}</td><td className="muted">prepayment · {p.date}</td><td className="num">{fmt(p.remainder)}</td></tr>)}
                {v.credits.vendorCredits.map((c) => <tr key={c.id} className="click" onClick={() => go('vendorcredits', { id: c.id })}><td>{c.label}</td><td className="muted">vendor credit · {c.date}</td><td className="num">{fmt(c.remainder)}</td></tr>)}
              </tbody></table>
            </div>
          )}
        </>
      )}
    </>
  );
}

// ================================================================== bills and vendor credits

type AnyDoc = Omit<Bill, 'kind'> & Omit<VendorCredit, 'kind'> & { kind: 'bill' | 'vendor_credit' };
type Kind = 'bill' | 'vendor_credit';
const BASE = { bill: 'bills', vendor_credit: 'vendor-credits' } as const;
const NOUN = { bill: 'bill', vendor_credit: 'vendor credit' } as const;

export function PurchaseDocuments({ kind, fmt, go, params, accounts, settings }: { kind: Kind; fmt: Fmt; go: Go; params?: any; accounts: Account[]; settings: Settings }) {
  const can = useCan()('sales.write');
  const base = BASE[kind];
  const [view, setView] = useState<string | null>(params?.id ?? (params?.newFor || params?.create ? 'new' : null));
  const [filter, setFilter] = useState('all');
  const list = useGet<(Bill | VendorCredit)[]>(`/api/${base}?status=${filter}`);
  const [q, setQ] = useSearch();
  const shown = (list.data ?? []).filter((d) => matches(q, d.label, d.vendorName, d.vendorRef, d.date, (d as Bill).dueDate, d.displayStatus, fmt(d.total), d.total));
  const filters = kind === 'bill' ? ['all', 'draft', 'open', 'overdue', 'paid', 'voided'] : ['all', 'draft', 'available', 'used', 'voided'];
  if (view) return <DocView kind={kind} id={view} prefillVendor={params?.newFor} fmt={fmt} go={go} accounts={accounts} settings={settings} onBack={() => { setView(null); list.reload(); }} onOpen={(id) => setView(id)} />;
  return (
    <>
      <h1 className="sronly">{kind === 'bill' ? 'Bills' : 'Vendor credits'}</h1>
      <ListBar query={q} onQuery={setQ} what={kind === 'bill' ? 'bills' : 'vendor credits'} tip={kind === 'bill' ? 'Once posted, a bill is locked. A mistake is fixed by voiding it and entering a new one.' : 'A vendor credit reduces what you owe a vendor. Apply it to a bill or take a refund.'} />
      <div className="row" style={{ marginBottom: 12 }}>{filters.map((f) => <button key={f} className={'btn' + (filter === f ? ' primary' : '')} onClick={() => setFilter(f)}>{f}</button>)}</div>
      <Err msg={list.error} />
      <FitCard>
        {shown.length === 0 ? (q.trim() ? <NoMatches query={q} /> : <span className="muted">Nothing here yet.</span>) : (
          <div className="scrolltable"><table>
            <thead><tr><th>No.</th><th>Vendor</th><th>Their number</th><th>Date</th>{kind === 'bill' && <th>Due</th>}<th>Status</th><th className="num">Total</th><th className="num">{kind === 'bill' ? 'Balance' : 'Unused'}</th></tr></thead>
            <tbody>{shown.map((d) => (
              <tr key={d.id} className="click" onClick={() => setView(d.id)}>
                <td>{d.label}</td><td>{d.vendorName}</td><td className="muted">{d.vendorRef}</td><td>{d.date}</td>{kind === 'bill' && <td>{(d as Bill).dueDate}</td>}
                <td><Chip s={d.displayStatus} />{kind === 'bill' && (d as Bill).daysOverdue > 0 && <span className="muted"> {(d as Bill).daysOverdue}d late</span>}</td>
                <td className="num">{fmt(d.total)}</td><td className="num">{fmt(kind === 'bill' ? (d as Bill).balance : (d as VendorCredit).remainder)}</td>
              </tr>))}
            </tbody>
          </table></div>
        )}
      </FitCard>
    </>
  );
}

function DocView(p: { kind: Kind; id: string; prefillVendor?: string; fmt: Fmt; go: Go; accounts: Account[]; settings: Settings; onBack: () => void; onOpen: (id: string) => void }) {
  const isNew = p.id === 'new';
  const doc = useGet<AnyDoc>(isNew ? null : `/api/${BASE[p.kind]}/${p.id}`);
  if (!isNew && doc.error) return <><div className="row"><button className="btn" onClick={p.onBack}>Back</button></div><Err msg={doc.error} /></>;
  if (!isNew && !doc.data) return <span className="muted">Loading…</span>;
  if (isNew || doc.data!.status === 'draft') return <DocEditor {...p} doc={isNew ? undefined : doc.data!} />;
  return <DocDetail {...p} doc={doc.data!} reload={doc.reload} />;
}

type EditLine = { description: string; quantity: string; unitPrice: string; accountId: string };

function DocEditor({ kind, doc, prefillVendor, fmt, accounts, settings, onBack, onOpen }: {
  kind: Kind; doc?: AnyDoc; prefillVendor?: string; fmt: Fmt; accounts: Account[]; settings: Settings; onBack: () => void; onOpen: (id: string) => void;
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
  const postedBills = (vendorBills.data ?? []).filter((b) => b.status === 'posted');

  return (
    <div onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !postBlock && can) { e.preventDefault(); void save(true); } }}>
      <div className="row"><h1>{doc ? `Edit draft ${NOUN[kind]}` : `New ${NOUN[kind]}`}</h1><span className="chip draft">draft</span><span className="spacer" /><button className="btn" onClick={onBack}>Back</button></div>
      <p className="sub">Ctrl or Cmd + Enter saves and posts. Every figure below is calculated by the engine. Enter the amounts exactly as the vendor charged them, tax included.</p>
      <Err msg={error} issues={issues} />
      <div className="card"><div className="grid2">
        <div><label className="f">Vendor</label>
          <select style={{ width: '100%' }} value={vendorId} disabled={!can} onChange={(e) => { setVendorId(e.target.value); setRelated(''); }} className={issueAt(merged, 'vendorId') ? 'bad' : ''}>
            <option value="">Choose a vendor…</option>
            {(vendors.data ?? []).filter((v) => !v.archived || v.id === vendorId).map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>{issueAt(merged, 'vendorId') && <div className="fielderr">{issueAt(merged, 'vendorId')}</div>}</div>
        <div className="row" style={{ alignItems: 'flex-start' }}>
          <div><label className="f">{kind === 'bill' ? 'Bill date' : 'Date'}</label><input type="date" value={date} disabled={!can} onChange={(e) => setDate(e.target.value)} className={issueAt(merged, kind === 'bill' ? 'billDate' : 'date') ? 'bad' : ''} /></div>
          {kind === 'bill' && <div><label className="f">Due date</label><input type="date" value={dueDate} disabled={!can} onChange={(e) => setDueDate(e.target.value)} className={issueAt(merged, 'dueDate') ? 'bad' : ''} />
            <div className="muted" style={{ fontSize: 11 }}>{dueDate ? '' : preview?.dueDate ? `Terms: due ${preview.dueDate}` : ''}</div>
            {issueAt(merged, 'dueDate') && <div className="fielderr">{issueAt(merged, 'dueDate')}</div>}</div>}
        </div>
        <div><label className="f">Vendor's own number</label><input value={vendorRef} disabled={!can} className={issueAt(merged, 'vendorRef') ? 'bad' : ''} onChange={(e) => setVendorRef(e.target.value)} />
          {issueAt(merged, 'vendorRef') && <div className="fielderr">{issueAt(merged, 'vendorRef')}</div>}</div>
        {kind === 'vendor_credit' && <div><label className="f">Related bill (optional)</label>
          <select value={related} disabled={!can || !vendorId} onChange={(e) => setRelated(e.target.value)}><option value="">None</option>{postedBills.map((b) => <option key={b.id} value={b.id}>{b.label} · {fmt(b.total)}</option>)}</select></div>}
        <div><label className="f">Memo</label><input style={{ width: '100%' }} value={memo} disabled={!can} maxLength={500} onChange={(e) => setMemo(e.target.value)} /></div>
      </div></div>
      <div className="card">
        <table>
          <thead><tr><th>Description</th><th className="num">Qty</th><th className="num">Unit price</th><th>Charged to</th><th className="num">Amount</th><th /></tr></thead>
          <tbody onKeyDown={(e) => { if (can) gridEnter(e, () => setLines((ls) => [...ls, blank()])); }} onPaste={(e) => { if (can) gridPaste(e, pasteLines); }}>{lines.map((l, i) => (
            <tr key={i}>
              <td><input style={{ width: '100%', minWidth: 140 }} value={l.description} disabled={!can} className={issueAt(merged, `lines.${i}.description`) ? 'bad' : ''} onChange={(e) => setLine(i, { description: e.target.value })} />
                {issueAt(merged, `lines.${i}.description`) && <div className="fielderr">{issueAt(merged, `lines.${i}.description`)}</div>}</td>
              <td className="num"><input className={'amt' + (issueAt(merged, `lines.${i}.quantity`) ? ' bad' : '')} style={{ width: 80 }} inputMode="decimal" value={l.quantity} disabled={!can} onChange={(e) => setLine(i, { quantity: e.target.value })} />
                {issueAt(merged, `lines.${i}.quantity`) && <div className="fielderr">{issueAt(merged, `lines.${i}.quantity`)}</div>}</td>
              <td className="num"><input className={'amt' + (issueAt(merged, `lines.${i}.unitPrice`) ? ' bad' : '')} style={{ width: 110 }} inputMode="decimal" value={l.unitPrice} disabled={!can} onChange={(e) => setLine(i, { unitPrice: e.target.value })} />
                {issueAt(merged, `lines.${i}.unitPrice`) && <div className="fielderr">{issueAt(merged, `lines.${i}.unitPrice`)}</div>}</td>
              <td><select value={l.accountId} disabled={!can} className={issueAt(merged, `lines.${i}.accountId`) ? 'bad' : ''} onChange={(e) => setLine(i, { accountId: e.target.value })}>
                <option value="">Choose…</option>{charge.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}</select>
                {issueAt(merged, `lines.${i}.accountId`) && <div className="fielderr">{issueAt(merged, `lines.${i}.accountId`)}</div>}</td>
              <td className="num">{preview?.valid || preview?.lines?.length ? fmt(preview.lines[i]?.amount ?? '0') : <span className="muted">—</span>}</td>
              <td>{can && lines.length > 1 && <button className="btn" aria-label="Remove line" onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}>×</button>}</td>
            </tr>))}
          </tbody>
        </table>
        {can && <div style={{ paddingTop: 10 }}><button className="btn" onClick={() => setLines((ls) => [...ls, blank()])}>Add line</button></div>}
        <div className="totals">
          {preview?.total != null ? <span>Total<b>{fmt(preview.total)}</b></span>
            : <span className="muted">{vendorId ? `Complete the lines to see the total${preview?.issues[0] ? ` — ${preview.issues[0].message}` : ''}` : 'Choose a vendor to begin'}</span>}
        </div>
        <div className="muted" style={{ textAlign: 'right', fontSize: 12 }}>{settings.amountDecimals} decimal places</div>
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
  const opts = useGet<PurchaseApplyOptions>(`${endpoint}/apply-options`);
  const [billId, setBillId] = useState('');
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(todayIso());
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const o = opts.data;
  if (!o || o.bills.length === 0) return <div className="card"><b>{title}</b><p className="muted" style={{ marginBottom: 0 }}>{o ? 'This vendor has no open bills to apply it to.' : 'Loading…'}</p></div>;
  return (
    <div className="card"><b>{title}</b> <span className="muted">· {o.remainder} available</span>
      <Err msg={error} />
      <div className="row" style={{ alignItems: 'flex-end', marginTop: 8 }}>
        <div><label className="f">Bill</label>
          <select value={billId} onChange={(e) => { setBillId(e.target.value); setAmount(o.bills.find((b) => b.billId === e.target.value)?.suggested ?? ''); }}>
            <option value="">Choose…</option>{o.bills.map((b) => <option key={b.billId} value={b.billId}>{b.label} · owes {b.balance}</option>)}</select></div>
        <div><label className="f">Amount</label><input className={'amt' + (issueAt(issues, 'amount') ? ' bad' : '')} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />{issueAt(issues, 'amount') && <div className="fielderr">{issueAt(issues, 'amount')}</div>}</div>
        <div><label className="f">Date</label><input type="date" value={date} onChange={(e) => setDate(e.target.value)} />{issueAt(issues, 'date') && <div className="fielderr">{issueAt(issues, 'date')}</div>}</div>
        <button className="btn primary" disabled={!can || !billId || !amount} onClick={async () => { setError(null); setIssues([]); try { await api('POST', `${endpoint}/apply`, { billId, amount, date }); onDone(); } catch (e) { fail(e, setError, setIssues); } }}>Apply</button>
      </div>
    </div>
  );
}

function RefundPanel({ vendorId, sourceKind, sourceId, remainder, accounts, settings, onDone }: {
  vendorId: string; sourceKind: 'prepayment' | 'vendor_credit'; sourceId: string; remainder: string; accounts: Account[]; settings: Settings; onDone: () => void;
}) {
  const can = useCan()('sales.write');
  const banks = accounts.filter((a) => a.type === 'asset' && !a.archived && a.id !== settings.receivablesAccountId && a.id !== settings.prepaymentsAccountId);
  const [amount, setAmount] = useState(remainder);
  const [accountId, setAccountId] = useState(banks[0]?.id ?? '');
  const [method, setMethod] = useState('check');
  const [date, setDate] = useState(todayIso());
  const [reference, setReference] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  return (
    <div className="card"><b>Get a refund from the vendor</b> <span className="muted">· {remainder} available</span>
      <Err msg={error} />
      <div className="row" style={{ alignItems: 'flex-end', marginTop: 8 }}>
        <div><label className="f">Amount</label><input className={'amt' + (issueAt(issues, 'amount') ? ' bad' : '')} value={amount} inputMode="decimal" onChange={(e) => setAmount(e.target.value)} />{issueAt(issues, 'amount') && <div className="fielderr">{issueAt(issues, 'amount')}</div>}</div>
        <div><label className="f">Paid into</label><select value={accountId} onChange={(e) => setAccountId(e.target.value)}>{banks.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}</select></div>
        <div><label className="f">Method</label><select value={method} onChange={(e) => setMethod(e.target.value)}>{['cash', 'check', 'card', 'transfer', 'other'].map((m) => <option key={m}>{m}</option>)}</select></div>
        <div><label className="f">Date</label><input type="date" value={date} onChange={(e) => setDate(e.target.value)} />{issueAt(issues, 'date') && <div className="fielderr">{issueAt(issues, 'date')}</div>}</div>
        <div><label className="f">Reference</label><input value={reference} onChange={(e) => setReference(e.target.value)} /></div>
        <button className="btn primary" disabled={!can || !accountId || !amount} onClick={async () => { setError(null); setIssues([]); try { await api('POST', '/api/vendor-refunds', { vendorId, date, sourceKind, sourceId, amount, accountId, method, reference }); onDone(); } catch (e) { fail(e, setError, setIssues); } }}>Record refund</button>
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
  const posted = doc.status === 'posted';
  const act = async (fn: () => Promise<unknown>) => { setError(null); try { await fn(); reload(); } catch (e) { fail(e, setError); } };
  return (
    <>
      <div className="row"><h1>{doc.label}</h1><Chip s={doc.displayStatus} /><span className="spacer" /><button className="btn" onClick={onBack}>Back</button></div>
      <p className="sub"><a href="#vendor" onClick={(e) => { e.preventDefault(); go('vendors', { vendorId: doc.vendorId }); }}>{doc.vendorName}</a> · {kind === 'bill' ? `billed ${doc.billDate}, due ${doc.dueDate}` : doc.date}{doc.vendorRef ? ` · their number ${doc.vendorRef}` : ''}</p>
      <Err msg={error} />
      {doc.status === 'voided' && <div className="banner warn">This {NOUN[kind]} was voided{doc.voidReason ? `: ${doc.voidReason}` : ''}. It stays on record and its number is not reused.</div>}
      {doc.memo && <div className="card" style={{ whiteSpace: 'pre-wrap' }}>{doc.memo}</div>}
      <div className="card">
        <table>
          <thead><tr><th>Description</th><th className="num">Qty</th><th className="num">Unit price</th><th>Charged to</th><th className="num">Amount</th></tr></thead>
          <tbody>{(doc.lines ?? []).map((l) => (
            <tr key={l.lineNo}><td>{l.description}</td><td className="num">{l.quantity}</td><td className="num">{fmt(l.unitPrice)}</td><td className="muted">{l.accountCode} · {l.accountName}</td><td className="num">{fmt(l.net)}</td></tr>))}
          </tbody>
        </table>
        <div className="totals"><span>Total<b>{fmt(doc.total)}</b></span></div>
        {kind === 'bill' ? (
          <div className="totals"><span>Paid and credited<b>{fmt(doc.applied)}</b></span><span>Balance due<b>{fmt(doc.balance)}</b></span></div>
        ) : (
          <div className="totals"><span>Applied<b>{fmt(doc.applied)}</b></span><span>Refunded<b>{fmt(doc.refunded)}</b></span><span>Unused<b>{fmt(doc.remainder)}</b></span></div>
        )}
      </div>

      {(doc.applications ?? []).length > 0 && (
        <div className="card"><b>Applied</b>
          <table style={{ marginTop: 6 }}><tbody>{(doc.applications ?? []).map((a) => (
            <tr key={a.id}><td>{kind === 'bill' ? a.sourceLabel : a.billLabel}</td><td className="muted">{a.kind === 'payment' ? 'payment' : a.kind === 'prepayment' ? 'prepayment' : 'vendor credit'} · {a.date}</td>
              <td className="num">{fmt(a.amount)}</td><td>{!a.counted && <span className="chip rev">no longer counts</span>}</td>
              <td className="num">{a.canUnapply && <button className="btn" disabled={!can} onClick={() => { const reason = prompt('Why unapply this?'); if (reason) void act(() => api('POST', `/api/bill-applications/${a.id}/unapply`, { reason })); }}>Unapply</button>}</td></tr>))}
          </tbody></table>
        </div>
      )}
      {kind === 'vendor_credit' && (doc.refunds ?? []).length > 0 && (
        <div className="card"><b>Refunded</b>
          <table style={{ marginTop: 6 }}><tbody>{(doc.refunds ?? []).map((r) => (
            <tr key={r.id}><td>{r.label}</td><td className="muted">{r.date} · {r.method}</td><td className="num">{fmt(r.amount)}</td><td>{r.status === 'voided' && <span className="chip rev">voided</span>}</td>
              <td className="num">{r.status === 'posted' && <button className="btn" disabled={!can} onClick={() => { const reason = prompt('Why void this refund?'); if (reason) void act(() => api('POST', `/api/vendor-refunds/${r.id}/void`, { date: todayIso(), reason })); }}>Void</button>}</td></tr>))}
          </tbody></table>
        </div>
      )}

      {posted && kind === 'bill' && doc.balance !== '0' && (
        <div className="row" style={{ marginBottom: 12 }}>
          <button className="btn primary" disabled={!can} onClick={() => go('billpayments', { newFor: doc.vendorId, billId: doc.id, billBalance: doc.balance })}>Pay this bill</button>
        </div>
      )}
      {posted && kind === 'vendor_credit' && doc.remainder !== '0' && (
        <>
          <ApplyPanel endpoint={`/api/vendor-credits/${doc.id}`} title="Apply to a bill" onDone={reload} />
          <RefundPanel vendorId={doc.vendorId} sourceKind="vendor_credit" sourceId={doc.id} remainder={doc.remainder} accounts={accounts} settings={settings} onDone={reload} />
        </>
      )}
      <Attachments kind={kind} id={doc.id} />
      {posted && can && <VoidPanel base={base} id={doc.id} label={NOUN[kind]} onDone={reload} />}
    </>
  );
}

// ================================================================== bill payments

export function BillPayments({ fmt, go, params, accounts, settings }: { fmt: Fmt; go: Go; params?: any; accounts: Account[]; settings: Settings }) {
  const can = useCan()('sales.write');
  const [view, setView] = useState<string | null>(params?.id ?? (params?.newFor || params?.create ? 'new' : null));
  const list = useGet<BillPayment[]>('/api/bill-payments');
  const [q, setQ] = useSearch();
  const shown = (list.data ?? []).filter((p) => matches(q, p.label, p.vendorName, p.date, p.method, p.status, fmt(p.amount), p.amount));
  if (view === 'new') return <PaymentForm fmt={fmt} accounts={accounts} settings={settings} prefill={params} onBack={() => { setView(null); list.reload(); }} onOpen={(id) => setView(id)} />;
  if (view) return <PaymentDetail id={view} fmt={fmt} go={go} accounts={accounts} settings={settings} onBack={() => { setView(null); list.reload(); }} />;
  return (
    <>
      <h1 className="sronly">Bill payments</h1>
      <ListBar query={q} onQuery={setQ} what="bill payments" tip="Money you paid to vendors. Anything not applied to a bill stays as a prepayment on the vendor's account." />
      <Err msg={list.error} />
      <FitCard>
        {shown.length === 0 ? (q.trim() ? <NoMatches query={q} /> : <span className="muted">No payments yet.</span>) : (
          <div className="scrolltable"><table>
            <thead><tr><th>No.</th><th>Vendor</th><th>Date</th><th>Method</th><th>Status</th><th className="num">Amount</th><th className="num">Prepaid</th></tr></thead>
            <tbody>{shown.map((p) => (
              <tr key={p.id} className="click" onClick={() => setView(p.id)}><td>{p.label}</td><td>{p.vendorName}</td><td>{p.date}</td><td className="muted">{p.method}</td>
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
  const vendors = useGet<Vendor[]>('/api/vendors');
  const banks = accounts.filter((a) => a.type === 'asset' && !a.archived && a.id !== settings.receivablesAccountId && a.id !== settings.prepaymentsAccountId);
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
  const block = !vendorId ? 'Choose a vendor' : !preview ? 'Checking…' : !preview.valid ? (preview.issues[0]?.message ?? 'Complete the form first') : null;
  return (
    <>
      <div className="row"><h1>Pay a vendor</h1><span className="spacer" /><button className="btn" onClick={onBack}>Back</button></div>
      <p className="sub">Tick off the bills this payment covers. Whatever is left over stays as a prepayment with the vendor.</p>
      <Err msg={error} issues={issues} />
      <div className="card"><div className="grid2">
        <div><label className="f">Vendor</label><select style={{ width: '100%' }} value={vendorId} disabled={!can} onChange={(e) => { setVendorId(e.target.value); setAlloc({}); }}>
          <option value="">Choose a vendor…</option>{(vendors.data ?? []).filter((v) => !v.archived).map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}</select></div>
        <div className="row" style={{ alignItems: 'flex-start' }}>
          <div><label className="f">Amount paid</label><input className={'amt' + (issueAt(merged, 'amount') ? ' bad' : '')} inputMode="decimal" value={amount} disabled={!can} onChange={(e) => setAmount(e.target.value)} />{issueAt(merged, 'amount') && <div className="fielderr">{issueAt(merged, 'amount')}</div>}</div>
          <div><label className="f">Date</label><input type="date" value={date} disabled={!can} onChange={(e) => setDate(e.target.value)} className={issueAt(merged, 'date') ? 'bad' : ''} />{issueAt(merged, 'date') && <div className="fielderr">{issueAt(merged, 'date')}</div>}</div>
        </div>
        <div><label className="f">Paid from</label><select value={accountId} disabled={!can} className={issueAt(merged, 'accountId') ? 'bad' : ''} onChange={(e) => setAccountId(e.target.value)}>{banks.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}</select></div>
        <div className="row"><div><label className="f">Method</label><select value={method} disabled={!can} onChange={(e) => setMethod(e.target.value)}>{['cash', 'check', 'card', 'transfer', 'other'].map((m) => <option key={m}>{m}</option>)}</select></div>
          <div><label className="f">Reference (check number…)</label><input value={reference} disabled={!can} onChange={(e) => setReference(e.target.value)} /></div></div>
        <div><label className="f">Memo</label><input style={{ width: '100%' }} value={memo} disabled={!can} onChange={(e) => setMemo(e.target.value)} /></div>
      </div></div>
      {vendorId && (
        <div className="card">
          <div className="row"><b>Apply to bills</b><span className="spacer" />
            <button className="btn" disabled={!can || !amount} onClick={async () => { try { const r = await api<{ allocations: { billId: string; amount: string }[] }>('POST', '/api/bill-payments/suggest', { vendorId, amount }); setAlloc(Object.fromEntries(r.allocations.map((a) => [a.billId, a.amount]))); } catch (e) { fail(e, setError); } }}>Fill oldest first</button></div>
          {open.length === 0 ? <p className="muted" style={{ marginBottom: 0 }}>This vendor has no open bills. The payment will be kept as a prepayment.</p> : (
            <table style={{ marginTop: 6 }}>
              <thead><tr><th>Bill</th><th>Their number</th><th>Due</th><th className="num">Balance</th><th className="num">Apply</th></tr></thead>
              <tbody>{open.map((b) => (
                <tr key={b.id}><td>{b.label}</td><td className="muted">{b.vendorRef}</td><td className="muted">{b.dueDate}{b.daysOverdue > 0 ? ` · ${b.daysOverdue}d late` : ''}</td><td className="num">{fmt(b.balance)}</td>
                  <td className="num"><input className={'amt' + (issueAt(merged, `allocations.${allocIdx(b.id)}.amount`) ? ' bad' : '')} inputMode="decimal" value={alloc[b.id] ?? ''} disabled={!can} onChange={(e) => setAlloc({ ...alloc, [b.id]: e.target.value })} />
                    {issueAt(merged, `allocations.${allocIdx(b.id)}.amount`) && <div className="fielderr">{issueAt(merged, `allocations.${allocIdx(b.id)}.amount`)}</div>}</td></tr>))}
              </tbody>
            </table>
          )}
          <div className="totals">
            {preview?.allocated != null ? (<><span>Applied to bills<b>{fmt(preview.allocated)}</b></span><span>Kept as prepayment<b>{fmt(preview.unapplied ?? '0')}</b></span></>) : <span className="muted">Enter an amount to see how it is split</span>}
          </div>
        </div>
      )}
      <div className="row">
        <button className="btn primary" disabled={busy || !can || !!block} title={block ?? ''} onClick={async () => { setBusy(true); setError(null); try { const p = await api<BillPayment>('POST', '/api/bill-payments', body); onOpen(p.id); } catch (e) { fail(e, setError, setIssues); } finally { setBusy(false); } }}>Record payment</button>
        {block && <span className="muted">{block}</span>}
      </div>
    </>
  );
}

function PaymentDetail({ id, fmt, go, accounts, settings, onBack }: { id: string; fmt: Fmt; go: Go; accounts: Account[]; settings: Settings; onBack: () => void }) {
  const can = useCan()('sales.write');
  const pay = useGet<BillPayment>(`/api/bill-payments/${id}`);
  const [error, setError] = useState<string | null>(null);
  const p = pay.data;
  if (!p) return <><div className="row"><button className="btn" onClick={onBack}>Back</button></div><Err msg={pay.error} /></>;
  const posted = p.status === 'posted';
  const act = async (fn: () => Promise<unknown>) => { setError(null); try { await fn(); pay.reload(); } catch (e) { fail(e, setError); } };
  return (
    <>
      <div className="row"><h1>{p.label}</h1><Chip s={p.status} /><span className="spacer" /><button className="btn" onClick={onBack}>Back</button></div>
      <p className="sub"><a href="#v" onClick={(e) => { e.preventDefault(); go('vendors', { vendorId: p.vendorId }); }}>{p.vendorName}</a> · {p.date} · {p.method}{p.reference ? ` · ${p.reference}` : ''} · from {p.accountName}</p>
      <Err msg={error} />
      {p.status === 'voided' && <div className="banner warn">This payment was voided{p.voidReason ? `: ${p.voidReason}` : ''}. It stays on record and the bills it paid are open again.</div>}
      <div className="card">
        <div className="totals" style={{ justifyContent: 'flex-start' }}><span>Paid<b>{fmt(p.amount)}</b></span><span>Applied<b>{fmt(p.applied)}</b></span><span>Refunded<b>{fmt(p.refunded)}</b></span><span>Prepayment left<b>{fmt(p.remainder)}</b></span></div>
        {p.memo && <p style={{ whiteSpace: 'pre-wrap' }}>{p.memo}</p>}
      </div>
      {(p.applications ?? []).length > 0 && (
        <div className="card"><b>Applied to</b>
          <table style={{ marginTop: 6 }}><tbody>{(p.applications ?? []).map((a) => (
            <tr key={a.id} className="click"><td onClick={() => go('bills', { id: a.billId })}>{a.billLabel}</td><td className="muted">{a.kind === 'payment' ? 'when paid' : 'applied later'} · {a.date}</td>
              <td className="num">{fmt(a.amount)}</td><td>{!a.counted && <span className="chip rev">no longer counts</span>}</td>
              <td className="num">{a.canUnapply && <button className="btn" disabled={!can} onClick={() => { const reason = prompt('Why unapply this?'); if (reason) void act(() => api('POST', `/api/bill-applications/${a.id}/unapply`, { reason })); }}>Unapply</button>}</td></tr>))}
          </tbody></table>
        </div>
      )}
      {(p.refunds ?? []).length > 0 && (
        <div className="card"><b>Refunded</b>
          <table style={{ marginTop: 6 }}><tbody>{(p.refunds ?? []).map((r) => (
            <tr key={r.id}><td>{r.label}</td><td className="muted">{r.date} · {r.method}</td><td className="num">{fmt(r.amount)}</td><td>{r.status === 'voided' && <span className="chip rev">voided</span>}</td>
              <td className="num">{r.status === 'posted' && <button className="btn" disabled={!can} onClick={() => { const reason = prompt('Why void this refund?'); if (reason) void act(() => api('POST', `/api/vendor-refunds/${r.id}/void`, { date: todayIso(), reason })); }}>Void</button>}</td></tr>))}
          </tbody></table>
        </div>
      )}
      {posted && p.remainder !== '0' && (
        <>
          <ApplyPanel endpoint={`/api/bill-payments/${p.id}`} title="Apply the prepayment to a bill" onDone={pay.reload} />
          <RefundPanel vendorId={p.vendorId} sourceKind="prepayment" sourceId={p.id} remainder={p.remainder} accounts={accounts} settings={settings} onDone={pay.reload} />
        </>
      )}
      <Attachments kind="bill_payment" id={p.id} />
      {posted && can && <VoidPanel base="bill-payments" id={p.id} label="payment" onDone={pay.reload} />}
    </>
  );
}

// ================================================================== aging report

export function ApAgingView({ fmt }: { fmt: Fmt }) {
  const a = useGet<ApAging>('/api/reports/ap-aging');
  const cols: [keyof ApAging['totals'], string][] = [['current', 'Not yet due'], ['days1to30', '1–30 days late'], ['days31to60', '31–60'], ['days61to90', '61–90'], ['over90', 'Over 90']];
  return (
    <FitCard>
      <div className="row"><b>Payables aging</b><span className="muted">as of {a.data?.asOf ?? 'today'}</span><span className="spacer" /><button className="btn" onClick={a.reload}>Refresh</button></div>
      <Err msg={a.error} />
      {a.data && (
        <div className="scrolltable">
          <table style={{ marginTop: 8 }}>
            <thead><tr><th>Vendor</th>{cols.map(([, l]) => <th key={l} className="num">{l}</th>)}<th className="num">You owe</th><th className="num">Vendor credits</th><th className="num">Prepayments</th></tr></thead>
            <tbody>
              {a.data.vendors.map((v) => (
                <tr key={v.vendorId}><td>{v.vendorName}</td>{cols.map(([k]) => <td key={k} className="num">{fmt(v[k as keyof typeof v] as string)}</td>)}<td className="num"><b>{fmt(v.owed)}</b></td><td className="num">{fmt(v.vendorCreditCredit)}</td><td className="num">{fmt(v.prepayments)}</td></tr>))}
              <tr><td><b>Total</b></td>{cols.map(([k]) => <td key={k} className="num"><b>{fmt(a.data!.totals[k])}</b></td>)}<td className="num"><b>{fmt(a.data.totals.owed)}</b></td><td className="num"><b>{fmt(a.data.totals.vendorCreditCredit)}</b></td><td className="num"><b>{fmt(a.data.totals.prepayments)}</b></td></tr>
            </tbody>
          </table>
          <div style={{ marginTop: 14 }}>
            <b>Proof that it ties to the books</b>
            <table style={{ marginTop: 6 }}><tbody>
              <tr><td>You owe vendors on bills</td><td className="num">{fmt(a.data.reconciliation.billsTotal)}</td></tr>
              <tr><td>Less vendor credits not yet used</td><td className="num">{fmt(a.data.reconciliation.vendorCreditCredit)}</td></tr>
              <tr><td>Accounts payable in the ledger</td><td className="num">{fmt(a.data.reconciliation.payablesLedger)} {a.data.reconciliation.payablesAgrees ? <span className="chip posted">agrees</span> : <span className="chip rev">does not agree</span>}</td></tr>
              <tr><td>Prepayments held by vendors</td><td className="num">{fmt(a.data.reconciliation.prepayments)}</td></tr>
              <tr><td>Vendor prepayments in the ledger</td><td className="num">{fmt(a.data.reconciliation.prepaymentsLedger)} {a.data.reconciliation.prepaymentsAgree ? <span className="chip posted">agrees</span> : <span className="chip rev">does not agree</span>}</td></tr>
            </tbody></table>
          </div>
        </div>
      )}
    </FitCard>
  );
}
