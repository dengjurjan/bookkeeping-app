// M7 screens: attachments on records, recurring templates, and data in and out.
// Nothing here decides anything: the engine validates every file and template, and these screens show what it says.
import { confirmBox } from './Confirm';
import { FitCard } from './FitCard.tsx';
import { Field } from './Field.tsx';
import { passwordIssue } from '@shared';
import { Combobox } from './Combobox.tsx';
import { DateInput, fd, fdText } from './dates.tsx';
import { ListBar, NoMatches, matches, useSearch } from './ListBar.tsx';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  api, downloadFile, downloadFilePost, fetchFile,
  type Account, type AttachmentInfo, type Customer, type ImportInfo, type ImportResult, type Issue, type RecurringRun, type RecurringTemplate, type RunResult, type Vendor,
} from './api.ts';
import { toast } from './Toast.tsx';
import { Modal, ModalActions } from './Modal.tsx';
import { useCan } from './Auth.tsx';
import { Err, fail, issueAt, todayIso, useGet, type Fmt, type Go } from './Sales.tsx';
import { PasswordInput } from './PasswordInput.tsx';

const kb = (n: number) => (n >= 1_048_576 ? `${(n / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

// ================================================================== attachments

const toBase64 = (file: File) => new Promise<string>((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
  r.onerror = () => reject(new Error('Could not read the file'));
  r.readAsDataURL(file);
});

/** Files kept with a record. They can be added any time and are removed only while the record is a draft. */
/** Shows an attached file in a window of its own on top of the page: a PDF or picture as the browser draws it, text as text. */
function FilePreview({ file, onClose }: { file: AttachmentInfo; onClose: () => void }) {
  const [shown, setShown] = useState<{ url: string; text: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let url = '', dead = false;
    fetchFile(`/api/attachments/${file.id}/download`).then(async (blob) => {
      if (dead) return;
      url = URL.createObjectURL(blob);
      setShown({ url, text: file.contentType === 'text/plain' ? await blob.text() : null });
    }).catch((x) => fail(x, setError));
    return () => { dead = true; if (url) URL.revokeObjectURL(url); };
  }, [file.id, file.contentType]);
  return (
    <Modal title={file.filename} onClose={onClose}>
      <div className="filepreview">
        {error ? <Err msg={error} /> : !shown ? <p className="muted">Loading…</p>
          : shown.text !== null ? <pre>{shown.text}</pre>
          : file.contentType === 'application/pdf' ? <iframe src={shown.url} title={file.filename} />
          : <img src={shown.url} alt={file.filename} />}
      </div>
      <div className="row" style={{ marginTop: 10 }}>
        <span className="spacer" />
        <button data-icon="download" title="Download" aria-label="Download" className="btn" onClick={() => downloadFile(`/api/attachments/${file.id}/download`, file.filename).catch((x) => fail(x, setError))}>Download</button>
        <button className="btn primary" onClick={onClose}>Close</button>
      </div>
    </Modal>
  );
}

/** Files a browser can show itself: PDFs, pictures and plain text. Word and Excel files can only be downloaded. */
const canPreview = (a: AttachmentInfo) => a.contentType === 'application/pdf' || /^image\/(png|jpeg|gif|webp)$/.test(a.contentType) || a.contentType === 'text/plain';

/** `bare` leaves off the card around the list, for when it already sits in one (a slideout tab). */
export function Attachments({ kind, id, perm = 'sales.write', bare }: { kind: string; id: string; perm?: 'sales.write' | 'entries.write'; bare?: boolean }) {
  const can = useCan()(perm);
  const mayOpen = useCan()('data.export'); // a viewer sees that a file is attached, not its contents
  const list = useGet<AttachmentInfo[]>(`/api/attachments?parentKind=${kind}&parentId=${id}`);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy(true); setError(null);
    try {
      for (const f of Array.from(files)) {
        if (f.size > 10 * 1024 * 1024) { setError(`${f.name} is larger than 10 MB.`); continue; }
        await api('POST', '/api/attachments', { parentKind: kind, parentId: id, filename: f.name, contentBase64: await toBase64(f) });
      }
      list.reload();
    } catch (e) { fail(e, setError); } finally { setBusy(false); if (input.current) input.current.value = ''; }
  };
  const rows = list.data ?? [];
  const [view, setView] = useState<AttachmentInfo | null>(null);
  return (
    <div className={bare ? undefined : 'card'}>
      {view && <FilePreview file={view} onClose={() => setView(null)} />}
      <div className="row"><b>Attached files</b><span className="muted">{rows.length === 0 ? 'None yet' : `${rows.length}`}</span><span className="spacer" />
        {can && <><input ref={input} type="file" multiple style={{ display: 'none' }} onChange={(e) => void upload(e.target.files)} />
          <button className="btn" disabled={busy} onClick={() => input.current?.click()}>{busy ? 'Uploading…' : 'Attach a file'}</button></>}</div>
      <Err msg={error ?? list.error} />
      {rows.length > 0 && (
        <table style={{ marginTop: 6 }}><tbody>{rows.map((a) => (
          <tr key={a.id}><td>{mayOpen ? <a href="#file" title={canPreview(a) ? 'Preview' : 'Download'} onClick={(e) => { e.preventDefault(); if (canPreview(a)) setView(a); else downloadFile(`/api/attachments/${a.id}/download`, a.filename).catch((x) => fail(x, setError)); }}>{a.filename}</a> : a.filename}</td>
            <td className="muted">{kb(a.size)} · {fd(a.createdAt.slice(0, 10))} · {a.createdBy}</td>
            <td className="num">{a.canDelete ? <button data-icon="trash" title="Remove" aria-label="Remove" className="btn" disabled={!can} onClick={async () => { if (!await confirmBox(`Remove ${a.filename}?`)) return; try { await api('DELETE', `/api/attachments/${a.id}`); list.reload(); } catch (x) { fail(x, setError); } }}>Remove</button>
              : <span className="muted" title="Files on a posted record are kept as evidence">kept</span>}</td></tr>))}
        </tbody></table>
      )}
      <p className="muted" style={{ marginBottom: 0, fontSize: 12 }}>PDF, images, text, CSV, Word and Excel files up to 10 MB. Once the record is posted, its files stay as evidence.</p>
    </div>
  );
}

// ================================================================== recurring

const KIND = { invoice: 'Invoice', bill: 'Bill', journal_entry: 'Journal entry' } as const;
const FREQ = { weekly: 'Every week', monthly: 'Every month', quarterly: 'Every 3 months', yearly: 'Every year' } as const;
type PLine = { description: string; quantity: string; unitPrice: string; accountId: string; debit: string; credit: string };

export function Recurring({ accounts, go, create }: { accounts: Account[]; go: Go; create?: boolean }) {
  const canSales = useCan()('sales.write');
  const canEntries = useCan()('entries.write');
  const list = useGet<RecurringTemplate[]>('/api/recurring');
  const [q, setQ] = useSearch();
  const shown = (list.data ?? []).filter((t) => matches(q, t.name, KIND[t.kind], FREQ[t.frequency], t.nextDate, fd(t.nextDate), t.status, t.mode === 'post' ? 'posts it' : 'saves a draft'));
  const [view, setView] = useState<string | null>(create ? 'new' : null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (view && view !== 'new') return <TemplateForm id={view} accounts={accounts} go={go} onBack={() => { setView(null); list.reload(); }} onOpen={(i) => setView(i)} />;
  const dueTotal = (list.data ?? []).reduce((a, t) => a + t.due, 0);
  const run = async () => {
    setBusy(true); setError(null);
    try {
      const r = await api<RunResult>('POST', '/api/recurring/run', {});
      list.reload();
      for (const e of r.errors) toast(`${e.name} stopped at ${fd(e.date)}: ${e.message}`, 'err');
      if (r.created.length > 0) toast(`Created ${r.created.length}: ${r.created.slice(0, 6).map((c) => `${c.name} ${fd(c.date)}`).join(', ')}${r.created.length > 6 ? '…' : ''}.${r.created.some((c) => c.note) ? ' Some could not be posted and were kept as drafts; open the template to see which.' : ''}`);
      else if (r.errors.length === 0) toast('Nothing was due.');
    } catch (e) { fail(e, setError); } finally { setBusy(false); }
  };
  return (
    <>
      <h1 className="sronly">Recurring</h1>
      <ListBar query={q} onQuery={setQ} what="templates" tip="Invoices, bills and journal entries that repeat. Nothing runs by itself: press Run when you want what is due to be created." />
      <Err msg={error ?? list.error} />
      {view === 'new' && (
        <Modal title="New recurring template" dismissible={false} onClose={() => setView(null)}>
          <TemplateForm id="new" accounts={accounts} go={go} onBack={() => { setView(null); list.reload(); }} onOpen={(i) => { list.reload(); setView(i); }} />
        </Modal>
      )}
      <div className="card">
        <div className="row"><b>{dueTotal === 0 ? 'Nothing is due' : `${dueTotal} due`}</b><span className="spacer" />
          <button className="btn primary" disabled={busy || dueTotal === 0 || (!canSales && !canEntries)} onClick={run}>{busy ? 'Running…' : 'Run what is due'}</button></div>
      </div>
      <FitCard>
        {shown.length === 0 ? (q.trim() ? <NoMatches query={q} /> : <span className="muted">No templates yet.</span>) : (
          <div className="scrolltable"><table>
            <thead><tr><th>Name</th><th>Makes</th><th>Repeats</th><th>Next</th><th>Then</th><th>Status</th><th className="num">Due</th></tr></thead>
            <tbody>{shown.map((t) => (
              <tr key={t.id} className="click" onClick={() => setView(t.id)}>
                <td>{t.name}</td><td>{KIND[t.kind]}</td><td className="muted">{FREQ[t.frequency]}</td><td>{t.status === 'finished' ? '—' : fd(t.nextDate)}</td>
                <td className="muted">{t.mode === 'post' ? 'posts it' : 'saves a draft'}</td>
                <td><span className={'chip ' + (t.status === 'active' ? 'posted' : 'draft')}>{t.status}</span>{t.lastError && <span className="chip rev" title={t.lastError}>stopped</span>}</td>
                <td className="num">{t.due || ''}</td>
              </tr>))}
            </tbody>
          </table></div>
        )}
      </FitCard>
    </>
  );
}

function TemplateForm({ id, accounts, go, onBack, onOpen }: { id: string; accounts: Account[]; go: Go; onBack: () => void; onOpen: (id: string) => void }) {
  const isNew = id === 'new';
  const canSales = useCan()('sales.write');
  const canEntries = useCan()('entries.write');
  const existing = useGet<RecurringTemplate>(isNew ? null : `/api/recurring/${id}`);
  const runs = useGet<RecurringRun[]>(isNew ? null : `/api/recurring/${id}/runs`);
  const customers = useGet<Customer[]>('/api/customers');
  const vendors = useGet<Vendor[]>('/api/vendors');
  const t = existing.data;
  const [kind, setKind] = useState<'invoice' | 'bill' | 'journal_entry'>('invoice');
  const [name, setName] = useState('');
  const [frequency, setFrequency] = useState<'weekly' | 'monthly' | 'quarterly' | 'yearly'>('monthly');
  const [startDate, setStartDate] = useState(todayIso());
  const [endDate, setEndDate] = useState('');
  const [mode, setMode] = useState<'draft' | 'post'>('draft');
  const [party, setParty] = useState('');
  const [reference, setReference] = useState('');
  const [memo, setMemo] = useState('');
  const [lines, setLines] = useState<PLine[]>([{ description: '', quantity: '1', unitPrice: '', accountId: '', debit: '', credit: '' }]);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [loaded, setLoaded] = useState(isNew);
  const can = kind === 'journal_entry' ? canEntries : canSales;
  useEffect(() => {
    if (!t || loaded) return;
    const p = t.payload;
    setKind(t.kind); setName(t.name); setFrequency(t.frequency); setStartDate(t.startDate); setEndDate(t.endDate ?? ''); setMode(t.mode);
    setParty(p.customerId ?? p.vendorId ?? ''); setReference(p.reference ?? p.vendorRef ?? ''); setMemo(p.memo ?? '');
    setLines((p.lines ?? []).map((l: any) => ({ description: l.description ?? '', quantity: l.quantity ?? '1', unitPrice: l.unitPrice ?? '', accountId: l.revenueAccountId ?? l.accountId ?? '', debit: l.debit ?? '', credit: l.credit ?? '' })));
    setLoaded(true);
  }, [t, loaded]);
  const revenue = useMemo(() => accounts.filter((a) => a.type === 'revenue' && !a.archived), [accounts]);
  const charge = useMemo(() => accounts.filter((a) => (a.type === 'expense' || a.type === 'asset') && !a.archived && !a.isControl), [accounts]);
  const postable = useMemo(() => accounts.filter((a) => !a.archived && !a.isControl), [accounts]);
  const used = !isNew && (t?.hasRuns ?? false);
  const setLine = (i: number, patch: Partial<PLine>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const payload = () => {
    if (kind === 'invoice') return { customerId: party, reference, memo, lines: lines.map((l) => ({ description: l.description, quantity: l.quantity.trim() || '0', unitPrice: l.unitPrice.trim() || '0', revenueAccountId: l.accountId, taxRateId: null })) };
    if (kind === 'bill') return { vendorId: party, vendorRef: reference, memo, lines: lines.map((l) => ({ description: l.description, quantity: l.quantity.trim() || '0', unitPrice: l.unitPrice.trim() || '0', accountId: l.accountId })) };
    return { memo, lines: lines.map((l) => ({ accountId: l.accountId, debit: l.debit.trim() || '0', credit: l.credit.trim() || '0', memo: l.description })) };
  };
  const save = async () => {
    setError(null); setIssues([]);
    const body = { kind, name, frequency, startDate, endDate: endDate || null, mode, payload: payload() };
    try {
      if (isNew) { const r = await api<RecurringTemplate>('POST', '/api/recurring', body); onOpen(r.id); } else { await api('PUT', `/api/recurring/${id}`, body); existing.reload(); toast('Template saved.'); }
    } catch (e) { fail(e, setError, setIssues); }
  };
  const act = async (fn: () => Promise<unknown>, after?: () => void) => { setError(null); try { await fn(); existing.reload(); runs.reload(); after?.(); } catch (e) { fail(e, setError, setIssues); } };
  const partyList = kind === 'invoice' ? (customers.data ?? []).filter((c) => !c.archived || c.id === party) : (vendors.data ?? []).filter((v) => !v.archived || v.id === party);
  const acctList = kind === 'invoice' ? revenue : kind === 'bill' ? charge : postable;
  const destination = (r: RecurringRun) => (r.docKind === 'invoice' ? 'invoices' : r.docKind === 'bill' ? 'bills' : 'journal');
  const actionsRow = (children: React.ReactNode) => (isNew ? <ModalActions>{children}</ModalActions> : <div className="row">{children}</div>); // a new template's buttons go in the dialog's footer
  return (
    <div className={isNew ? 'templateform' : undefined}>
      {!isNew && <div className="row"><h1>{t?.name ?? 'Template'}</h1>{t && <span className={'chip ' + (t.status === 'active' ? 'posted' : 'draft')}>{t.status}</span>}</div>}
      <Err msg={error ?? existing.error} issues={issues} />
      {t?.lastError && <div className="banner err">Stopped: {t.lastError}. Fix the cause (for example a closed period or an archived customer) and run again; no date is skipped.</div>}
      <div className="card"><div className="grid2">
        <div><label className="f">Name</label><Field bare error={issueAt(issues, 'name')}><input placeholder="Name" style={{ width: '100%' }} value={name} disabled={!can} onChange={(e) => setName(e.target.value)} /></Field></div>
        <div><label className="f">Creates</label><Combobox value={kind} disabled={!isNew} onChange={(v) => { setKind(v as typeof kind); setParty(''); setLines([{ description: '', quantity: '1', unitPrice: '', accountId: '', debit: '', credit: '' }]); }}>
          {(Object.keys(KIND) as (keyof typeof KIND)[]).map((k) => <option key={k} value={k}>{KIND[k]}</option>)}</Combobox></div>
        <div><label className="f">Repeats</label><Combobox value={frequency} disabled={!can || used} onChange={(v) => setFrequency(v as typeof frequency)}>{(Object.keys(FREQ) as (keyof typeof FREQ)[]).map((k) => <option key={k} value={k}>{FREQ[k]}</option>)}</Combobox></div>
        <div className="row" style={{ alignItems: 'flex-start' }}>
          <div><label className="f">First date</label><Field bare error={issueAt(issues, 'startDate')}><DateInput value={startDate} disabled={!can || used} onChange={(e) => setStartDate(e.target.value)} /></Field></div>
          <div><label className="f">Last date (optional)</label><Field bare error={issueAt(issues, 'endDate')}><DateInput value={endDate} disabled={!can} onChange={(e) => setEndDate(e.target.value)} /></Field></div>
        </div>
        <div><label className="f">Each time</label><Combobox value={mode} disabled={!can} onChange={(v) => setMode(v as typeof mode)}><option value="draft">Save a draft for me to review</option><option value="post">Post it straight away</option></Combobox></div>
        {kind !== 'journal_entry' && <div><label className="f">{kind === 'invoice' ? 'Customer' : 'Vendor'}</label>
          <Field bare error={issueAt(issues, `payload.${kind === 'invoice' ? 'customerId' : 'vendorId'}`)}><Combobox style={{ width: '100%' }} value={party} disabled={!can} onChange={(v) => setParty(v)}>
            <option value="">Choose…</option>{partyList.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</Combobox></Field></div>}
        {kind !== 'journal_entry' && <div><label className="f">{kind === 'invoice' ? 'Reference' : "Vendor's number"}</label><input placeholder="Reference" value={reference} disabled={!can} onChange={(e) => setReference(e.target.value)} />
          {kind === 'bill' && <div className="muted" style={{ fontSize: 11 }}>A vendor's number can be used once, so include {'{month}'} or {'{date}'}.</div>}</div>}
        <div><label className="f">Memo</label><input placeholder="Memo (optional)" style={{ width: '100%' }} value={memo} disabled={!can} onChange={(e) => setMemo(e.target.value)} />
          <div className="muted" style={{ fontSize: 11 }}>{'{month}'} becomes the month (2026-03), {'{date}'} the date and {'{year}'} the year.</div></div>
      </div></div>
      <div className="card">
        <table>
          <thead>{kind === 'journal_entry'
            ? <tr><th>Account</th><th className="num">Debit</th><th className="num">Credit</th><th>Line memo</th><th /></tr>
            : <tr><th>Description</th><th className="num">Qty</th><th className="num">Unit price</th><th>{kind === 'invoice' ? 'Revenue account' : 'Charged to'}</th><th /></tr>}</thead>
          <tbody>{lines.map((l, i) => (
            <tr key={i}>
              {kind === 'journal_entry' ? (<>
                <td><Combobox value={l.accountId} disabled={!can} onChange={(v) => setLine(i, { accountId: v })}><option value="">Choose…</option>{acctList.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}</Combobox></td>
                <td className="num"><input placeholder="0.00" className="amt" style={{ width: 100 }} value={l.debit} disabled={!can} onChange={(e) => setLine(i, { debit: e.target.value })} /></td>
                <td className="num"><input placeholder="0.00" className="amt" style={{ width: 100 }} value={l.credit} disabled={!can} onChange={(e) => setLine(i, { credit: e.target.value })} /></td>
                <td><input placeholder="Description" value={l.description} disabled={!can} onChange={(e) => setLine(i, { description: e.target.value })} /></td>
              </>) : (<>
                <td><Field bare error={issueAt(issues, `payload.lines.${i}.description`)}><input placeholder="Description" style={{ width: '100%', minWidth: 160 }} value={l.description} disabled={!can} onChange={(e) => setLine(i, { description: e.target.value })} /></Field></td>
                <td className="num"><input placeholder="1" className="amt" style={{ width: 70 }} value={l.quantity} disabled={!can} onChange={(e) => setLine(i, { quantity: e.target.value })} /></td>
                <td className="num"><input placeholder="0.00" className="amt" style={{ width: 100 }} value={l.unitPrice} disabled={!can} onChange={(e) => setLine(i, { unitPrice: e.target.value })} /></td>
                <td><Combobox value={l.accountId} disabled={!can} onChange={(v) => setLine(i, { accountId: v })}><option value="">Choose…</option>{acctList.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}</Combobox></td>
              </>)}
              <td>{can && lines.length > 1 && <button data-icon="x" title="Remove line" className="btn" aria-label="Remove line" onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}>×</button>}</td>
            </tr>))}
          </tbody>
        </table>
        {can && <div style={{ paddingTop: 10 }}><button data-icon="plus" title="Add line" aria-label="Add line" className="btn" onClick={() => setLines((ls) => [...ls, { description: '', quantity: '1', unitPrice: '', accountId: '', debit: '', credit: '' }])}>Add line</button></div>}
        <p className="muted" style={{ marginBottom: 0, fontSize: 12 }}>The engine checks the document this would create (amounts, accounts, balance) when you save, exactly as if you had entered it by hand. {used && 'The first date and repeat interval are fixed because this template has already created documents.'}</p>
      </div>
      {actionsRow(<>
        <button data-icon="x" title="Cancel" aria-label="Cancel" className="btn cancel" onClick={onBack}>Cancel</button><span className="spacer" />
        {t && t.status !== 'finished' && (t.active
          ? <button className="btn" disabled={!can} onClick={() => act(() => api('POST', `/api/recurring/${id}/pause`, {}))}>Pause</button>
          : <button className="btn" disabled={!can} onClick={() => act(() => api('POST', `/api/recurring/${id}/resume`, {}))}>Resume</button>)}
        {t && t.active && t.due > 0 && <button className="btn" disabled={!can} onClick={() => act(async () => { const r = await api<RunResult>('POST', `/api/recurring/${id}/run`, {}); if (r.errors.length) setError(`Stopped: ${r.errors[0].message}`); else toast(`Created ${r.created.length}.`); })}>Run now ({t.due})</button>}
        {t && !t.hasRuns && <button data-icon="trash" title="Delete" aria-label="Delete" className="btn danger" disabled={!can} onClick={async () => { if (await confirmBox(`Delete ${t.name}?`)) void act(() => api('DELETE', `/api/recurring/${id}`), onBack); }}>Delete</button>}
        <button className="btn primary" disabled={!can || !name.trim()} onClick={save}>{isNew ? 'Create template' : 'Save changes'}</button>
      </>)}
      {t && (runs.data ?? []).length > 0 && (
        <div className="card" style={{ marginTop: 12 }}><b>What it has created</b>
          <table style={{ marginTop: 6 }}><tbody>{(runs.data ?? []).map((r) => (
            <tr key={r.id} className={r.docExists ? 'click' : ''} onClick={() => r.docExists && go(destination(r), r.docKind === 'journal_entry' ? undefined : { id: r.docId })}>
              <td>{fd(r.date)}</td><td className="muted">{KIND[r.docKind as keyof typeof KIND]}</td><td><span className={'chip ' + (r.status === 'posted' ? 'posted' : 'draft')}>{r.status}</span></td>
              <td className="muted">{r.docExists ? r.note : 'draft was discarded'}</td></tr>))}
          </tbody></table>
        </div>
      )}
    </div>
  );
}

// ================================================================== data in and out

const RECORD_LABELS: Record<string, string> = {
  accounts: 'Chart of accounts', customers: 'Customers', vendors: 'Vendors', tax_rates: 'Tax rates', invoices: 'Invoices (one row per line)', credit_memos: 'Credit memos',
  bills: 'Bills', vendor_credits: 'Vendor credits', payments: 'Customer payments', bill_payments: 'Vendor payments', journal: 'Journal (every line)',
};
const RECORD_ABOUT: Record<string, string> = {
  accounts: 'Every account in the chart: code, name and type.',
  customers: 'Your customers with their contact details and payment terms.',
  vendors: 'Your vendors with their contact details and payment terms.',
  tax_rates: 'The tax rates, the account each posts to, and whether it is still in use.',
  invoices: 'Every invoice, one row per invoice line.',
  credit_memos: 'Every credit memo you issued to customers.',
  bills: 'Every bill from your vendors.',
  vendor_credits: 'Every credit your vendors gave you.',
  payments: 'Every payment received from customers.',
  bill_payments: 'Every payment you made to vendors.',
  journal: 'Every posted journal entry, one row per debit or credit line.',
};
const REPORT_ABOUT: Record<string, string> = {
  trial_balance: 'Debit and credit totals for every account as of the "to" date.',
  income_statement: 'Revenue, expenses and net income between the two dates, on the basis chosen.',
  balance_sheet: 'Assets, liabilities and equity as of the "to" date.',
  cash_flow: 'Where cash came from and went between the two dates, with opening and closing cash.',
  sales_tax: 'Taxable sales, tax charged, credits and net tax due for each rate.',
  ar_aging: 'What each customer owes you, grouped by how overdue it is.',
  ap_aging: 'What you owe each vendor, grouped by how overdue it is.',
};
function ExportRows({ names, about, labels, can, dl, dlAs }: { names: string[]; about: Record<string, string>; labels: Record<string, string>; can: boolean; dl: (n: string) => void; /** reports only: the same report as a PDF or an Excel file */ dlAs?: (n: string, format: 'pdf' | 'xlsx') => void }) {
  return (
    <div className="exportlist scrolltable">
      {names.map((n) => (
        <div className="exportrow" key={n}>
          <div><b>{labels[n] ?? n}</b><div className="muted">{about[n] ?? ''}</div></div>
          <span style={{ display: 'inline-flex', gap: 6 }}>
            <button type="button" className="btn" data-icon={dlAs ? undefined : 'download'} disabled={!can} title={can ? `Download ${labels[n] ?? n} as CSV` : 'Your role may not export data'} aria-label={`Download ${labels[n] ?? n}`} onClick={() => dl(n)}>{dlAs ? 'CSV' : 'Download'}</button>
          {dlAs && (['pdf', 'xlsx'] as const).map((f) => <button key={f} type="button" className="btn" disabled={!can} title={can ? `Download ${labels[n] ?? n} as ${f === 'pdf' ? 'a PDF' : 'an Excel file'}` : 'Your role may not export data'} aria-label={`Download ${labels[n] ?? n} as ${f === 'pdf' ? 'PDF' : 'Excel'}`} onClick={() => dlAs(n, f)}>{f === 'pdf' ? 'PDF' : 'Excel'}</button>)}
          </span>
        </div>
      ))}
    </div>
  );
}
const REPORT_LABELS: Record<string, string> = {
  trial_balance: 'Trial balance', income_statement: 'Income statement', balance_sheet: 'Balance sheet', cash_flow: 'Cash flow', sales_tax: 'Sales tax', ar_aging: 'Receivables aging', ap_aging: 'Payables aging',
};
const IMPORT_LABELS: Record<string, string> = {
  accounts: 'Chart of accounts', customers: 'Customers', vendors: 'Vendors', open_invoices: 'Open invoices (money owed to you)', open_bills: 'Open bills (money you owe)', journal_entries: 'Journal entries (as drafts)',
};

/** Reads CSV text into rows: quoted fields, doubled quotes and line breaks inside quotes. */
function parseCsvRows(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = []; let cell = ''; let q = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) { if (c === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && src[i + 1] === '\n') i++; row.push(cell); cell = ''; if (row.some((x) => x.trim())) rows.push(row); row = []; }
    else cell += c;
  }
  row.push(cell); if (row.some((x) => x.trim())) rows.push(row);
  return rows;
}

function CsvPreview({ name, csv, onClose }: { name: string; csv: string; onClose: () => void }) {
  const rows = useMemo(() => parseCsvRows(csv), [csv]);
  const head = rows[0] ?? []; const body = rows.slice(1); const shown = body.slice(0, 200);
  return (
    <Modal title={`Preview of ${name}`} onClose={onClose} dismissible={false} wide sharp>
      <p className="muted" style={{ marginTop: 0 }}>{body.length} row{body.length === 1 ? '' : 's'}, {head.length} column{head.length === 1 ? '' : 's'}. Nothing is imported from here.{body.length > shown.length ? ` Showing the first ${shown.length}.` : ''}</p>
      <div className="scrolltable" style={{ maxHeight: '55vh', overflow: 'auto', border: '1px solid var(--line)' }}>
        <table><thead><tr><th>#</th>{head.map((h, i) => <th key={i}>{h}</th>)}</tr></thead>
          <tbody>{shown.map((r, i) => <tr key={i}><td className="muted">{i + 2}</td>{head.map((_, j) => <td key={j}>{r[j] ?? ''}</td>)}</tr>)}</tbody></table>
      </div>
      <ModalActions><button data-icon="x" title="Close" aria-label="Close" type="button" className="btn cancel" onClick={onClose}>Close</button></ModalActions>
    </Modal>
  );
}

export function DataScreen({ fmt }: { fmt: Fmt }) {
  void fmt;
  const can = useCan();
  const names = useGet<{ records: string[]; reports: string[] }>('/api/export');
  const info = useGet<ImportInfo>('/api/import');
  const [range, setRange] = useState<{ from: string; to: string; basis: string }>({ from: '', to: '', basis: 'accrual' });
  const [error, setError] = useState<string | null>(null);
  const [kind, setKind] = useState('customers');
  const [csv, setCsv] = useState('');
  const [fileName, setFileName] = useState('');
  const [preview, setPreview] = useState<ImportResult | null>(null);
  const [previewedText, setPreviewedText] = useState('');
  const [done, setDone] = useState<ImportResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<'export' | 'full' | 'import'>('export');
  const fileRef = useRef<HTMLInputElement>(null);
  const [showCsv, setShowCsv] = useState(false);
  const [sub, setSub] = useState<'records' | 'reports'>('records');
  const [exportPw, setExportPw] = useState('');
  const exportWeak = exportPw ? passwordIssue(exportPw) : null;
  const [fileEncrypted, setFileEncrypted] = useState(false);
  useEffect(() => { void api<{ open?: boolean; encrypted?: boolean }>('GET', '/api/company').then((i) => setFileEncrypted(!!i.open && !!i.encrypted)).catch(() => undefined); }, []);
  const def = info.data?.[kind];
  const qs = new URLSearchParams(Object.entries({ from: range.from, to: range.to, asOf: range.to, basis: range.basis === 'cash' ? 'cash' : '' }).filter(([, v]) => v)).toString();
  /** The dates and basis for a report; the cash basis goes only to the reports that have it. */
  const qsFor = (n: string) => (n === 'income_statement' || n === 'balance_sheet' ? qs : qs.replace(/&?basis=cash/, '').replace(/^&/, ''));
  const dl = (path: string, file: string) => downloadFile(path, file).catch((e) => fail(e, setError));
  const pick = async (f: File | undefined) => {
    if (!f) return;
    setPreview(null); setDone(null); setFileName(f.name);
    if (f.size > 5 * 1024 * 1024) { setError('The file is larger than 5 MB. Split it into smaller files.'); return; }
    setError(null); setCsv(await f.text());
  };
  const call = async (what: 'preview' | 'run') => {
    setBusy(true); setError(null);
    try {
      const r = await api<ImportResult>('POST', `/api/import/${kind}/${what}`, { csv });
      if (what === 'preview') { setPreview(r); setPreviewedText(csv); setDone(null); } else { setDone(r); setPreview(null); if (!r.committed) setPreview(r); else toast(`Imported ${r.created} row${r.created === 1 ? '' : 's'}.`); }
    } catch (e) { fail(e, setError); } finally { setBusy(false); }
  };
  const ready = !!preview && preview.errors.length === 0 && previewedText === csv && preview.created > 0;
  return (
    <>
      <h1 className="sronly">Data</h1>
      <p className="sub">Take your books out in open formats, and bring setup data in from a spreadsheet.</p>
      <div className="tabs" role="tablist" aria-label="Data" style={{ marginBottom: 12 }}>
        {([['export', 'Export to CSV'], ['full', 'Full export'], ['import', 'Import from CSV']] as const).map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>{label}</button>
        ))}
      </div>
      <Err msg={error} />
      {tab === 'export' && <FitCard>
        <p className="muted" style={{ margin: '4px 0 10px' }}>Opens in Excel, Numbers or Google Sheets. Text that could run as a formula is made harmless. Reports use the dates on the Reports tab.</p>
        <div className="tabs" role="tablist" aria-label="Export" style={{ marginBottom: 10 }}>
          {(['records', 'reports'] as const).map((id) => <button key={id} type="button" role="tab" aria-selected={sub === id} className={sub === id ? 'on' : ''} onClick={() => setSub(id)}>{id === 'records' ? 'Records' : 'Reports'}</button>)}
        </div>
        {sub === 'records' && <ExportRows names={names.data?.records ?? []} about={RECORD_ABOUT} labels={RECORD_LABELS} can={can('data.export')} dl={(n) => dl(`/api/export/csv/${n}`, `${n}.csv`)} />}
        {sub === 'reports' && <>
        <div className="row" style={{ marginBottom: 10 }}>
          <label className="muted">From <DateInput value={range.from} onChange={(e) => setRange({ ...range, from: e.target.value })} /></label>
          <label className="muted">To (or as of) <DateInput value={range.to} onChange={(e) => setRange({ ...range, to: e.target.value })} /></label>
          <label className="muted">Income statement and balance sheet <Combobox value={range.basis} onChange={(v) => setRange({ ...range, basis: v })}><option value="accrual">accrual basis</option><option value="cash">cash basis</option></Combobox></label>
        </div>
        <ExportRows names={names.data?.reports ?? []} about={REPORT_ABOUT} labels={REPORT_LABELS} can={can('data.export')} dl={(n) => dl(`/api/export/csv/${n}${qsFor(n) ? '?' + qsFor(n) : ''}`, `${n}.csv`)} dlAs={(n, f) => dl(`/api/export/report/${n}?format=${f}${qsFor(n) ? '&' + qsFor(n) : ''}`, `${n}.${f}`)} />
        </>}
      </FitCard>}
      {tab === 'full' && <div className="card">
        <b>Leave with everything</b>
        <p className="muted" style={{ margin: '4px 0 10px' }}>One ZIP with every record as CSV, the complete audit trail, every attached file as it was stored, a README and a manifest that fingerprints each file. Readable without this program. Owners only.</p>
        <div className="row" style={{ alignItems: 'flex-end' }}>
          <div style={{ minWidth: 260 }}><label className="f">Password (optional)</label>
            <Field bare error={exportWeak ?? undefined}><PasswordInput autoComplete="new-password" placeholder="Leave empty for an unprotected ZIP" value={exportPw} onChange={(e) => setExportPw(e.target.value)} /></Field></div>
          <button className="btn primary" disabled={!can('files.manage') || !!exportWeak} title={can('files.manage') ? '' : 'Only an owner can do this'} onClick={() => (exportPw ? downloadFilePost('/api/export/full', { password: exportPw }, 'books-export.zip.obx') : downloadFile('/api/export/full', 'books-export.zip')).then(() => setExportPw('')).catch((e) => fail(e, setError))}>{exportPw ? 'Download protected export' : 'Download the full export'}</button>
        </div>
        <p className="muted" style={{ margin: '8px 0 0' }}>{exportPw ? 'The file is sealed with this password and can only be opened with it. Keep the password safe: it cannot be recovered.' : 'Without a password the ZIP holds all your records in plain text. Keep it somewhere safe.'}</p>
        {fileEncrypted && !exportPw && <div className="banner warn" role="status" style={{ marginTop: 8 }}><b>This company file is encrypted, but a ZIP without a password is not.</b> Anyone who gets the ZIP can read everything in it. Type a password above to seal it.</div>}
      </div>}
      {tab === 'import' && <div className="card">
        <p className="muted" style={{ margin: '4px 0 10px' }}>The file is checked against the same rules as typing it in. A preview changes nothing. If any row has a problem, nothing is imported.</p>
        <div className="row importrow">
          <div><label className="f">What are you importing?</label>
            <Combobox value={kind} onChange={(v) => { setKind(v); setPreview(null); setDone(null); }}>{Object.keys(info.data ?? {}).map((k) => <option key={k} value={k}>{IMPORT_LABELS[k] ?? k}</option>)}</Combobox></div>
        </div>
        {def && <div className="muted" style={{ marginTop: 8, fontSize: 12 }}>Columns: {def.columns.map((c) => c.required ? `${c.name} (required)` : c.name).join(', ')}. {def.help}</div>}
        <div className="row importrow" style={{ marginTop: 10 }}>
          <div><label className="f">CSV file</label>
            <input ref={fileRef} type="file" accept=".csv,text/csv" hidden onChange={(e) => { void pick(e.target.files?.[0]); e.target.value = ''; }} />
            <div className="filepick">
              <button type="button" className="btn" data-icon="attach" title="Choose a CSV file" aria-label="Choose a CSV file" onClick={() => fileRef.current?.click()}>Choose a CSV file</button>
              <span className={'filename' + (fileName ? '' : ' muted')}>{fileName ? `${fileName} · ${csv.split(/\r?\n/).filter((l) => l.trim()).length - 1} rows` : 'No file chosen'}</span>
            </div></div>
          <div><label className="f">Check</label><button type="button" className="btn" data-icon="check" disabled={busy || !csv || !can('read')} title="Check the file" aria-label="Check the file" onClick={() => call('preview')}>Check the file</button></div>
          {def && <div style={{ marginLeft: 'auto', textAlign: 'right' }}><label className="f">Example</label><button type="button" className="btn" data-icon="download" title="Download an example file" aria-label="Download an example file" onClick={() => {
            const blob = new Blob([def.example], { type: 'text/csv' }); const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = `${kind}-example.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 3000);
          }}>Download an example file</button></div>}
        </div>
        <div className="row importrow" style={{ marginTop: 10 }}>
          <div><button type="button" className="btn addbtn" disabled={!csv} title={csv ? 'Look at what is in the file' : 'Choose a file first'} onClick={() => setShowCsv(true)}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" /></svg>Preview</button></div>
          <div><button className="btn primary addbtn" disabled={busy || !ready} title={ready ? '' : 'Check the file first; it must have no problems'} onClick={() => call('run')}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 16V4M7 9l5-5 5 5M5 20h14" /></svg>Import {preview && ready ? `${preview.created} row${preview.created === 1 ? '' : 's'}` : ''}</button></div>
        </div>
        {showCsv && <CsvPreview name={fileName} csv={csv} onClose={() => setShowCsv(false)} />}
        {preview && (
          <div style={{ marginTop: 10 }}>
            {preview.errors.length === 0 ? <div className="banner ok">All {preview.rows} rows are fine ({preview.created} would be created). Nothing has been changed yet.{preview.preview.length > 0 && <div className="muted">For example: {preview.preview.join(' · ')}</div>}</div>
              : <div className="banner err">{preview.errors.length} problem{preview.errors.length === 1 ? '' : 's'} found. Nothing was imported.</div>}
            {preview.errors.length > 0 && <table style={{ marginTop: 6 }}><thead><tr><th>Row</th><th>Problem</th></tr></thead><tbody>{preview.errors.slice(0, 100).map((e, i) => <tr key={i}><td>{e.row}</td><td>{e.message}</td></tr>)}</tbody></table>}
            {preview.errors.length > 100 && <div className="muted">Showing the first 100.</div>}
          </div>
        )}
      </div>}
    </>
  );
}
