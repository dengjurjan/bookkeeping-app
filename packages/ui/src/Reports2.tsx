// The M6 reports. They only display what the engine returns, and each shows the engine's own proof that it ties to the books.
import { RowToggle, SortTable } from './SortTable.tsx';
import { useState } from 'react';
import { FitCard } from './FitCard.tsx';
import { DateInput } from './dates.tsx';
import type { CashFlow, CashFlowLine, EquityStatement, SalesTaxSummary } from './api.ts';
import { AccrualOnly, Err, useGet, type Fmt } from './Sales.tsx';

const qs = (o: Record<string, string | undefined>) => {
  const p = Object.entries(o).filter(([, v]) => v).map(([k, v]) => `${k}=${encodeURIComponent(v!)}`).join('&');
  return p ? '?' + p : '';
};

function Range({ r, setR, shown, onRefresh }: { r: { from?: string; to?: string }; setR: (v: { from?: string; to?: string }) => void; shown?: { from: string; to: string } | null; onRefresh: () => void }) {
  return (<>
    <label className="muted">From <DateInput value={r.from ?? shown?.from ?? ''} onChange={(e) => setR({ ...r, from: e.target.value })} /></label>
    <label className="muted">To <DateInput value={r.to ?? shown?.to ?? ''} onChange={(e) => setR({ ...r, to: e.target.value })} /></label>
    <button data-icon="refresh" title="Refresh" aria-label="Refresh" className="btn" onClick={onRefresh}>Refresh</button>
  </>);
}
const Rule = () => <tr><td colSpan={3}><hr style={{ border: 0, borderTop: '1px solid var(--line)' }} /></td></tr>;
const Proof = ({ ok, good, bad }: { ok: boolean; good: string; bad: string }) => ok ? <span className="chip posted">{good}</span> : <span className="chip rev">{bad}</span>;

// ================================================================== cash flow

// a function, not a component, so that SortTable sees its rows. Folded, the heading carries the total, as on the income statement.
const cfSection = ({ title, lines, total, fmt, totalLabel, open, toggle }: { title: string; lines: CashFlowLine[]; total: string; fmt: Fmt; totalLabel: string; open: boolean; toggle: () => void }) => (<>
  <tr><td colSpan={2} style={{ paddingTop: 14 }}><RowToggle open={open} onClick={toggle}><b>{title}</b></RowToggle></td><td className="num" style={{ paddingTop: 14 }}>{!open && <b>{fmt(total)}</b>}</td></tr>
  {open && <>
    {lines.length === 0 && <tr><td colSpan={3} className="muted">Nothing in this period</td></tr>}
    {lines.map((l) => <tr key={(l.accountId ?? 'ni') + l.name}><td style={{ width: 70 }}>{l.code}</td><td>{l.kind === 'net_income' ? l.name : `Change in ${l.name}`}</td><td className="num">{fmt(l.amount)}</td></tr>)}
    <tr><td /><td><b>{totalLabel}</b></td><td className="num"><b>{fmt(total)}</b></td></tr>
  </>}
</>);

export function CashFlowView({ fmt }: { fmt: Fmt }) {
  const [r, setR] = useState<{ from?: string; to?: string }>({});
  const q = useGet<CashFlow>('/api/reports/cash-flow' + qs(r));
  const d = q.data;
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set()); // every section starts closed
  const fold = (key: string) => ({ open: opened.has(key), toggle: () => setOpened((cur) => { const next = new Set(cur); if (!next.delete(key)) next.add(key); return next; }) });
  return (
    <FitCard>
      <div className="row"><b>Cash flow statement</b><AccrualOnly why="A cash-basis cash flow statement has not been built." /><span className="spacer" /><Range r={r} setR={setR} shown={d} onRefresh={q.reload} /></div>
      <Err msg={q.error} />
      {d && (<div className="scrolltable">
        <SortTable>
          <thead><tr><th style={{ width: 70 }}>Code</th><th>Account</th><th className="num">Amount</th></tr></thead>
          <tbody>
            {cfSection({ title: 'Operating activities', lines: d.operating.lines, total: d.operating.total, totalLabel: 'Cash from operating activities', fmt, ...fold('operating') })}
            {cfSection({ title: 'Investing activities', lines: d.investing.lines, total: d.investing.total, totalLabel: 'Cash from investing activities', fmt, ...fold('investing') })}
            {cfSection({ title: 'Financing activities', lines: d.financing.lines, total: d.financing.total, totalLabel: 'Cash from financing activities', fmt, ...fold('financing') })}
          </tbody>
          {/* not part of the body, so sorting leaves these where they are */}
          <tfoot>
            <Rule />
            <tr><td /><td><b>Net change in cash</b></td><td className="num"><b>{fmt(d.netChange)}</b></td></tr>
            <tr><td /><td>Cash at the start</td><td className="num">{fmt(d.openingCash)}</td></tr>
            <tr><td /><td><b>Cash at the end</b></td><td className="num"><b>{fmt(d.closingCash)}</b></td></tr>
            <tr><td /><td>Cash accounts in the ledger</td><td className="num">{fmt(d.ledgerClosingCash)} <Proof ok={d.agrees} good="agrees" bad="does not agree" /></td></tr>
          </tfoot>
        </SortTable>
        <p className="muted" style={{ marginBottom: 0 }}>
          {d.cashAccounts.length === 0 ? 'No account is classed as cash yet. Set the cash flow class on the Accounts screen. ' : `Cash accounts: ${d.cashAccounts.map((a) => `${a.code} ${a.name}`).join(', ')}. `}
          Indirect method: net income plus the movement of every other account, grouped by the cash flow class set on the Accounts screen.
        </p>
      </div>)}
    </FitCard>
  );
}

// ================================================================== equity statement

export function EquityStatementView({ fmt }: { fmt: Fmt }) {
  const [r, setR] = useState<{ from?: string; to?: string }>({});
  const [cash, setCash] = useState(false);
  const q = useGet<EquityStatement>('/api/reports/equity-statement' + qs({ ...r, basis: cash ? 'cash' : undefined }));
  const d = q.data;
  return (
    <FitCard>
      <div className="row"><b>Statement of owner's equity</b>
        <div className="tabs" role="tablist" aria-label="Basis">
          <button type="button" role="tab" aria-selected={!cash} className={!cash ? 'on' : ''} onClick={() => setCash(false)}>Accrual</button>
          <button type="button" role="tab" aria-selected={cash} className={cash ? 'on' : ''} onClick={() => setCash(true)}>Cash basis</button>
        </div>
        {cash && <span className="chip draft" title="Cash basis is a management view. It is not generally accepted accounting principles (GAAP).">Not GAAP</span>}
        <span className="spacer" /><Range r={r} setR={setR} shown={d} onRefresh={q.reload} /></div>
      <Err msg={q.error} />
      {d && (<div className="scrolltable">
        <table style={{ marginTop: 8 }}><tbody>
          <tr><td><b>Equity at the start</b></td><td className="num"><b>{fmt(d.openingEquity)}</b></td></tr>
          <tr><td>Net income for the period</td><td className="num">{fmt(d.netIncome)}</td></tr>
        </tbody></table>
        {d.accounts.length > 0 && (
          <SortTable style={{ marginTop: 10 }}>
            <thead><tr><th>Equity account</th><th className="num">Balance at the start</th><th className="num">Added</th><th className="num">Taken out</th></tr></thead>
            <tbody>{d.accounts.map((a) => <tr key={a.accountId}><td>{a.code} · {a.name}</td><td className="num">{fmt(a.opening)}</td><td className="num">{fmt(a.increase)}</td><td className="num">{fmt(a.decrease)}</td></tr>)}</tbody>
          </SortTable>
        )}
        <table style={{ marginTop: 10 }}><tbody>
          <tr><td>Contributions less withdrawals and other changes</td><td className="num">{fmt(d.otherChanges)}</td></tr>
          <tr><td><b>Equity at the end</b></td><td className="num"><b>{fmt(d.closingEquity)}</b></td></tr>
          <tr><td>Equity on the balance sheet</td><td className="num">{fmt(d.ledgerClosingEquity)} <Proof ok={d.agrees} good="agrees" bad="does not agree" /></td></tr>
        </tbody></table>
        <p className="muted" style={{ marginBottom: 0 }}>Year-end closing entries are left out of the movements, so the result does not depend on when a year was closed. The start includes earnings not yet closed to equity.</p>
      </div>)}
    </FitCard>
  );
}

// ================================================================== sales tax

export function SalesTaxView({ fmt }: { fmt: Fmt }) {
  const [r, setR] = useState<{ from?: string; to?: string }>({});
  const q = useGet<SalesTaxSummary>('/api/reports/sales-tax' + qs(r));
  const d = q.data;
  return (
    <FitCard>
      <div className="row"><b>Sales tax summary</b><AccrualOnly why="Tax is counted when a document is posted. When sales tax is due on a cash basis depends on the tax rules that apply to you, which this program does not decide." /><span className="spacer" /><Range r={r} setR={setR} shown={d} onRefresh={q.reload} /></div>
      <Err msg={q.error} />
      {d && (<div className="scrolltable">
        <SortTable style={{ marginTop: 8 }}>
          <thead><tr><th>Tax rate</th><th className="num">Taxable sales</th><th className="num">Tax charged</th><th className="num">Credit memos</th><th className="num">Tax credited</th><th className="num">Net taxable</th><th className="num">Net tax due</th></tr></thead>
          <tbody>
            {d.rates.length === 0 && <tr><td colSpan={7} className="muted">No taxed sales in this period.</td></tr>}
            {d.rates.map((t) => <tr key={t.rateId}><td>{t.name} ({t.ratePercent}%)</td><td className="num">{fmt(t.taxableSales)}</td><td className="num">{fmt(t.taxCharged)}</td><td className="num">{fmt(t.creditNet)}</td><td className="num">{fmt(t.creditTax)}</td><td className="num">{fmt(t.netTaxable)}</td><td className="num"><b>{fmt(t.netTax)}</b></td></tr>)}
            <tr><td><b>Total</b></td><td className="num"><b>{fmt(d.totals.taxableSales)}</b></td><td className="num"><b>{fmt(d.totals.taxCharged)}</b></td><td className="num"><b>{fmt(d.totals.creditNet)}</b></td><td className="num"><b>{fmt(d.totals.creditTax)}</b></td><td className="num"><b>{fmt(d.totals.netTaxable)}</b></td><td className="num"><b>{fmt(d.totals.netTax)}</b></td></tr>
            <tr><td className="muted">Sales with no tax</td><td className="num">{fmt(d.notTaxed.sales)}</td><td /><td className="num">{fmt(d.notTaxed.creditNet)}</td><td /><td className="num">{fmt(d.notTaxed.net)}</td><td /></tr>
          </tbody>
        </SortTable>
        <div style={{ marginTop: 14 }}>
          <b>Proof that it ties to the tax accounts</b>
          <SortTable style={{ marginTop: 6 }}>
            <thead><tr><th>Tax account</th><th className="num">From documents</th><th className="num">In the ledger</th><th className="num">Other entries (payments to the authority…)</th><th /></tr></thead>
            <tbody>{d.reconciliation.map((a) => <tr key={a.accountId}><td>{a.code} · {a.name}</td><td className="num">{fmt(a.reported)}</td><td className="num">{fmt(a.ledger)}</td><td className="num">{fmt(a.otherEntries)}</td><td><Proof ok={a.agrees} good="agrees" bad="does not agree" /></td></tr>)}</tbody>
          </SortTable>
        </div>
        <p className="muted" style={{ marginBottom: 0 }}>Accrual basis: tax is counted when a document is posted. A voided document is counted on its own date and reversed on the date it was voided. Whether a sale is taxable at all is your call and the authority's.</p>
      </div>)}
    </FitCard>
  );
}
