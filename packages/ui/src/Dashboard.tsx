import { SortTable } from './SortTable.tsx';
import { useEffect, useRef, useState } from 'react';
import { useFit } from './fit.ts';
import { fd } from './dates.tsx';
import { Combobox } from './Combobox.tsx';
import { AccrualOnly, useGet } from './Sales.tsx';
import { Notify } from './Toast.tsx';

type Aging = { current: string; days1to30: string; days31to60: string; days61to90: string; over90: string };
type Side = { owed: string; overdue: string; overdueCount: number; aging: Aging };
type Dash = {
  asOf: string; today: string; period: { key: PeriodKey; from: string; to: string }; cash: string;
  receivables: Side; payables: Side;
  yearToDate: { revenue: string; expenses: string; netIncome: string };
  months: { month: string; revenue: string; expenses: string; netIncome: string }[];
  attention: { draftDocuments: number; recurringDue: number; bankUndecided: number; bankReversed: number };
};
type PeriodKey = 'this_month' | 'this_quarter' | 'this_year' | 'last_month' | 'last_quarter' | 'last_year';
const PERIODS: { key: PeriodKey; label: string; group: string; noun: string }[] = [
  { key: 'this_month', label: 'Month', group: 'Current', noun: 'this month' }, { key: 'this_quarter', label: 'Quarter', group: 'Current', noun: 'this quarter' }, { key: 'this_year', label: 'Year to date', group: 'Current', noun: 'this year' },
  { key: 'last_month', label: 'Month', group: 'Previous', noun: 'last month' }, { key: 'last_quarter', label: 'Quarter', group: 'Previous', noun: 'last quarter' }, { key: 'last_year', label: 'Year', group: 'Previous', noun: 'last year' }];
const PERIOD_OPTIONS = PERIODS.map((p) => ({ value: p.key, label: p.label, group: p.group, display: `${p.group} · ${p.label}` })); // the box is as wide as what it says now, so Refresh sits right beside it
import { textWidth } from './textWidth.ts';
type Fmt = (v: string) => string;
type Go = (t: string, p?: unknown) => void;

// Figures come from the engine already worked out. The only arithmetic here is scaling marks to the chart's size.
const num = (v: string) => Number(v);
/** A balance above zero is good news, below zero is bad news, exactly zero is neither. */
/** Money still owed either way (to you or by you) is outstanding: bad news until it is settled to zero. */
const outstandingState = (v: string): 'bad' | undefined => (num(v) !== 0 ? 'bad' : undefined);
const balanceState = (v: string): 'good' | 'bad' | undefined => (num(v) > 0 ? 'good' : num(v) < 0 ? 'bad' : undefined);
const isZero = (v: string) => num(v) === 0;

/** Round the top of an axis up to a clean number (1, 2, 5 times a power of ten) and split it into steps. */
function niceScale(min: number, max: number, steps = 4): { lo: number; hi: number; ticks: number[] } {
  const span = Math.max(max - min, 1e-9);
  const raw = span / steps;
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 5, 10].map((m) => m * pow).find((s) => s >= raw) ?? 10 * pow;
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const ticks: number[] = [];
  for (let t = lo; t <= hi + step / 2; t += step) ticks.push(Math.round(t / step) * step);
  return { lo, hi, ticks };
}
const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
const monthShort = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', timeZone: 'UTC' });
const monthLong = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });
const day = (d: string) => fd(d); // the company's date format

function Tile({ label, value, exact, note, tone, side, state, open }: { label: string; value: string; exact?: string; note?: React.ReactNode; tone?: 'warn'; side?: React.ReactNode; state?: 'good' | 'bad'; open?: { to: string; go: () => void } }) {
  return (
    <div className={'tile' + (state ? ' ' + state : '') + (open ? ' link' : '')}>
      {open
        ? <button className="tilelabel tilelink" title={`Open ${open.to}`} onClick={open.go}>{label}</button> // stretched over the whole tile, so the tile is the click target
        : <div className="tilelabel">{label}</div>}
      <div className="tilemain">
        <div className="tilevalue" title={exact}>{(() => { const m = /^(-?)(\D+?)(\d.*)$/.exec(value); return m ? <>{m[1]}<span className="cur">{m[2]}</span>{m[3]}</> : value; })()}</div>
        {side && <div className="tileside">{side}</div>}
      </div>
      {note && <div className={'tilenote' + (tone === 'warn' ? ' warn' : '')}>{note}</div>}
    </div>
  );
}

// ---------------------------------------------------------------- revenue and expenses by month
const ML = 56, MR = 12, MT = 12, MB = 30;
/** Until the chart has been measured: the size it was designed at. */
const DEFAULT_W = 760, DEFAULT_H = 290;

type NetPoint = { x: number; v: number };
/** The net income line cut into straight pieces that each lie wholly above zero ('pos'), below it ('neg'), or on it ('flat'). */
function netSegments(pts: NetPoint[]): { tone: 'pos' | 'neg' | 'flat'; pts: [NetPoint, NetPoint] }[] {
  const tone = (v: number) => (v > 0 ? 'pos' : v < 0 ? 'neg' : 'flat') as 'pos' | 'neg' | 'flat';
  const out: { tone: 'pos' | 'neg' | 'flat'; pts: [NetPoint, NetPoint] }[] = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i], b = pts[i + 1];
    if (a.v * b.v < 0) {
      const z = { x: a.x + (b.x - a.x) * (a.v / (a.v - b.v)), v: 0 };
      out.push({ tone: tone(a.v), pts: [a, z] }, { tone: tone(b.v), pts: [z, b] });
    } else out.push({ tone: a.v !== 0 ? tone(a.v) : tone(b.v), pts: [a, b] });
  }
  return out;
}

function MonthsChart({ months, fmt }: { months: Dash['months']; fmt: Fmt }) {
  const [hot, setHot] = useState<number | null>(null);
  // The chart takes the room it is given, in real pixels (so text keeps its size), and redraws when that room changes.
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: DEFAULT_W, h: DEFAULT_H });
  useEffect(() => {
    const el = box.current; if (!el) return;
    const measure = () => { const r = el.getBoundingClientRect(); if (r.width > 0 && r.height > 0) setSize((s) => (Math.round(r.width) === s.w && Math.round(r.height) === s.h ? s : { w: Math.round(r.width), h: Math.round(r.height) })); };
    measure();
    const ro = new ResizeObserver(measure); ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const W = size.w, H = Math.max(size.h, 100);
  const vals = months.flatMap((m) => [num(m.revenue), num(m.expenses), num(m.netIncome)]);
  if (vals.every((v) => v === 0)) return <p className="muted" style={{ margin: '14px 0 4px' }}>Nothing was posted in these 12 months. Revenue and expenses will show here as entries, invoices and bills are posted.</p>;
  const { lo, hi, ticks } = niceScale(Math.min(0, ...vals), Math.max(0, ...vals));
  const pw = W - ML - MR, ph = H - MT - MB;
  const y = (v: number) => MT + ph - ((v - lo) / (hi - lo)) * ph;
  const band = pw / months.length;
  const bw = Math.min(18, band * 0.3);
  const gap = 2; // the surface-coloured space between neighbouring bars
  const zero = y(0);
  // a bar grows from the zero line; only the data end is rounded
  const bar = (cx: number, v: number) => {
    const top = y(v), r = Math.min(4, Math.abs(top - zero) / 2, bw / 2);
    if (Math.abs(top - zero) < 0.5) return '';
    const x0 = cx, x1 = cx + bw;
    return v >= 0
      ? `M${x0},${zero}V${top + r}Q${x0},${top} ${x0 + r},${top}H${x1 - r}Q${x1},${top} ${x1},${top + r}V${zero}Z`
      : `M${x0},${zero}V${top - r}Q${x0},${top} ${x0 + r},${top}H${x1 - r}Q${x1},${top} ${x1},${top - r}V${zero}Z`;
  };
  const m = hot === null ? null : months[hot];
  const tipLeft = hot === null ? 0 : ((ML + band * hot + band / 2) / W) * 100;
  return (
    <div className="chartwrap" ref={box}>
      <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} role="img" aria-label="Revenue and expenses for each of the last 12 months. A table follows." className="chart">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={ML} x2={W - MR} y1={y(t)} y2={y(t)} className={t === 0 ? 'axis' : 'grid'} />
            <text x={ML - 8} y={y(t) + 4} textAnchor="end" className="tick">{compact.format(t)}</text>
          </g>
        ))}
        {months.map((mo, i) => {
          const cx = ML + band * i + band / 2;
          return (
            <g key={mo.month} className={hot === i ? 'col hot' : 'col'}>
              {hot === i && <rect x={ML + band * i} y={MT} width={band} height={ph} className="hotband" />}
              <path d={bar(cx - bw - gap / 2, num(mo.revenue))} className={'bar rev' + (num(mo.revenue) < 0 ? ' neg' : '')} />
              <path d={bar(cx + gap / 2, num(mo.expenses))} className={'bar exp' + (num(mo.expenses) < 0 ? ' neg' : '')} />
              <text x={cx} y={H - 10} textAnchor="middle" className="tick">{monthShort(mo.month)}{mo.month.endsWith('-01') || i === 0 ? ` ’${mo.month.slice(2, 4)}` : ''}</text>
              <rect x={ML + band * i} y={MT} width={band} height={ph + MB} className="hit" tabIndex={0}
                aria-label={`${monthLong(mo.month)}: revenue ${fmt(mo.revenue)}, expenses ${fmt(mo.expenses)}`}
                onPointerEnter={() => setHot(i)} onPointerMove={() => setHot(i)} onPointerLeave={() => setHot(null)} onFocus={() => setHot(i)} onBlur={() => setHot(null)} />
            </g>
          );
        })}
        {/* net income: one thin line on the same scale as the bars, green with a green tint above zero, red with a red tint below it.
            A stretch that crosses zero is split exactly where it crosses. */}
        {netSegments(months.map((mo, i) => ({ x: ML + band * i + band / 2, v: num(mo.netIncome) }))).map((sg, n) => {
          const [p, q] = sg.pts;
          return (
            <g key={n}>
              {sg.tone !== 'flat' && <path d={`M${p.x},${y(p.v)}L${q.x},${y(q.v)}L${q.x},${zero}L${p.x},${zero}Z`} className={'netarea ' + sg.tone} />}
              <path d={`M${p.x},${y(p.v)}L${q.x},${y(q.v)}`} className={'netline ' + sg.tone} />
            </g>
          );
        })}
        {months.map((mo, i) => <circle key={mo.month} cx={ML + band * i + band / 2} cy={y(num(mo.netIncome))} r={hot === i ? 4.5 : 3.5} className={'netdot ' + (num(mo.netIncome) > 0 ? 'pos' : num(mo.netIncome) < 0 ? 'neg' : 'flat')} />)}
      </svg>
      {m && (
        <div className="tip" style={{ left: `${Math.min(Math.max(tipLeft, 14), 86)}%` }} role="status">
          <div className="tiptitle">{monthLong(m.month)}</div>
          <div className="tiprow"><span className="key rev" /><b>{fmt(m.revenue)}</b><span>Revenue</span></div>
          <div className="tiprow"><span className="key exp" /><b>{fmt(m.expenses)}</b><span>Expenses</span></div>
          <div className="tiprow net"><span className="key netkey" /><b>{fmt(m.netIncome)}</b><span>Net income</span></div>
          {(num(m.revenue) < 0 || num(m.expenses) < 0) && <div className="tipnote">A negative amount means credits (a reversal, refund or credit note) outweighed charges that month.</div>}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- aging as horizontal bars
const AGES: [keyof Aging, string][] = [['current', 'Not yet due'], ['days1to30', '1 to 30 days late'], ['days31to60', '31 to 60 days late'], ['days61to90', '61 to 90 days late'], ['over90', 'Over 90 days late']];

function AgingBars({ aging, fmt, tone }: { aging: Aging; fmt: Fmt; tone: 'rev' | 'exp' }) {
  const max = Math.max(...AGES.map(([k]) => num(aging[k])), 0);
  return (
    <div className="agebars">
      {AGES.map(([k, label]) => (
        <div className="agerow" key={k} title={`${label}: ${fmt(aging[k])}`}>
          <span className="agelabel">{label}</span>
          <span className="agetrack"><span className={'agebar ' + tone} style={{ width: max > 0 ? `${Math.max((num(aging[k]) / max) * 100, isZero(aging[k]) ? 0 : 1.5)}%` : 0 }} /></span>
          <span className="ageval">{fmt(aging[k])}</span>
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- the page
export function Dashboard({ fmt, compact, headline, go }: { fmt: Fmt; compact: Fmt; headline: Fmt; go: Go }) {
  const [period, setPeriod] = useState<PeriodKey>('this_year');
  const { data: d, error, reload } = useGet<Dash>(`/api/dashboard?period=${period}`);
  const [side, setSide] = useState<'ar' | 'ap'>('ar');
  const frame = useRef<HTMLDivElement>(null);
  // Keep the figures current: when the window comes back into view, and once a minute while it is open.
  useEffect(() => {
    const again = () => { if (document.visibilityState === 'visible') reload(); };
    document.addEventListener('visibilitychange', again);
    const t = window.setInterval(again, 60_000);
    return () => { document.removeEventListener('visibilitychange', again); window.clearInterval(t); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useFit(frame, 320, !!d); // the page takes the window's height: the chart stretches, the cards below stay in view
  if (!d) return <><h1 className="sronly">Dashboard</h1><Notify kind="err" message={error} />{!error && <span className="muted">Loading…</span>}</>;
  const noun = PERIODS.find((p) => p.key === d.period.key)!.noun;
  const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
  const past = d.asOf < d.today; // the figures are those of an earlier day, so the lists they open (as they are today) would not match
  const items: { key: string; text: React.ReactNode; open?: () => void; label?: string }[] = [];
  if (d.receivables.overdueCount > 0) items.push({ key: 'ar', text: <><b>{d.receivables.overdueCount}</b> overdue invoice{d.receivables.overdueCount === 1 ? '' : 's'} ({fmt(d.receivables.overdue)})</>, open: past ? undefined : () => go('reports', { report: 'ar' }), label: 'Receivables aging' });
  if (d.payables.overdueCount > 0) items.push({ key: 'ap', text: <><b>{d.payables.overdueCount}</b> overdue bill{d.payables.overdueCount === 1 ? '' : 's'} ({fmt(d.payables.overdue)})</>, open: past ? undefined : () => go('reports', { report: 'ap' }), label: 'Payables aging' });
  if (d.attention.recurringDue > 0) items.push({ key: 'rec', text: <><b>{d.attention.recurringDue}</b> recurring item{d.attention.recurringDue === 1 ? '' : 's'} due to be created</>, open: () => go('recurring'), label: 'Open recurring' });
  if (d.attention.bankUndecided > 0) items.push({ key: 'bank', text: <><b>{d.attention.bankUndecided}</b> bank line{d.attention.bankUndecided === 1 ? '' : 's'} waiting for a decision</>, open: () => go('bank', { view: 'waiting' }), label: 'Open bank' });
  if (d.attention.bankReversed > 0) items.push({ key: 'bankrev', text: <><b>{d.attention.bankReversed}</b> bank line{d.attention.bankReversed === 1 ? '' : 's'} whose entry was reversed</>, open: () => go('bank', { view: 'waiting' }), label: 'Open bank' });
  if (d.attention.draftDocuments > 0) items.push({ key: 'dr', text: <><b>{d.attention.draftDocuments}</b> draft{d.attention.draftDocuments === 1 ? '' : 's'} waiting to be posted</> });
  return (
    <div ref={frame} className="dashframe">
      <h1 className="sronly">Dashboard</h1>
      <div className="row dashhead"><p className="sub">Posted figures as of {day(d.asOf)}. {past ? `Balances are those of that day; ${noun} runs ${day(d.period.from)} to ${day(d.period.to)}.` : `${cap(noun)} runs from ${day(d.period.from)}.`}</p><AccrualOnly why="Its figures come from the books as posted." /><span className="spacer" /><label className="periodpick"><Combobox value={period} onChange={(v) => setPeriod(v as PeriodKey)} aria-label="Period" width={textWidth(PERIOD_OPTIONS.find((o) => o.value === period)!.display) + 3} options={PERIOD_OPTIONS} /></label><button className="iconbtn" onClick={reload} title="Refresh" aria-label="Refresh"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36" /><path d="M21 3v6h-6" /></svg></button></div>
      <Notify kind="err" message={error} />

      <div className="tiles">
        <Tile label="Cash & Bank" value={headline(d.cash)} exact={fmt(d.cash)} state={balanceState(d.cash)} open={past ? undefined : { to: 'Cash flow', go: () => go('reports', { report: 'cf' }) }} />
        <Tile label="Owed to you" value={headline(d.receivables.owed)} exact={fmt(d.receivables.owed)} state={outstandingState(d.receivables.owed)} open={past ? undefined : { to: 'Receivables aging', go: () => go('reports', { report: 'ar' }) }} />
        <Tile label="You owe" value={headline(d.payables.owed)} exact={fmt(d.payables.owed)} state={outstandingState(d.payables.owed)} open={past ? undefined : { to: 'Payables aging', go: () => go('reports', { report: 'ap' }) }} />
        <Tile label={`Net income ${noun}`} value={headline(d.yearToDate.netIncome)} exact={fmt(d.yearToDate.netIncome)} state={balanceState(d.yearToDate.netIncome)} open={past ? undefined : { to: 'Income statement', go: () => go('reports', { report: 'is' }) }} side={<><div className="rev" title={`Revenue ${noun}: ${fmt(d.yearToDate.revenue)}`} aria-label={`Revenue ${compact(d.yearToDate.revenue)}`}><svg className="arrow" viewBox="0 0 12 12" width="11" height="11" aria-hidden="true"><path d="M6 10V2M2.5 5.5 6 2l3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg><b>{compact(d.yearToDate.revenue)}</b></div><div className="exp" title={`Expenses ${noun}: ${fmt(d.yearToDate.expenses)}`} aria-label={`Expenses ${compact(d.yearToDate.expenses)}`}><svg className="arrow" viewBox="0 0 12 12" width="11" height="11" aria-hidden="true"><path d="M6 2v8M2.5 6.5 6 10l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg><b>{compact(d.yearToDate.expenses)}</b></div></>} />
      </div>

      <div className="card chartcard">
        <div className="row"><b>Revenue and expenses</b><span className="muted">{past ? `12 months to ${monthLong(d.asOf.slice(0, 7))}` : 'last 12 months'}</span><span className="spacer" />
          <span className="legend"><span className="key rev" />Revenue</span><span className="legend"><span className="key exp" />Expenses</span><span className="legend"><span className="key netkey" />Net income</span></div>
        <p className="muted chartcaption">Each month shows what came in (revenue) and what went out (expenses). Bars grow upward from the line; the line is net income, revenue less expenses.{d.months.some((m) => num(m.revenue) < 0 || num(m.expenses) < 0) && <> A hollow bar below the line is a negative month: credits such as a reversed entry or a refund outweighed charges.</>}</p>
        <MonthsChart months={d.months} fmt={fmt} />
        <details className="tableview">
          <summary>Show as a table</summary>
          <SortTable>
            <thead><tr><th>Month</th><th className="num">Revenue</th><th className="num">Expenses</th><th className="num">Net income</th></tr></thead>
            <tbody>{d.months.map((m) => <tr key={m.month}><td>{monthLong(m.month)}</td><td className="num">{fmt(m.revenue)}</td><td className="num">{fmt(m.expenses)}</td><td className="num">{fmt(m.netIncome)}</td></tr>)}</tbody>
          </SortTable>
        </details>
      </div>

      <div className="twocol">
        <div className="card">
          <div className="row">
            <div className="tabs" role="tablist" aria-label="Receivables and payables by age">
              {([['ar', 'Owed to you'], ['ap', 'You owe']] as const).map(([k, label]) => (
                <button key={k} role="tab" aria-selected={side === k} className={side === k ? 'on' : ''} onClick={() => setSide(k)}>{label}</button>
              ))}
            </div>
            <span className="spacer" />{!past && <button className="linkbtn" onClick={() => go('reports', { report: side })}>Open report</button>}
          </div>
          <div role="tabpanel">
            <div className="muted" style={{ margin: '8px 0 4px' }}>{side === 'ar' ? 'Owed to you' : 'You owe'}, by how late{past ? ` on ${day(d.asOf)}` : ''}</div>
            <AgingBars aging={(side === 'ar' ? d.receivables : d.payables).aging} fmt={fmt} tone={side === 'ar' ? 'rev' : 'exp'} />
          </div>
        </div>
        <div className="card">
          <b>Needs your attention</b>
          {items.length === 0
            ? <p className="muted" style={{ margin: '8px 0 0' }}>Nothing is overdue, due or waiting. You are up to date.</p>
            : <ul className="attention">{items.map((i) => <li key={i.key}><span>{i.text}</span>{i.open && <button className="btn" onClick={i.open}>{i.label}</button>}</li>)}</ul>}
        </div>
      </div>
    </div>
  );
}
