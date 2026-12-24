// A tax return file's screen (PLAN.md MI-68): who is on the return, which companies feed it, what they add up to, and the facts it rests on.
// The engine does the sums and the rules; this lays them out. Linked companies are read as someone signed in to THAT company (see TaxYear.tsx).
import { SortTable } from './SortTable.tsx';
import { Fragment, useCallback, useEffect, useState } from 'react';
import { FILING_STATUSES, hasSpouse, parseAmount, toCanonical } from '@shared';
import { STATE_NAMES } from './taxStates.ts';
import { api, downloadFilePost, savedSignIns, type CompanyFile, type Issue, ApiFailure, type TaxYearReport } from './api.ts';
import { Combobox } from './Combobox.tsx';
import { Field } from './Field.tsx';
import { FitCard } from './FitCard.tsx';
import { DataList } from './DataTable.tsx';
import { Err, type Fmt } from './Sales.tsx';
import { toast } from './Toast.tsx';
import { useCan } from './Auth.tsx';

type Filer = { id: string; role: 'taxpayer' | 'spouse'; name: string };
type Link = { file: string; filerId: string; filerRole: 'taxpayer' | 'spouse'; filerName: string; linkedAt: string };
type Ret = { isReturn: true; taxYear: number; filingStatus: string | null; filers: Filer[]; links: Link[]; facts: number };
type Fact = { key: string; value: string; origin: string; confirmed: boolean; source: string; note: string; setAt: string; setBy: string };
type LinkRead = Link & { name: string | null; status: 'ok' | 'sign_in_needed' | 'not_allowed' | 'not_open'; report?: TaxYearReport };
type Calc = {
  taxYear: number; layoutNote?: string; params: { ok: boolean; verified: boolean; provisional: string | null; unverified: string[]; text: string }; notModeled: string[]; incomplete: string[]; notUsed: string[]; error: string | null;
  nothingBlocks?: boolean; blockers?: Blocker[];
  lines: { key: string; value: string; how: string }[]; rows: { section: string; line: string; label: string; value: string | null; how: string; status: string }[]; warnings: string[];
};
type Blocker = { id: string; kind: 'form' | 'amount' | 'state'; form: string; detail: string; source: string; open: boolean; closedHow: 'set_aside' | 'withdrawn' | null; closedReason: string | null; closedBy: string | null; closedAt: string | null };
type Scenario = { label: string; changes: { key: string; value: string }[]; filingStatus: string | null; rows: { line: string; base: string; whatIf: string; change: string }[]; warnings: string[]; blockers: { form: string; detail: string }[]; notModeled: string[] };
type StepInfo = { id: string; label: string; state: 'done' | 'todo' | 'warn' | 'opt'; note: string };
type ReturnReport = { taxYear: number; filingStatus: string | null; filers: Filer[]; links: LinkRead[]; calculation: Calc; unconfirmed: number; steps: StepInfo[]; stepsNotBuilt: string[] };
type Doc = { filename: string; kind: string; facts: number; importedAt: string; importedBy: string; readBy?: 'text' | 'scan'; notes?: string[] };
type Imported = { name: string; read: boolean; stored: string[]; warnings: string[]; blockers?: number; failed?: string };
const fileBase64 = (f: File) => new Promise<string>((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result).split(',')[1] ?? ''); r.onerror = () => reject(new Error('Could not read the file')); r.readAsDataURL(f); });
const KIND_NAME: Record<string, string> = { w2: 'W-2', '1098': 'Form 1098', '1099-int': 'Form 1099-INT', '1099-div': 'Form 1099-DIV', '1099-r': 'Form 1099-R', composite: "Broker's combined 1099", donation: 'Gift letter (stock)', unsupported: 'Form not computed here' };

export function TaxReturnScreen({ fmt }: { fmt: Fmt }) {
  const w = useCan()('settings.manage');
  const [ret, setRet] = useState<Ret | null>(null);
  const [facts, setFacts] = useState<Fact[]>([]);
  const [read, setRead] = useState<ReturnReport | null>(null);
  const [files, setFiles] = useState<CompanyFile[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [spouse, setSpouse] = useState('');
  const [linkFile, setLinkFile] = useState('');
  const [linkRole, setLinkRole] = useState<'taxpayer' | 'spouse'>('taxpayer');
  const [fact, setFact] = useState({ key: '', value: '', note: '' });
  const [gift, setGift] = useState({ org: '', date: '', ticker: '', shares: '', value: '' });
  const [nec, setNec] = useState({ owner: 'taxpayer', amount: '' });
  const [docs, setDocs] = useState<Doc[]>([]);
  const [imported, setImported] = useState<Imported[]>([]);
  const [busy, setBusy] = useState(false);
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [trial, setTrial] = useState({ key: '', value: '' });
  const [trials, setTrials] = useState<{ key: string; value: string }[]>([]);
  const [trialStatus, setTrialStatus] = useState('');
  const [what, setWhat] = useState<Scenario | null>(null);
  const [page, setPage] = useState('home');
  const iss = (p: string) => issues.find((i) => i.path === p)?.message;
  const fail = (e: unknown) => { if (e instanceof ApiFailure) { setError(e.message); setIssues(e.issues); } else setError('Unexpected error'); };

  const load = useCallback(async () => {
    try {
      const r = await api<Ret>('GET', '/api/tax-return');
      setRet(r);
      setFacts(await api<Fact[]>('GET', '/api/tax-return/facts'));
      setDocs(await api<Doc[]>('GET', '/api/tax-return/documents'));
      setFiles(await api<CompanyFile[]>('GET', '/api/company/files').catch(() => []));
      setRead(await api<ReturnReport>('POST', '/api/tax/return-report', { signIns: savedSignIns() }));
    } catch (e) { fail(e); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  /** Files picked from the computer, one after another: each is read on the engine and its values come back as proposals to confirm. */
  const pick = async (list: FileList | null) => {
    if (!list?.length) return;
    setBusy(true); setError(null); setIssues([]);
    const out: Imported[] = [];
    for (const f of Array.from(list)) {
      try {
        const r = await api<{ read: boolean; stored: string[]; warnings: string[]; blockers?: number }>('POST', '/api/tax-return/documents', { filename: f.name, contentBase64: await fileBase64(f) });
        out.push({ name: f.name, read: r.read, stored: r.stored, warnings: r.warnings, blockers: r.blockers });
      } catch (e) { out.push({ name: f.name, read: false, stored: [], warnings: [], failed: e instanceof ApiFailure ? e.message : 'Unexpected error' }); }
    }
    setImported(out); setBusy(false); await load();
  };
  const act = async (fn: () => Promise<unknown>, ok?: string) => { setError(null); setIssues([]); try { await fn(); if (ok) toast(ok); await load(); } catch (e) { fail(e); } };

  if (!ret) return <><Err msg={error} /><span className="muted">Loading…</span></>;
  const married = hasSpouse(ret.filingStatus);
  const taxpayer = ret.filers.find((f) => f.role === 'taxpayer')!;
  const spouseFiler = ret.filers.find((f) => f.role === 'spouse');
  const linkable = files.filter((f) => f.kind === 'books' && !ret.links.some((l) => l.file === f.file));
  const okLinks = (read?.links ?? []).filter((l) => l.status === 'ok' && l.report);
  const currencies = new Set(okLinks.map((l) => l.report!.company.currency));
  const sum = (xs: string[]) => toCanonical(xs.reduce((t, x) => t + parseAmount(x), 0n));


  /** One question row: a label, what it means, and a field saved as a confirmed fact (a value a person types is confirmed by definition). */
  const ask = (key: string, label: string, help: string, o: { kind?: 'number' | 'select'; options?: [string, string][]; none?: boolean; required?: boolean } = {}) => {
    const cur = facts.find((f) => f.key === key);
    const save = (v: string) => act(() => api('PUT', '/api/tax-return/facts', { key, value: v, note: 'entered on the ' + page + ' step' }));
    const miss = o.required && !(cur && cur.confirmed);
    return (
      <div key={key} className="q">
        <div><b>{label}</b>{cur?.confirmed && <span className="chip posted" style={{ marginLeft: 8 }}>saved</span>}{cur && !cur.confirmed && <span className="chip draft" style={{ marginLeft: 8 }}>not confirmed</span>}</div>
        <div className="row">
          {o.kind === 'select'
            ? <Combobox value={cur?.value ?? ''} disabled={!w} onChange={save} options={[{ value: '', label: 'Choose…', disabled: true }, ...(o.options ?? []).map(([v, l]) => ({ value: v, label: l }))]} />
            : <input key={cur?.value ?? ''} defaultValue={cur?.value ?? ''} disabled={!w} inputMode="decimal" size={14} aria-label={label} onBlur={(e) => { const v = e.target.value.trim(); if (v && v !== cur?.value) void save(v); }} />}
          {o.none && <button type="button" className="btn" disabled={!w} onClick={() => save('0')}>None / 0</button>}
        </div>
        {help && <div className="qhelp">{help}</div>}
        {miss && <div role="alert" className="qwhy">Needs your answer: the return is incomplete without it.</div>}
      </div>);
  };
  const sumOf = (re: RegExp) => facts.filter((f) => re.test(f.key) && f.confirmed).reduce((t, f) => t + parseAmount(f.value), 0n);
  const y = ret.taxYear;
  const steps = read?.steps ?? [];
  const stepOf = (id: string) => steps.find((s) => s.id === id);
  const ids = ['home', ...steps.map((s) => s.id), 'facts'];
  const at = ids.indexOf(page);
  const mark = (s?: StepInfo) => (!s ? '' : s.state === 'done' ? '✓' : s.state === 'warn' ? '!' : s.state === 'todo' ? '•' : '');
  const required = steps.filter((s) => s.state !== 'opt');
  const doneCount = required.filter((s) => s.state === 'done').length;
  const nextStep = steps.find((s) => (s.state === 'todo' || s.state === 'warn') && s.id !== 'results')?.id ?? 'results';
  const lineOf = (k: string) => read?.calculation.lines.find((l) => l.key === k);
  const unconfirmedFacts = facts.filter((f) => !f.confirmed);
  const TILES: [string, string][] = [['9', 'Total income'], ['11', 'AGI'], ['12', 'Deduction'], ['15', 'Taxable income'], ['16', 'Income tax'], ['24', 'Total tax'], ['33', 'Payments'], ['34', 'Refund'], ['37', 'Amount owed']];
  const card = (children: React.ReactNode) => <>{children}</>;

  const openBlockers = (read?.calculation.blockers ?? []).filter((b) => b.open);
  const setAsideBlockers = (read?.calculation.blockers ?? []).filter((b) => !b.open && b.closedHow === 'set_aside');
  /** What blocks the return, each with the way to set it aside: a person's own reason, kept on record and shown in every report. */
  const blockersPanel = (openBlockers.length === 0 && setAsideBlockers.length === 0) ? null : (<>
    <h3 className="setsection">What blocks this return</h3>
    {openBlockers.length > 0 ? <div className="banner warn" role="status"><b>{openBlockers.length} thing{openBlockers.length === 1 ? '' : 's'} this program cannot compute {openBlockers.length === 1 ? 'is' : 'are'} on this return.</b> The return cannot be called complete until each is dealt with elsewhere and then set aside here with your reason.</div>
      : <p className="muted">Nothing blocks the return now. What was set aside is listed below and in every report.</p>}
    {openBlockers.map((b) => (<div key={b.id} className="q">
      <div><b>{b.form}</b></div><div className="qhelp">{b.detail}</div><div className="qhelp">From: {b.source}</div>
      {w && <div className="row"><input aria-label={`Reason for setting aside ${b.form}`} placeholder="Why it can be set aside (at least 10 characters)" size={46} value={reasons[b.id] ?? ''} onChange={(e) => setReasons({ ...reasons, [b.id]: e.target.value })} />
        <button type="button" className="btn" disabled={(reasons[b.id] ?? '').trim().length < 10} aria-label={`Set aside ${b.form}`} onClick={() => act(() => api('POST', '/api/tax-return/blockers/set-aside', { id: b.id, reason: reasons[b.id] }), 'Set aside.')}>Set aside</button></div>}
    </div>))}
    {setAsideBlockers.length > 0 && <details><summary>Set aside by a person ({setAsideBlockers.length})</summary><ul>{setAsideBlockers.map((b) => <li key={b.id}><b>{b.form}</b>: {b.closedReason} <span className="muted">({b.closedBy})</span></li>)}</ul></details>}
  </>);

  const homePage = (<>
    <h3 className="setsection">Progress: {doneCount} of {required.length} steps complete</h3>
    <div className="rbar"><i style={{ width: `${required.length ? (100 * doneCount) / required.length : 0}%` }} /></div>
    <div style={{ marginTop: 10 }}><button type="button" className="btn primary" onClick={() => setPage(nextStep)}>{doneCount ? 'Continue' : 'Start'}: {stepOf(nextStep)?.label ?? 'Results'} →</button></div>
    {openBlockers.length > 0 && <div className="banner warn" role="status" style={{ marginTop: 12 }}><b>{openBlockers.length} open blocker{openBlockers.length === 1 ? '' : 's'}.</b> This return cannot be called complete. <a href="#" onClick={(e) => { e.preventDefault(); setPage('review'); }}>See what blocks it</a>.</div>}
    {read && read.stepsNotBuilt.length > 0 && <div className="banner warn" style={{ marginTop: 12 }}><b>Not in this app yet:</b> {read.stepsNotBuilt.join(', ')}. The return is not complete without them, so a green progress bar here does not mean the return is finished.</div>}
    <h3 className="setsection">Return summary</h3>
    {read?.calculation.error ? <div className="banner warn">{read.calculation.error} <button type="button" className="btn" onClick={() => setPage('basics')}>Set filing status</button></div> : (<>
      <div className="rtiles">
        {TILES.filter(([k]) => lineOf(k) && (parseAmount(lineOf(k)!.value) !== 0n || ['9', '11', '24'].includes(k))).map(([k, n]) => (
          <div key={k} className="rtile"><span>{n}</span><b style={{ color: k === '34' ? 'var(--ok)' : k === '37' ? 'var(--bad)' : undefined }}>{fmt(lineOf(k)!.value)}</b></div>))}
      </div>
      <p className="muted" style={{ fontSize: 12 }}>Working figures only, not a filing-ready return. See Results for what they rest on and what is left out.</p></>)}
    <h3 className="setsection">Needs attention</h3>
    <ul>
      {steps.filter((s) => s.state === 'todo' || s.state === 'warn').map((s) => <li key={s.id}><a href="#" onClick={(e) => { e.preventDefault(); setPage(s.id); }}>{s.label}</a>: <span className="muted">{s.note}</span></li>)}
      {read && read.calculation.warnings.length > 0 && <li><a href="#" onClick={(e) => { e.preventDefault(); setPage('results'); }}>{read.calculation.warnings.length} warning{read.calculation.warnings.length === 1 ? '' : 's'} from the calculation</a></li>}
      {steps.every((s) => s.state === 'done' || s.state === 'opt') && <li className="muted">Every step built so far is complete.</li>}
    </ul>
  </>);

  const wh = sumOf(/^(w2\.\d+\.box2|int\.\d+\.box4|div\.\d+\.box4|r\.\d+\.box4)$/);
  const paymentsPage = card(<>
    <p className="muted">What you already paid toward the {y} tax. This is the biggest swing between "owed" and "refund".</p>
    <p>Withholding found in your confirmed documents (W-2 box 2, 1099 box 4, 1099-R box 4): <b>{fmt(toCanonical(wh))}</b>. Add other withholding (for example on a spouse's income) below only if it is not already listed.</p>
    {ask('payments.estimated', 'Estimated tax payments & other payments (total)', `Federal Form 1040-ES payments for ${y}, any extension payment, and any ${y - 1} overpayment applied to ${y}. Enter 0 if none.`, { none: true, required: true })}
  </>);
  const dedPage = card(<>
    <p className="muted">Itemized deductions are compared against the standard deduction automatically.</p>
    {facts.some((f) => /^1098\.\d+\.box1$/.test(f.key) && f.confirmed) && ask('mortgage.0.avg_balance', `Average mortgage balance during ${y}`, `Interest is deductible only on up to the limit on mortgage debt, so the average balance matters. Average the first-of-month balances (lender statement or online loan history).`, { required: true })}
    {ask('salt.state_estimated', 'State and local estimated income-tax payments made in the year (including a prior-year balance paid in the year)', 'Counts toward the state-and-local-tax (SALT) deduction. W-2 state/local withholding and property taxes are already counted.', { none: true, required: true })}
    {ask('medical.total', 'Unreimbursed medical expenses (total)', 'Only the part above 7.5% of AGI is deductible, usually zero at higher incomes.', { none: true })}
    {ask('charity.cash', 'Cash charitable gifts (total)', 'Gifts of stock are not handled here yet.', { none: true })}
  </>);
  const depPage = card(<>
    <p className="muted">Who you claim as dependents drives the child tax credit and several limits.</p>
    {ask('dependents.children_under_17', `Qualifying children under age 17 at the end of ${y}`, 'Each needs a Social Security number valid for employment. The credit shrinks at higher incomes.', { none: true, required: true })}
    {ask('dependents.other', 'Other dependents (age 17+, students, relatives you support)', 'A smaller credit each, same income phase-out.', { none: true })}
    {lineOf('19') && <p>Credit applied on line 19: <b>{fmt(lineOf('19')!.value)}</b> <span className="muted">{lineOf('19')!.how}</span></p>}
    <p className="muted">Child and dependent care, education credits, saver's credit and energy credits are not modeled yet.</p>
  </>);
  /** Schedule C inputs (port of taxapp's business step): what the linked books say for each owner, 1099-NEC amounts, other receipts and expenses typed by the person. */
  const owners: ['taxpayer' | 'spouse', string][] = [['taxpayer', taxpayer.name], ...(married && spouseFiler ? [['spouse', spouseFiler.name] as ['spouse', string]] : [])];
  const necKeys = facts.filter((f) => /^nec\.\d+\.box1$/.test(f.key));
  const necOwner = (key: string) => (facts.find((f) => f.key === key.replace('.box1', '.owner') && f.confirmed)?.value === 'spouse' ? 'spouse' : 'taxpayer');
  const addNec = () => {
    const n = necKeys.reduce((m, f) => Math.max(m, Number(/^nec\.(\d+)/.exec(f.key)![1]) + 1), 0);
    void act(async () => {
      await api('PUT', '/api/tax-return/facts', { key: `nec.${n}.owner`, value: nec.owner, note: 'entered on the Business income step' });
      await api('PUT', '/api/tax-return/facts', { key: `nec.${n}.box1`, value: nec.amount, note: 'Form 1099-NEC box 1, typed on the Business income step' });
      setNec({ owner: nec.owner, amount: '' });
    }, 'Saved.');
  };
  const businessPage = card(<>
    <p className="muted">Self-employment income is reported on Schedule C. Its profit also bears self-employment tax (Schedule SE) and counts toward the qualified business income deduction.</p>
    {(read?.links ?? []).filter((l) => l.status !== 'ok').length > 0 && <div className="banner warn" role="status"><b>Not every linked company could be read.</b> Their income and expenses are not in these figures until you open them and sign in. See the Basics step.</div>}
    <h3 className="setsection">Form 1099-NEC</h3>
    <p className="muted" style={{ marginTop: 0 }}>Nonemployee compensation, box 1. A reader for this form is not built yet, so type each form here.</p>
    {necKeys.length > 0 && <DataList inline rowKey={(f) => f.key} rows={necKeys} columns={[
      { key: 'form', header: 'Form', cell: (f) => <>1099-NEC #{Number(/^nec\.(\d+)/.exec(f.key)![1]) + 1}</> },
      { key: 'owner', header: 'Belongs to', cell: (f) => <>{necOwner(f.key) === 'spouse' ? spouseFiler?.name ?? 'Spouse' : taxpayer.name}</> },
      { key: 'box1', header: 'Box 1', align: 'right', cell: (f) => <>{fmt(f.value)}{!f.confirmed && <> <span className="chip draft">not confirmed</span></>}</> },
      { key: 'rm', cell: (f) => { const n = /^nec\.(\d+)/.exec(f.key)![1]; return <button type="button" data-icon="trash" className="btn danger" disabled={!w} aria-label={`Remove 1099-NEC #${Number(n) + 1}`} onClick={() => act(async () => { for (const k of [`nec.${n}.box1`, `nec.${n}.owner`]) if (facts.some((x) => x.key === k)) await api('POST', '/api/tax-return/facts/remove', { key: k }); })}>Remove</button>; } },
    ]} />}
    {w && <div className="row" style={{ marginTop: 8 }}>
      <Combobox value={nec.owner} onChange={(v) => setNec({ ...nec, owner: v })} style={{ width: 220 }} options={owners.map(([v, name]) => ({ value: v, label: name }))} />
      <input placeholder="Box 1 amount" aria-label="1099-NEC box 1 amount" inputMode="decimal" size={14} value={nec.amount} onChange={(e) => setNec({ ...nec, amount: e.target.value })} />
      <button type="button" className="btn" disabled={!nec.amount.trim()} onClick={addNec}>Add 1099-NEC</button></div>}
    {owners.map(([who, name]) => {
      const mine = okLinks.filter((l) => l.filerRole === who);
      const booked = mine.length > 0 && mine.some((l) => [l.report!.totals.businessIncome, l.report!.totals.cogs, l.report!.totals.businessExpenses].some((v) => parseAmount(v) !== 0n));
      const tag = who === 'spouse' ? ' (spouse)' : '';
      const cLine = lineOf(`C${tag}`); const seLine = lineOf(`SE${tag}`);
      return (<div key={who}>
        <h3 className="setsection">{name}{tag}</h3>
        {booked && <p className="muted" style={{ marginTop: 0 }}>From the linked books: income <b>{fmt(sum(mine.map((l) => l.report!.totals.businessIncome)))}</b>, cost of goods <b>{fmt(sum(mine.map((l) => l.report!.totals.cogs)))}</b>, expenses <b>{fmt(sum(mine.map((l) => l.report!.totals.businessExpenses)))}</b>. If a 1099-NEC is higher than the income in the books, the 1099 amount is used.</p>}
        {ask(`bus.receipts.${who}`, `Other business receipts${tag}` + (booked ? ' not in your books' : ''), booked ? 'Added on top of the income in your books. Enter 0 if none.' : 'Business income that has no 1099-NEC: 1099-K or 1099-MISC amounts, cash and card sales. Enter 0 if none.', { none: true })}
        {ask(`bus.expenses.${who}`, `${booked ? 'Additional business' : 'Total business'} expenses${tag}` + (booked ? ' not in your books' : ''), booked ? 'Added on top of the expenses in your books, for example the home-office deduction. Enter 0 if none.' : 'Everything deductible on Schedule C lines 8 to 27 (supplies, software, travel, home office, vehicle, depreciation). Without it all receipts are taxed as profit.', { none: true, required: !booked && (stepOf('business')?.state === 'todo') })}
        {cLine && <p>Schedule C profit{tag}: <b>{fmt(cLine.value)}</b> <span className="muted">{cLine.how}</span></p>}
        {seLine && <p>Self-employment tax{tag}: <b>{fmt(seLine.value)}</b> <span className="muted">{seLine.how}</span></p>}
      </div>);
    })}
    {lineOf('SE tax') && <p>Self-employment tax in total (Schedule 2 line 4): <b>{fmt(lineOf('SE tax')!.value)}</b>. Half of it, <b>{fmt(lineOf('Sch1-15')?.value ?? '0')}</b>, is deducted from income (Schedule 1 line 15).</p>}
    <p className="muted">Not modeled: depreciation, home office and vehicle detail (enter their total in expenses), at-risk and hobby-loss limits, several businesses per person (one Schedule C each).</p>
  </>);
  /** Stock given to charity (port of taxapp's gift list): each gift is a set of donation.N facts; the deduction itself comes from the fair market value answer. */
  const giftNums = [...new Set(facts.map((f) => /^donation\.(\d+)\./.exec(f.key)?.[1]).filter((n): n is string => !!n))].sort((a, b) => Number(a) - Number(b));
  const gv = (n: string, k: string) => facts.find((f) => f.key === `donation.${n}.${k}`)?.value ?? '';
  const addGift = () => {
    const n = giftNums.reduce((m, x) => Math.max(m, Number(x) + 1), 0);
    void act(async () => {
      const put = (k: string, v: string) => api('PUT', '/api/tax-return/facts', { key: `donation.${n}.${k}`, value: v, note: 'entered on the Investments & gifts step' });
      await put('type', 'stock'); await put('org', gift.org.trim());
      if (gift.date) await put('date', gift.date);
      if (gift.ticker.trim()) await put('ticker', gift.ticker.trim());
      if (gift.shares.trim()) await put('shares', gift.shares.trim());
      if (gift.value.trim()) await put('stated_value', gift.value.trim());
      setGift({ org: '', date: '', ticker: '', shares: '', value: '' });
    }, 'Saved.');
  };
  const giftsNow = giftNums.filter((n) => gv(n, 'type') === 'stock');
  const investPage = card(<>
    <p className="muted">Gains and losses from selling investments, losses carried over from last year, and stock given to charity. The readers for brokerage statements (Form 1099-B) and gift letters are not built yet, so these are typed from your own forms.</p>
    <div className="banner warn" role="status"><b>Check the totals against your Form 1099-B or Form 8949.</b> Only the net totals are used here. Sales whose cost basis the broker did not report to the IRS need your own records of the cost.</div>
    <h3 className="setsection">Sales of investments {y}</h3>
    {ask('capgain.short', 'Net short-term gain or loss (held one year or less)', 'The total from Form 8949 / Schedule D for assets held one year or less. Enter a loss as a negative number, for example -1200. Capital gain distributions on Form 1099-DIV box 2a are counted separately.', { none: true, required: true })}
    {ask('capgain.long', 'Net long-term gain or loss (held more than one year)', 'The same, for assets held more than one year. Gains here are taxed at the lower capital gain rates.', { none: true, required: true })}
    <h3 className="setsection">Capital loss carried over from {y - 1}</h3>
    {ask('carryover.capital_loss_short', 'Short-term capital loss carryover', `From the Capital Loss Carryover Worksheet in last year's Schedule D instructions (enter it as a positive number). Reduces this year's short-term gains.`, { none: true, required: true })}
    {ask('carryover.capital_loss_long', 'Long-term capital loss carryover', 'The long-term part of the same worksheet, as a positive number.', { none: true, required: true })}
    {(lineOf('D-carry-st') || lineOf('D-carry-lt')) && <p>Capital loss carried to next year: short-term <b>{fmt(lineOf('D-carry-st')?.value ?? '0')}</b>, long-term <b>{fmt(lineOf('D-carry-lt')?.value ?? '0')}</b> <span className="muted">(at most 3,000 of net loss is deducted each year, 1,500 if married filing separately; the rest carries forward)</span></p>}
    <h3 className="setsection">Stock given to charity</h3>
    <p className="muted" style={{ marginTop: 0 }}>Only shares held <b>more than one year</b> are supported: their full fair market value is deductible, within 30% of AGI. Shares held a year or less are limited to your cost and are not supported here, so do not enter them.</p>
    {giftsNow.length > 0 && <DataList inline rowKey={(n) => n} rows={giftsNow} columns={[
      { key: 'org', header: 'Charity', sort: 'text', value: (n) => gv(n, 'org'), cell: (n) => <>{gv(n, 'org') || '?'}</> },
      { key: 'date', header: 'Date', sort: 'date', value: (n) => gv(n, 'date'), cell: (n) => <>{gv(n, 'date')}</> },
      { key: 'ticker', header: 'Ticker', sort: 'text', value: (n) => gv(n, 'ticker'), cell: (n) => <>{gv(n, 'ticker')}</> },
      { key: 'shares', header: 'Shares', align: 'right', cell: (n) => <>{gv(n, 'shares')}</> },
      { key: 'val', header: 'Value stated by charity', align: 'right', cell: (n) => <>{gv(n, 'stated_value') ? fmt(gv(n, 'stated_value')) : ''}</> },
      { key: 'rm', cell: (n) => <button type="button" data-icon="trash" className="btn danger" disabled={!w} aria-label={`Remove gift to ${gv(n, 'org') || n}`} onClick={() => act(async () => { for (const f of facts.filter((x) => x.key.startsWith(`donation.${n}.`))) await api('POST', '/api/tax-return/facts/remove', { key: f.key }); })}>Remove</button> },
    ]} />}
    {w && <div className="row" style={{ marginTop: 8, alignItems: 'flex-start', flexWrap: 'wrap' }}>
      <input placeholder="Charity" aria-label="Charity" value={gift.org} onChange={(e) => setGift({ ...gift, org: e.target.value })} style={{ width: 180 }} />
      <input type="date" aria-label="Date of the gift" value={gift.date} onChange={(e) => setGift({ ...gift, date: e.target.value })} />
      <input placeholder="Ticker" aria-label="Ticker" value={gift.ticker} onChange={(e) => setGift({ ...gift, ticker: e.target.value })} size={8} />
      <input placeholder="Shares" aria-label="Shares" inputMode="decimal" value={gift.shares} onChange={(e) => setGift({ ...gift, shares: e.target.value })} size={8} />
      <input placeholder="Value stated" aria-label="Value stated by the charity" inputMode="decimal" value={gift.value} onChange={(e) => setGift({ ...gift, value: e.target.value })} size={10} />
      <button type="button" className="btn" disabled={!gift.org.trim()} onClick={addGift}>Add stock gift</button></div>}
    {giftsNow.length > 0 && ask('charity.stock_ltcg_fmv', 'Fair market value of all the gifted shares (held more than one year)', 'The average of the day\'s high and low price on the transfer date, times the shares, added up over all gifts. The charity\'s own figure may differ. Noncash gifts over 500 need Form 8283.', { required: true })}
    <p className="muted">Not modeled: wash sales you must work out yourself, the foreign tax credit (foreign tax shown on a 1099 is not credited), Form 8949 lot detail, gifts of property other than stock, short-term gifts.</p>
  </>);
  const stateFact = facts.find((f) => f.key === 'taxpayer.state');
  const statePage = card(<>
    <p className="muted">The state where you lived in {y}. This program computes no state return. It does not say whether a state taxes your income either, because that could not be confirmed from the states' own official pages. Whatever state you choose becomes a blocker that stays on the return until you set it aside with your reason (for example that you prepare the state return in the state's own software).</p>
    <div className="q"><div><b>State of residence</b>{stateFact?.confirmed && <span className="chip posted" style={{ marginLeft: 8 }}>saved</span>}</div>
      <div className="row"><Combobox value={stateFact?.value ?? ''} disabled={!w} onChange={(v) => act(() => api('PUT', '/api/tax-return/facts', { key: 'taxpayer.state', value: v, note: 'entered on the State return step' }))}
        options={[{ value: '', label: 'Choose…', disabled: true }, ...Object.entries(STATE_NAMES).map(([c, n]) => ({ value: c, label: n }))]} /></div>
      {!stateFact?.confirmed && <div role="alert" className="qwhy">Needs your answer: the return is incomplete without it.</div>}</div>
    {openBlockers.filter((b) => b.kind === 'state').length > 0 && blockersPanel}
    <p className="muted">Income earned in a state other than the one you live in (wages, rental, a business) can need a return in that state too. That is not checked here.</p>
  </>);
  const hsaW = sumOf(/^w2\.\d+\.box12\.w$/);
  const retPage = card(<>
    <h3 className="setsection" style={{ marginTop: 6 }}>Health savings account</h3>
    {hsaW > 0n ? (<>
      <p className="muted">W-2 box 12 code W shows HSA contributions of <b>{fmt(toCanonical(hsaW))}</b> (employer plus payroll). The yearly limit is shared between spouses and is higher for people 55 or older.</p>
      {ask('hsa.coverage', `HSA coverage type for ${y}`, '', { kind: 'select', options: [['self', 'Self-only'], ['family', 'Family']], required: true })}
      {ask('hsa.direct_contributions', 'Other HSA contributions by you or your spouse (not through payroll)', 'Count contributions to any HSA by either spouse, including a spouse\'s employer.', { none: true })}
      {ask('hsa.catchup_persons', 'People age 55+ with an HSA (0, 1 or 2)', '', { none: true })}
    </>) : <p className="muted">No HSA contributions found on a confirmed W-2.</p>}
    <h3 className="setsection">Retirement distributions (Form 1099-R)</h3>
    <p className="muted">Form 1099-R can be read from a document (Documents step). Its check boxes (taxable amount not determined, total distribution, IRA/SEP/SIMPLE) are not read from a document: if one is checked, enter it on the All facts page. A distribution code other than 1, 2, 7 and G, or an amount in boxes 3, 5, 6, 8, 9b or 10, blocks the return.</p>
    {facts.filter((f) => /^r\.\d+\.box1$/.test(f.key)).map((f) => { const n = /^r\.(\d+)/.exec(f.key)![1]; const g = (k: string) => facts.find((x) => x.key === `r.${n}.${k}`); return (<p key={f.key}>1099-R #{Number(n) + 1}: gross <b>{fmt(f.value)}</b>, taxable <b>{g('box2a') ? fmt(g('box2a')!.value) : 'not read'}</b>, withheld <b>{g('box4') ? fmt(g('box4')!.value) : '0'}</b>, code <b>{g('code')?.value ?? '?'}</b>{!f.confirmed && <> <span className="chip draft">not confirmed</span></>}</p>); })}
  </>);
  const docsPage = card(<>
        <h3 className="setsection">Documents</h3>
        <p className="muted" style={{ marginTop: 0 }}>Pick tax forms from this computer (PDF). A page that is a scan or a photo is read by the text recognition built into this computer, where there is one, and every value read that way says so. They are read here, on this computer; only the values are kept, each with where on the page it was read, and nothing counts until you confirm it. The documents themselves are not stored in this file.</p>
        {w && <label className="btn" style={{ display: 'inline-block', cursor: busy ? 'wait' : 'pointer' }}>{busy ? 'Reading…' : 'Pick documents…'}
          <input type="file" accept="application/pdf,.pdf" multiple disabled={busy} style={{ display: 'none' }} onChange={(e) => { const l = e.target.files; void pick(l).then(() => { e.target.value = ''; }); }} /></label>}
        {imported.length > 0 && <ul style={{ marginTop: 10 }}>{imported.map((i) => (<li key={i.name}><b>{i.name}</b>: {i.failed ? i.failed : i.read ? `${i.stored.length} value${i.stored.length === 1 ? '' : 's'} read, waiting for your confirmation on the Review step${i.blockers ? `; ${i.blockers} thing${i.blockers === 1 ? '' : 's'} that cannot be computed here ${i.blockers === 1 ? 'was' : 'were'} found and block the return` : ''}` : 'nothing was read'}
          {i.warnings.length > 0 && <ul>{i.warnings.map((x) => <li key={x} className="muted">{x}</li>)}</ul>}</li>))}</ul>}
        {docs.length > 0 && <div style={{ marginTop: 10 }}><DataList inline rowKey={(d) => d.filename + d.importedAt} rows={docs} columns={[
          { key: 'file', header: 'Document', sort: 'text', value: (d) => d.filename, cell: (d) => <>{d.filename}</> },
          { key: 'form', header: 'Form', sort: 'text', value: (d) => KIND_NAME[d.kind] ?? d.kind, cell: (d) => <>{KIND_NAME[d.kind] ?? d.kind}{d.readBy === 'scan' && <> <span className="chip draft">read from a scan</span></>}</> },
          { key: 'vals', header: 'Values', align: 'right', sort: 'number', value: (d) => d.facts, cell: (d) => <>{d.facts}</> },
          { key: 'read', header: 'Read', className: 'muted', sort: 'date', value: (d) => d.importedAt, cell: (d) => <>{d.importedAt.slice(0, 10)} by {d.importedBy}</> },
        ]} /></div>}
  </>);
  const reviewPage = card(<>
    {married && [...new Set(facts.map((f) => /^w2\.(\d+)\.box1$/.exec(f.key)?.[1]).filter((n): n is string => !!n))].map((n) =>
      ask(`w2.${n}.owner`, `Whose is W-2 #${Number(n) + 1}?`, 'On a married return each W-2 belongs to one of you.', { kind: 'select', options: [['taxpayer', taxpayer.name], ...(spouseFiler ? [['spouse', spouseFiler.name] as [string, string]] : [])], required: true }))}
    {unconfirmedFacts.length === 0 ? <p className="muted">{facts.length ? 'Everything on the return is confirmed.' : 'Nothing has been read yet. Pick documents on the Documents step.'}</p> : (<>
      <div className="banner warn" role="status"><b>{unconfirmedFacts.length} value{unconfirmedFacts.length === 1 ? '' : 's'} read from documents wait for your confirmation.</b> The calculation leaves them out until you confirm them. Check each against its document.
        {w && <div style={{ marginTop: 8 }}><button type="button" className="btn" onClick={() => act(() => api('POST', '/api/tax-return/facts/confirm', { keys: unconfirmedFacts.map((f) => f.key) }), 'Confirmed')}>Confirm all {unconfirmedFacts.length}</button></div>}</div>
      <p className="muted" style={{ marginTop: 8 }}>The documents themselves are not kept in this file, so the page cannot be shown beside its values here. Each value says which file, page and box it was read from: open that file on your computer to check it.</p>
      {[...new Set(unconfirmedFacts.map((f) => docs.find((d) => f.source.startsWith(d.filename + ' '))?.filename ?? ''))].map((name) => {
        const d = docs.find((x) => x.filename === name);
        const mine = unconfirmedFacts.filter((f) => (docs.find((x) => f.source.startsWith(x.filename + ' '))?.filename ?? '') === name);
        const failed = (d?.notes ?? []).filter((n) => /CHECK FAILED/.test(n));
        return (<div key={name || 'other'} style={{ marginTop: 12 }}>
          <h3 className="setsection">{name || 'Typed or from other sources'}{d && <span className="muted" style={{ fontWeight: 400 }}> {KIND_NAME[d.kind] ?? d.kind}</span>}{d?.readBy === 'scan' && <> <span className="chip draft">read from a scan: check every digit</span></>}</h3>
          {failed.length > 0 && <div className="banner warn" role="alert"><b>{failed.length} check{failed.length === 1 ? '' : 's'} failed on this document.</b> A figure was read two ways and they disagree, so at least one is wrong.<ul>{failed.map((n) => <li key={n}>{n}</li>)}</ul></div>}
          {(d?.notes ?? []).filter((n) => !/CHECK FAILED/.test(n)).length > 0 && <details><summary>What the reading said ({(d?.notes ?? []).filter((n) => !/CHECK FAILED/.test(n)).length})</summary><ul>{(d?.notes ?? []).filter((n) => !/CHECK FAILED/.test(n)).map((n) => <li key={n} className="muted">{n}</li>)}</ul></details>}
          <DataList inline rowKey={(f) => f.key} rows={mine} columns={[
            { key: 'key', header: 'Value', sort: 'text', value: (f) => f.key, cell: (f) => <code>{f.key}</code> },
            { key: 'val', header: 'Amount', cell: (f) => <>{f.value}</> },
            { key: 'src', header: 'Where it was read', className: 'muted', cell: (f) => <>{f.source}</> },
            { key: 'act', header: w ? <button type="button" className="btn" aria-label={`Confirm all ${mine.length} values from ${name || 'other sources'}`} onClick={() => act(() => api('POST', '/api/tax-return/facts/confirm', { keys: mine.map((f) => f.key) }), 'Confirmed')}>Confirm these {mine.length}</button> : undefined, cell: (f) => <><button type="button" className="btn" disabled={!w} aria-label={`Confirm ${f.key}`} onClick={() => act(() => api('POST', '/api/tax-return/facts/confirm', { keys: [f.key] }))}>Confirm</button> <button type="button" data-icon="trash" className="btn danger" disabled={!w} aria-label={`Remove ${f.key}`} onClick={() => act(() => api('POST', '/api/tax-return/facts/remove', { key: f.key }))}>Remove</button></> },
          ]} /></div>);
      })}</>)}
    {blockersPanel}
  </>);
  const basicsPage = card(<>
        <h3 className="setsection" style={{ marginTop: 6 }}>Who is on the return</h3>
        <div className="grid2">
          <div><label className="f">Filing status</label>
            <Combobox value={ret.filingStatus ?? ''} disabled={!w} onChange={(v) => act(() => api('PUT', '/api/tax-return/filing-status', { filingStatus: v }), 'Filing status saved.')}
              options={[{ value: '', label: 'Not chosen yet', disabled: true }, ...FILING_STATUSES.map((s) => ({ value: s.key, label: s.label }))]} />
            {iss('filingStatus') && <div role="alert" style={{ color: 'var(--bad)', fontSize: 12 }}>{iss('filingStatus')}</div>}</div>
          <div><label className="f">Taxpayer</label>
            <Field bare error={iss('name')}><input defaultValue={taxpayer.name} key={taxpayer.name} disabled={!w} style={{ width: '100%' }}
              onBlur={(e) => { const v = e.target.value.trim(); if (v && v !== taxpayer.name) void act(() => api('PUT', '/api/tax-return/filer', { role: 'taxpayer', name: v }), 'Saved.'); }} /></Field></div>
          {married && (
            <div><label className="f">Spouse</label>
              {spouseFiler
                ? <div className="row"><input defaultValue={spouseFiler.name} key={spouseFiler.name} disabled={!w} style={{ flex: 1 }}
                    onBlur={(e) => { const v = e.target.value.trim(); if (v && v !== spouseFiler.name) void act(() => api('PUT', '/api/tax-return/filer', { role: 'spouse', name: v }), 'Saved.'); }} />
                    <button type="button" data-icon="trash" className="btn danger" disabled={!w} title="Remove the spouse (not possible while a company is linked to them)" aria-label="Remove the spouse"
                      onClick={() => act(() => api('DELETE', '/api/tax-return/spouse'))}>Remove</button></div>
                : <div className="row"><input placeholder="Spouse's name" value={spouse} disabled={!w} style={{ flex: 1 }} onChange={(e) => setSpouse(e.target.value)} />
                    <button type="button" className="btn" disabled={!w || !spouse.trim()} onClick={() => act(async () => { await api('PUT', '/api/tax-return/filer', { role: 'spouse', name: spouse }); setSpouse(''); })}>Add spouse</button></div>}
            </div>)}
        </div>

        <h3 className="setsection">Companies that feed this return</h3>
        <p className="muted" style={{ marginTop: 0 }}>Each linked company is read for tax year {ret.taxYear} only when it is open and you are signed in to it in this window. Each is tagged with whose it is.</p>
        <DataList inline rowKey={(l) => l.file} rows={read?.links ?? ret.links.map((l): LinkRead => ({ ...l, name: null, status: 'not_open' }))} empty="No company is linked yet." columns={[
          { key: 'co', header: 'Company', cell: (l) => <>{l.name ?? l.file}</> },
          { key: 'who', header: 'Belongs to', cell: (l) => <>{l.filerName} <span className="muted">({l.filerRole})</span></> },
          { key: 'read', header: 'Read', cell: (l) => l.status === 'ok' ? <span className="chip posted">read</span>
            : l.status === 'sign_in_needed' ? <span className="chip draft" title="Switch to this company and sign in, then come back">sign in to include</span>
            : l.status === 'not_allowed' ? <span className="chip rev">not allowed</span> : <span className="chip draft" title="Open this company from the company list">not open</span> },
          { key: 'rm', cell: (l) => <button type="button" data-icon="x" className="btn" disabled={!w} aria-label={`Unlink ${l.name ?? l.file}`} title="Stop using this company for the return" onClick={() => act(() => api('POST', '/api/tax-return/links/remove', { file: l.file }))}>Unlink</button> },
        ]} />
        {w && (
          <div className="row" style={{ marginTop: 10 }}>
            <Combobox value={linkFile} onChange={setLinkFile} style={{ minWidth: 260 }} options={[{ value: '', label: linkable.length ? 'Choose a company…' : 'No other company to link', disabled: true }, ...linkable.map((f) => ({ value: f.file, label: f.name ?? f.file }))]} />
            <Combobox value={linkRole} onChange={(v) => setLinkRole(v as 'taxpayer' | 'spouse')} style={{ width: 200 }}
              options={[{ value: 'taxpayer', label: `${taxpayer.name} (taxpayer)` }, ...(spouseFiler ? [{ value: 'spouse', label: `${spouseFiler.name} (spouse)` }] : [])]} />
            <button type="button" className="btn" disabled={!linkFile} onClick={() => act(async () => { await api('POST', '/api/tax-return/links', { file: linkFile, role: linkRole }); setLinkFile(''); })}>Link company</button>
          </div>)}

        {okLinks.length > 0 && (<>
          <h3 className="setsection">What the linked companies add up to</h3>
          {currencies.size > 1 && <div className="banner warn">These companies use different currencies, so no total is shown across them.</div>}
          <SortTable>
            <thead><tr><th>Company</th><th>Belongs to</th><th className="num">Business income</th><th className="num">Business expenses</th><th className="num">Business profit</th><th className="num">Other income</th><th className="num">Deductions (Sch. A)</th></tr></thead>
            <tbody>
              {okLinks.map((l) => (
                <tr key={l.file}><td>{l.name}</td><td>{l.filerName}</td>
                  <td className="num">{fmt(l.report!.totals.businessIncome)}</td><td className="num">{fmt(sum([l.report!.totals.cogs, l.report!.totals.businessExpenses]))}</td>
                  <td className="num">{fmt(l.report!.totals.businessNet)}</td><td className="num">{fmt(l.report!.totals.personalIncome)}</td><td className="num">{fmt(l.report!.totals.personalDeductions)}</td></tr>))}
              {currencies.size === 1 && okLinks.length > 1 && (
                <tr><td colSpan={2}><b>Together</b></td>
                  {(['businessIncome', 'businessExpenses', 'businessNet', 'personalIncome', 'personalDeductions'] as const).map((k) =>
                    <td key={k} className="num"><b>{fmt(sum(okLinks.map((l) => k === 'businessExpenses' ? sum([l.report!.totals.cogs, l.report!.totals.businessExpenses]) : l.report!.totals[k])))}</b></td>)}</tr>)}
            </tbody>
          </SortTable>
          {okLinks.flatMap((l) => l.report!.warnings).length > 0 && <ul className="muted">{okLinks.flatMap((l) => l.report!.warnings).map((x) => <li key={x}>{x}</li>)}</ul>}
        </>)}
  </>);
  const runWhatIf = async () => {
    setError(null); setIssues([]);
    try { setWhat(await api<Scenario>('POST', '/api/tax/return-scenario', { signIns: savedSignIns(), changes: trials, ...(trialStatus ? { filingStatus: trialStatus } : {}) })); }
    catch (e) { setWhat(null); fail(e); }
  };
  const resultsPage = card(<>
        {read && <Working calc={read.calculation} fmt={fmt} unconfirmed={read.unconfirmed} />}
        {blockersPanel}
        <h3 className="setsection">Take the return out of the app</h3>
        <p className="muted" style={{ marginTop: 0 }}>One file with every line and how it was worked out, every blocker (open and set aside), every fact with where it came from and whether it is confirmed, and every rule not applied. It says it is a working paper, not a return to file.</p>
        <div className="row">{([['json', 'Everything (JSON)', 'return.json'], ['lines_csv', 'Lines (spreadsheet)', 'return-lines.csv'], ['facts_csv', 'Facts (spreadsheet)', 'return-facts.csv']] as const).map(([f, label, name]) =>
          <button key={f} type="button" data-icon="download" className="btn" onClick={() => void downloadFilePost('/api/tax/return-export', { format: f, signIns: savedSignIns() }, `${y}-${name}`).catch((e) => fail(e))}>{label}</button>)}</div>
        <h3 className="setsection">What if</h3>
        <p className="muted" style={{ marginTop: 0 }}>Try a value, or another filing status, and see which lines move. Nothing is saved and this is not your return.</p>
        <div className="row" style={{ flexWrap: 'wrap' }}>
          <input aria-label="What-if fact" placeholder="Fact, e.g. w2.0.box1" value={trial.key} onChange={(e) => setTrial({ ...trial, key: e.target.value })} style={{ width: 200 }} />
          <input aria-label="What-if value" placeholder="Value" value={trial.value} onChange={(e) => setTrial({ ...trial, value: e.target.value })} style={{ width: 140 }} />
          <button type="button" className="btn" disabled={!trial.key.trim() || !trial.value.trim()} onClick={() => { setTrials([...trials.filter((t) => t.key !== trial.key.trim()), { key: trial.key.trim(), value: trial.value.trim() }]); setTrial({ key: '', value: '' }); }}>Add to what-if</button>
          <Combobox value={trialStatus} onChange={setTrialStatus} style={{ width: 240 }} options={[{ value: '', label: 'Same filing status' }, ...FILING_STATUSES.map((f) => ({ value: f.key, label: f.label }))]} />
          <button type="button" className="btn primary" disabled={!trials.length && !trialStatus} onClick={() => void runWhatIf()}>Work it out</button>
          {(what || trials.length > 0 || trialStatus) && <button type="button" className="btn" onClick={() => { setWhat(null); setTrials([]); setTrialStatus(''); }}>Clear</button>}</div>
        {issues.length > 0 && <ul role="list" aria-label="Why the what-if was refused">{issues.map((i) => <li key={i.path + i.message}>{i.message}</li>)}</ul>}
        {trials.length > 0 && <p className="muted">Trying: {trials.map((t) => `${t.key} = ${t.value}`).join('; ')}</p>}
        {what && (<div role="region" aria-label="What-if result">
          <div className="banner warn"><b>{what.label}</b> {what.filingStatus && <>Filing status tried: {FILING_STATUSES.find((f) => f.key === what.filingStatus)?.label ?? what.filingStatus}. </>}It carries the same blockers and the same rules not applied as the return.</div>
          <DataList inline rowKey={(r) => r.line} rows={what.rows} columns={[
            { key: 'line', header: 'Line', cell: (r) => <>{r.line}</> },
            { key: 'base', header: 'Your return', align: 'right', cell: (r) => <>{fmt(r.base)}</> },
            { key: 'if', header: 'What if', align: 'right', cell: (r) => <>{fmt(r.whatIf)}</> },
            { key: 'chg', header: 'Change', align: 'right', cell: (r) => <>{fmt(r.change)}</> },
          ]} />
          {what.blockers.length > 0 && <p className="muted">{what.blockers.length} open blocker{what.blockers.length === 1 ? '' : 's'} still apply.</p>}
        </div>)}
  </>);
  const factsPage = card(<>
        <h3 className="setsection">Facts this return rests on</h3>
        <p className="muted" style={{ marginTop: 0 }}>A value you type is confirmed by you, with the note you give. Values read from documents join this list and wait for your confirmation.</p>
        <DataList inline rowKey={(f) => f.key} rows={facts} empty="No facts yet." columns={[
          { key: 'key', header: 'Fact', sort: 'text', value: (f) => f.key, cell: (f) => <code>{f.key}</code> },
          { key: 'val', header: 'Value', cell: (f) => <>{f.value}</> },
          { key: 'src', header: 'Source', sort: 'text', value: (f) => f.source, cell: (f) => <>{f.source}{!f.confirmed && <> <span className="chip draft">not confirmed</span></>}</> },
          { key: 'note', header: 'Note', className: 'muted', cell: (f) => <>{f.note}</> },
          { key: 'act', cell: (f) => <>{!f.confirmed && <button type="button" className="btn" disabled={!w} aria-label={`Confirm ${f.key}`} onClick={() => act(() => api('POST', '/api/tax-return/facts/confirm', { keys: [f.key] }))}>Confirm</button>} <button type="button" data-icon="trash" className="btn danger" disabled={!w} aria-label={`Remove ${f.key}`} title="Remove this fact" onClick={() => act(() => api('POST', '/api/tax-return/facts/remove', { key: f.key }))}>Remove</button></> },
        ]} />
        {w && (
          <div className="row" style={{ marginTop: 10, alignItems: 'flex-start' }}>
            <Field bare error={iss('key')}><input placeholder="taxpayer.dob" aria-label="Fact" value={fact.key} onChange={(e) => setFact({ ...fact, key: e.target.value })} style={{ width: 200 }} /></Field>
            <Field bare error={iss('value')}><input placeholder="Value" aria-label="Value" value={fact.value} onChange={(e) => setFact({ ...fact, value: e.target.value })} style={{ width: 200 }} /></Field>
            <Field bare error={iss('note')}><input placeholder="Note (where it comes from)" aria-label="Note" value={fact.note} onChange={(e) => setFact({ ...fact, note: e.target.value })} style={{ width: 260 }} /></Field>
            <button type="button" className="btn" disabled={!fact.key.trim() || !fact.value.trim()} onClick={() => act(async () => { await api('PUT', '/api/tax-return/facts', fact); setFact({ key: '', value: '', note: '' }); })}>Save fact</button>
          </div>)}
  </>);
  const pages: Record<string, React.ReactNode> = { home: homePage, basics: basicsPage, documents: docsPage, review: reviewPage, business: businessPage, payments: paymentsPage, deductions: dedPage, dependents: depPage, retirement: retPage, investments: investPage, state: statePage, results: resultsPage, facts: factsPage };
  const titles: Record<string, string> = { home: 'Home', facts: 'All facts', ...Object.fromEntries(steps.map((s) => [s.id, s.label])) };

  return (
    <FitCard always>
      <div className="rhead"><b>Tax return {ret.taxYear}</b></div>
      <Err msg={error} />
      <div className="rbody">
        <div className="rsteps" role="navigation" aria-label="Return steps">
          {ids.map((id) => { const s = stepOf(id); return (
            <button key={id} type="button" className={'rstep' + (page === id ? ' on' : '') + (id === 'facts' ? ' sep' : '')} aria-current={page === id ? 'page' : undefined} onClick={() => setPage(id)}>
              <span>{titles[id] ?? id}</span><span className={'rmark ' + (s?.state ?? '')} title={s?.note}>{mark(s)}</span></button>); })}
        </div>
        <div className="rpage">
          <div className="rcontent">
            <h2>{titles[page] ?? 'Home'}</h2>
            {pages[page] ?? homePage}
          </div>
          {at > 0 && at < ids.length - 1 && <div className="rnav">
            <button type="button" className="btn" onClick={() => setPage(ids[at - 1])}>← {titles[ids[at - 1]]}</button>
            {ids[at + 1] !== 'facts' ? <button type="button" className="btn primary" onClick={() => setPage(ids[at + 1])}>{titles[ids[at + 1]]} →</button> : <span />}</div>}
        </div>
      </div>
    </FitCard>
  );
}

/** The Form 1040 working view. It is never shown without what it is not: unverified parameters, rules left out, companies not read. */
function Working({ calc, fmt, unconfirmed }: { calc: Calc; fmt: Fmt; unconfirmed: number }) {
  const sections = [...new Set(calc.rows.map((r) => r.section))];
  return (
    <>
      <h3 className="setsection">Form 1040 working view</h3>
      <div className="banner warn"><b>Not a filing-ready return.</b> This is a working calculation. {calc.params.text}
        {calc.params.provisional && <> <b>Provisional figures:</b> {calc.params.provisional}</>}
        {calc.params.unverified.length > 0 && <> The tax figures it uses (brackets, deductions, limits) have not yet been checked against the IRS sources, so do not rely on any amount below until they have been. Unverified: {calc.params.unverified.join(', ')}.</>}</div>
      {unconfirmed > 0 && <div className="banner warn" role="alert"><b>{unconfirmed} value{unconfirmed === 1 ? '' : 's'} read from documents {unconfirmed === 1 ? 'is' : 'are'} not confirmed and left out of this calculation.</b> The amounts below are incomplete until you confirm them (see Documents below).</div>}
      {calc.incomplete.map((m) => <div key={m} className="banner warn">{m}</div>)}
      {calc.error && <div className="banner warn" role="alert">{calc.error}</div>}
      {!calc.error && (
        <SortTable>
          <thead><tr><th>Line</th><th>Description</th><th className="num">Amount</th><th>How it was worked out</th></tr></thead>
          <tbody>
            {sections.map((sec) => (<Fragment key={sec}>
              <tr><td colSpan={4}><b>{sec}</b></td></tr>
              {calc.rows.filter((r) => r.section === sec).map((r) => (
                <tr key={r.line + r.label}><td>{r.line}</td><td>{r.label}</td>
                  <td className="num">{r.value === null ? <span className="muted" title="Outside what this calculation supports. This is not zero.">not computed</span> : fmt(r.value)}</td>
                  <td className="muted" style={{ fontSize: 12 }}>{r.how}</td></tr>))}
            </Fragment>))}
          </tbody>
        </SortTable>)}
      {!calc.error && calc.layoutNote && <p className="muted" style={{ fontSize: 12 }}>{calc.layoutNote}</p>}
      {calc.notUsed.map((m) => <div key={m} className="banner warn">{m}</div>)}
      {calc.warnings.length > 0 && <><b>Warnings</b><ul>{calc.warnings.map((w) => <li key={w}>{w}</li>)}</ul></>}
      <details style={{ marginTop: 8 }}><summary>Rules of the tax law this calculation does not apply ({calc.notModeled.length})</summary>
        <ul>{calc.notModeled.map((m) => <li key={m}>{m}</li>)}</ul></details>
    </>
  );
}
