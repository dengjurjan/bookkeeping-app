// The Form 1040 calculation, ported line by line from taxapp's engine.py (Python, Decimal). Facts in, traced lines and warnings out.
// Pure: no I/O, no clock. Every amount is an exact decimal (see decimal.ts), so the result and the explanation text match the original.
//
// What differs from taxapp, on purpose:
//   - Business figures from the books arrive as `business` (read from the linked companies' tax categories, MI-66) instead of taxapp's
//     own reader of QuickBooks reports; the Schedule C rules applied to them are the same.
//   - Lines are kept in a Map, because JavaScript objects reorder keys like "7" and "10".
// The tax parameters are data (params.ts) and are UNVERIFIED until a person checks them; this file holds no tax figure.
import { D, Dec, max2, min2, r0, sumD } from './decimal.ts';
import * as params from './params.ts';
import type { Pack } from './packs.ts';

export type Facts = Record<string, unknown>;
export type Line = { value: Dec; how: string };
export type Lines = Map<string, Line>;
/** Per owner, what the books say for the year: receipts, cost of goods and the other deductible expenses (all positive amounts). */
export type Business = { owners: Partial<Record<'taxpayer' | 'spouse', { income: Dec; deductible: Dec; cogs: Dec }>>; notes: string[] };

const SUPPORTED = new RegExp(
  '^(taxpayer\\.|w2\\.\\d+\\.box(1|2|5|6|17|19)$|w2\\.\\d+\\.box(3|4|16|18)$|w2\\.\\d+\\.box12\\.(D|DD)$|' +
  'mortgage\\.\\d+\\.origination_date$|spouse\\.(dob|blind|dependent|ssn_valid|no_income_no_return_not_dependent)$|(tips|overtime)\\.(taxpayer|spouse)$|vehicle_loan\\.(interest|vin|qualifies)$|int\\.\\d+\\.box(1|4)$|' +
  '1098\\.\\d+\\.box(1|2)$|mortgage\\.\\d+\\.(end_balance|avg_balance)$|salt\\.(state_estimated|real_estate|personal_property)$|' +
  'medical\\.total$|dependents\\.(children_under_17|other)$|charity\\.(cash|stock_ltcg_fmv|nonitemizer_cash)$|mortgage_insurance\\.premiums$|donation\\.\\d+\\.(org|date|type|ticker|shares|stated_value|goods_services)$|' +
  'div\\.\\d+\\.box(1a|1b|2a|4)$|capgain\\.(short|long)$|b\\.\\d+\\.(short|long)_net$|r\\.\\d+\\.box(1|2a|4)$|r\\.\\d+\\.(code|ira|taxable_not_determined|total_distribution|owner|date)$|r_override\\.\\d+\\.(taxable|exception)$|hsa\\.(coverage|catchup_persons|direct_contributions)$|w2\\.\\d+\\.box12\\.W$|lot\\.\\d+\\.\\d+$|lot_override\\.\\d+\\.\\d+\\.(basis|term)$|(div|int)\\.\\d+\\.(account|owner)$|payments\\.estimated$|doc\\.ignored\\.[0-9a-f]+$|carryover\\.capital_loss_(short|long)$|nec\\.\\d+\\.(box1|box4|owner)$|bus\\.(receipts|expenses)\\.(taxpayer|spouse)$|w2\\.\\d+\\.owner$|qbi\\.(sstb|w2wages|ubia|active)\\.(taxpayer|spouse)$)');

/** Python truthiness of a fact value. */
const truthy = (v: unknown): boolean => !(v === undefined || v === null || v === false || v === 0 || v === '' || (Array.isArray(v) && v.length === 0));
/** Python `str(x)` for the values facts hold (numbers, text), as `D(str(x))` in taxapp. */
const dd = (v: unknown): Dec => {
  if (v instanceof Dec) return v;
  if (typeof v === 'boolean') throw new Error(`Not a number: ${v}`);
  return D(String(v));
};
/** Python's repr of a list of strings, as it appears in taxapp's explanations. */
const pyList = (xs: string[]): string => '[' + xs.map((x) => `'${x}'`).join(', ') + ']';
const pct0 = (x: Dec): string => x.mul(D(100)).toFixed(0) + '%';
const re = (pat: string) => new RegExp(pat);
const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

export function loadParams(year: number, packs?: Record<number, Pack>): Pack {
  try { return params.load(year, packs); }
  catch (e) { if (e instanceof params.MissingParams) throw new RangeError(e.message); throw e; } // callers turn this into a readable message
}

function bracketTax(ti: Dec, status: string, P: Pack): Dec {
  let tax = D(0), lo = D(0);
  for (const [top, rate] of P.brackets[status] as [number | null, number][]) {
    const hi = top !== null ? D(top) : null;
    if (hi === null || ti.le(hi)) return tax.add(ti.sub(lo).mul(D(String(rate))));
    tax = tax.add(hi.sub(lo).mul(D(String(rate)))); lo = hi;
  }
  return tax;
}

/** Tax Table (midpoint of band) below $100k, rate formula above. */
export function taxOn(ti: Dec, status: string, P: Pack): Dec {
  if (ti.le(D(0))) return D(0);
  if (ti.ge(D(100000))) return r0(bracketTax(ti, status, P));
  if (ti.lt(D(5))) return D(0);
  let width: Dec, start: Dec;
  if (ti.lt(D(15))) { width = D(10); start = D(5); }
  else if (ti.lt(D(25))) { width = D(10); start = D(15); }
  else if (ti.lt(D(3000))) { width = D(25); start = D(25); }
  else { width = D(50); start = D(3000); }
  const lo = start.add(ti.sub(start).floorDiv(width).mul(width));
  return r0(bracketTax(lo.add(width.div(D(2))), status, P));
}

export type CalcResult = { lines: Lines; warnings: string[] };

export function calc(facts: Facts, year: number, business?: Business, packs?: Record<number, Pack>): CalcResult {
  const P = loadParams(year, packs);
  const L: Lines = new Map();
  const W: string[] = [];
  const line = (n: string, v: Dec, how: string): Dec => { L.set(n, { value: v, how }); return v; };
  const keysOf = (pat: string) => Object.keys(facts).filter((k) => re(pat).test(k)).sort();
  const total = (pat: string): [Dec, string[]] => { const keys = keysOf(pat); return [sumD(keys.map((k) => dd(facts[k]))), keys]; };
  const fact = (k: string): Dec => dd(has(facts, k) && facts[k] !== undefined ? facts[k] : 0);
  const get = (k: string): unknown => (has(facts, k) ? facts[k] : undefined);

  for (const k of Object.keys(facts)) if (!SUPPORTED.test(k)) W.push(`UNSUPPORTED fact ignored: ${k}`);
  const rawStatus = get('taxpayer.filing_status');
  // A qualifying surviving spouse uses the joint rate table, standard deduction and capital gain thresholds (IRC 1(j)(2)(A), 63(c)(2), Rev. Proc. tables),
  // but is not married: the thresholds that the forms give for "married filing jointly" alone (and the senior, tips and overtime rules) do not apply,
  // and Form 8959, the qualified business income thresholds and the child credit phase-out use the amount for every other status.
  const qss = rawStatus === 'qss';
  const status = (qss ? 'mfj' : rawStatus) as string;
  const other = (qss ? 'single' : rawStatus) as string;
  if (typeof status !== 'string' || !has(P.brackets, status)) throw new RangeError(`taxpayer.filing_status must be one of ${pyList(Object.keys(P.brackets))}`);

  if (qss) W.push('Qualifying surviving spouse: you must confirm that your spouse died in one of the two previous tax years, that you did not remarry, and that you have a dependent child you support and who lived with you for the year (IRC 2(a)); this program does not check it');
  const [wages, k1] = total('^w2\\.\\d+\\.box1$'); line('1a', wages, `sum W-2 box1 ${pyList(k1)}`);
  const [intr, k2] = total('^int\\.\\d+\\.box1$'); line('2b', intr, `sum 1099-INT box1 ${pyList(k2)}`);
  const [qd, k3] = total('^div\\.\\d+\\.box1b$'); line('3a', qd, `sum 1099-DIV box1b ${pyList(k3)}`);
  const [od, k4] = total('^div\\.\\d+\\.box1a$'); line('3b', od, `sum 1099-DIV box1a ${pyList(k4)}`);
  const [cgd] = total('^div\\.\\d+\\.box2a$');

  // Capital gains: lot-level (1099-B detail) when available for an account, else the broker's summary nets.
  const lotKeys = Object.keys(facts).filter((x) => /^lot\.\d+\.\d+$/.test(x)).sort();
  const lotAccts = new Set(lotKeys.map((x) => x.split('.')[1]));
  const summ = (kind: string): Dec => {
    let out = D(0);
    for (const [key, v] of Object.entries(facts)) {
      const m = new RegExp(`^b\\.(\\d+)\\.${kind}_net$`).exec(key);
      if (m && !lotAccts.has(m[1])) out = out.add(dd(v));
    }
    return out;
  };
  const bs = summ('short'), bl = summ('long');
  let lotSt = D(0), lotLt = D(0), excl = D(0), unverified = D(0);
  for (const key of lotKeys) {
    const [n, mi] = key.split('.').slice(1);
    const lot = facts[key] as { term: string; basis: unknown; proceeds: unknown; wash?: unknown; covered?: unknown };
    const ovB = get(`lot_override.${n}.${mi}.basis`), ovT = get(`lot_override.${n}.${mi}.term`);
    const term = truthy(ovT) ? ovT : lot.term;
    const basis = ovB !== undefined && ovB !== null ? ovB : lot.basis;
    const proceeds = dd(lot.proceeds);
    if (term === 'undetermined' || basis === undefined || basis === null) { excl = excl.add(proceeds); continue; }
    const g = proceeds.sub(dd(basis)).add(dd(truthy(lot.wash) ? lot.wash : 0));
    if (term === 'short') lotSt = lotSt.add(g); else lotLt = lotLt.add(g);
    if (!truthy(lot.covered) && (ovB === undefined || ovB === null)) unverified = unverified.add(g);
  }
  const cs = dd(has(facts, 'carryover.capital_loss_short') ? facts['carryover.capital_loss_short'] : 0);
  const cl = dd(has(facts, 'carryover.capital_loss_long') ? facts['carryover.capital_loss_long'] : 0);
  const st = dd(has(facts, 'capgain.short') ? facts['capgain.short'] : 0).add(bs).add(lotSt).sub(cs);
  const lt = dd(has(facts, 'capgain.long') ? facts['capgain.long'] : 0).add(bl).add(lotLt).sub(cl);
  if (!cs.isZero() || !cl.isZero()) {
    W.push(`Capital loss carryover from the prior year applied: short-term ${cs}, long-term ${cl} (Schedule D lines 6 and 14) — confirm the amounts against last year's Schedule D carryover worksheet`);
  }
  if (!excl.isZero()) {
    W.push(`EXCLUDED from gains: ${excl.toFixed(2)} of sale proceeds in lots with unknown term/basis. Worst case (basis $0, long-term) adds ${excl.toFixed(2)} of gain = ~${r0(excl.mul(D('0.188')))}-${r0(excl.mul(D('0.238')))} tax (15-20% + 3.8% NIIT). Provide lot_override.N.M.basis / .term to include.`);
  }
  if (!unverified.isZero()) {
    W.push(`${unverified.toFixed(2)} of gain rests on broker-reported cost basis that was NOT reported to the IRS (Form 8949 box E/B) — verify true basis (inherited? gifted? reinvested dividends?) with lot_override.N.M.basis`);
  }
  const net = st.add(lt).add(cgd);
  const l7 = net.lt(D(0)) ? max2(net, D(-3000)) : net;
  line('7', l7, `short ${st} + long ${lt} + 1099-DIV box2a ${cgd}; net loss capped at -3000 (IRC 1211(b))`);
  // Loss carried to next year (Schedule D Capital Loss Carryover Worksheet): the $3,000 deduction uses short-term loss first
  const ltn = lt.add(cgd);
  let cSt = D(0), cLt = D(0);
  if (net.lt(D(-3000))) {
    if (st.lt(D(0)) && ltn.lt(D(0))) {
      const used = min2(st.neg(), D(3000)); cSt = st.neg().sub(used); cLt = ltn.neg().sub(min2(ltn.neg(), D(3000).sub(used)));
    } else if (st.lt(D(0))) cSt = st.add(ltn).neg().sub(D(3000));
    else cLt = st.add(ltn).neg().sub(D(3000));
  }
  line('D-carry-st', cSt, 'short-term capital loss carried to next year (Schedule D carryover worksheet; informational)');
  line('D-carry-lt', cLt, 'long-term capital loss carried to next year (informational)');

  // Retirement distributions (1099-R): taxable amount; user may override (e.g. Form 8606 basis)
  let retTaxable = D(0), retPenalty = D(0);
  for (const key of Object.keys(facts).sort()) {
    const m = /^r\.(\d+)\.box1$/.exec(key);
    if (!m) continue;
    const n = m[1];
    const box2a = get(`r.${n}.box2a`);
    const ov = get(`r_override.${n}.taxable`);
    const taxable = dd(ov !== undefined && ov !== null ? ov : box2a !== undefined && box2a !== null ? box2a : facts[key]);
    retTaxable = retTaxable.add(taxable);
    const code = String(has(facts, `r.${n}.code`) && facts[`r.${n}.code`] !== undefined ? facts[`r.${n}.code`] : '');
    if (code.includes('1') && !truthy(get(`r_override.${n}.exception`))) {
      retPenalty = retPenalty.add(taxable.mul(D(String(P.retirement.early_distribution_rate))));
    } else if (code === '2') {
      W.push(`1099-R #${n}: code 2 (exception applies) — no 10% additional tax computed; identify and document the exception (Form 5329)`);
    }
    if (truthy(get(`r.${n}.taxable_not_determined`)) && !has(facts, `r_override.${n}.taxable`)) {
      W.push(`1099-R #${n}: payer did not determine taxable amount; using ${taxable} fully taxable. If the IRA has nondeductible basis (Form 8606) set r_override.${n}.taxable`);
    }
  }
  retPenalty = r0(retPenalty);
  line('4b/5b', retTaxable, 'taxable IRA/pension distributions (1099-R box 2a or override)');

  // HSA (W-2 box 12 code W = employer + pre-tax payroll contributions), limit check per Form 8889
  const [hsaW] = total('^w2\\.\\d+\\.box12\\.W$');
  let hsaExcess = D(0), hsaTax = D(0);
  if (hsaW.gt(D(0))) {
    const cov = get('hsa.coverage');
    if (typeof cov === 'string' && has(P.retirement.hsa_limit, cov)) {
      const lim = D(P.retirement.hsa_limit[cov]).add(D(P.retirement.hsa_catchup).mul(dd(has(facts, 'hsa.catchup_persons') ? facts['hsa.catchup_persons'] : 0)));
      const contrib = hsaW.add(fact('hsa.direct_contributions'));
      hsaExcess = max2(D(0), contrib.sub(lim));
      if (!hsaExcess.isZero()) {
        hsaTax = r0(hsaExcess.mul(D(String(P.retirement.hsa_excise_rate))));
        W.push(`HSA contributions ${contrib} exceed ${cov} limit ${lim} by ${hsaExcess}: added to income + 6% excise ${hsaTax} (avoidable by withdrawing excess before the filing deadline)`);
      }
      line('HSA', hsaExcess, `Form 8889: contributions ${contrib} vs limit ${lim} (${cov}); excess is taxable`);
    } else {
      W.push(`HSA contributions ${hsaW} (W-2 box 12 W) but hsa.coverage (self|family) not provided: limit check NOT done. 2025 limits: self 4300 / family 8550 (+1000 each age 55+, shared between spouses). Family limit is shared by both spouses.`);
    }
    W.push('HSA: Form 8889 distributions (Form 1099-SA) and qualified-expense use are not modeled (TASKS D1)');
  }

  // Self-employment: Schedule C (profit of each owner's business) and Schedule SE
  const SE = P.self_employment;
  const owners: ('taxpayer' | 'spouse')[] = ['taxpayer', 'spouse'];
  let bizNet = D(0), seTax = D(0), seHalf = D(0), seEarnTotal = D(0);
  const own = new Map<string, [Dec, Dec]>();
  const BK: Business = business ?? { owners: {}, notes: [] };
  W.push(...BK.notes);
  for (const who of owners) {
    let nec = D(0);
    for (const key of Object.keys(facts).sort()) {
      if (/^nec\.\d+\.box1$/.test(key)) {
        const ownerKey = key.replace('.box1', '.owner');
        if ((has(facts, ownerKey) && facts[ownerKey] !== undefined ? facts[ownerKey] : 'taxpayer') === who) nec = nec.add(dd(facts[key]));
      }
    }
    const other = fact(`bus.receipts.${who}`);
    let exp_ = fact(`bus.expenses.${who}`);
    const bk = BK.owners[who];
    if (nec.isZero() && other.isZero() && exp_.isZero() && !bk) continue;
    if (!SE) throw new RangeError("this year's tax parameters have no self_employment section (needed for Schedule C / SE)");
    const tag = who === 'taxpayer' ? '' : ' (spouse)';
    let gross: Dec, src: string;
    if (bk) {
      // The books are the complete record of receipts; a 1099-NEC is a part of them. If the IRS-reported 1099 total is HIGHER
      // than the books, use it (the IRS has that number) and say so. Other receipts typed by the user are added on top.
      if (nec.gt(bk.income.add(D('0.5')))) {
        W.push(`Schedule C${tag}: 1099-NEC income ${nec} is more than the income in your books (${bk.income}). The IRS has the 1099 amounts, so ${nec} is used; find the missing income in your books or the 1099 is wrong`);
      }
      const booksGross = max2(bk.income, nec);
      gross = booksGross.add(other);
      const otherExp = fact(`bus.expenses.${who}`);
      exp_ = exp_.add(bk.deductible).add(bk.cogs);
      src = `receipts ${gross} (books ${bk.income}` + (nec.gt(bk.income) ? `, raised to 1099-NEC ${nec}` : '') + ` + other ${other}) - cost of goods ${bk.cogs} - books expenses ${bk.deductible} - other expenses ${otherExp}`;
    } else {
      gross = nec.add(other);
      src = `receipts ${gross} (1099-NEC ${nec} + other ${other}) - expenses ${exp_}`;
    }
    const netC = gross.sub(exp_);
    bizNet = bizNet.add(netC);
    line(`C${tag}`, netC, `Schedule C net profit${tag}: ${src}`);
    if (exp_.isZero() && !gross.isZero()) {
      W.push(`Schedule C${tag}: no business expenses entered, so the whole ${gross} is taxed as profit and as self-employment income. Enter expenses (bus.expenses.${who}) if there were any`);
    }
    let earn = netC.gt(D(0)) ? r0(netC.mul(D(String(SE.net_earnings_factor)))) : D(0);
    if (earn.lt(D(SE.minimum_net_earnings))) earn = D(0);
    let w2ss = D(0);
    for (const key of Object.keys(facts).sort()) {
      if (/^w2\.\d+\.box3$/.test(key)) {
        const ownerKey = key.replace('.box3', '.owner');
        if ((has(facts, ownerKey) && facts[ownerKey] !== undefined ? facts[ownerKey] : 'taxpayer') === who) w2ss = w2ss.add(dd(facts[key]));
      }
    }
    const base = max2(D(0), D(SE.ss_wage_base).sub(w2ss));
    const t = r0(min2(earn, base).mul(D(String(SE.ss_rate))).add(earn.mul(D(String(SE.medicare_rate)))));
    seTax = seTax.add(t); seEarnTotal = seEarnTotal.add(earn); own.set(who, [netC, t]);
    if (!earn.isZero()) {
      line(`SE${tag}`, t, `Schedule SE${tag}: net earnings ${earn} (92.35% of ${netC}); ${SE.ss_rate} x min(earnings, wage base ${SE.ss_wage_base} - W-2 social security wages ${w2ss}) + ${SE.medicare_rate} x earnings`);
    }
  }
  if (!bizNet.isZero() || !seTax.isZero()) {
    seHalf = r0(seTax.mul(D(String(SE.deductible_share))));
    line('SE tax', seTax, 'Schedule 2 line 4: self-employment tax (all owners)');
    line('Sch1-15', seHalf, 'Schedule 1 line 15: deductible half of self-employment tax');
    W.push('Self-employment income: business losses are taken in full (no at-risk / passive / hobby-loss limits); home-office, vehicle and depreciation (Form 4562) detail is not modeled: enter their total in bus.expenses');
  }
  line('8', bizNet.add(hsaExcess), 'Schedule 1 additional income: Schedule C profit + HSA excess');
  const l9 = line('9', sumD([intr, od, l7, retTaxable, hsaExcess, bizNet], wages), '1a + 2b + 3b + 7 + 4b/5b retirement + HSA excess + Schedule C profit');
  const l11 = line('11', l9.sub(seHalf), !seHalf.isZero() ? 'AGI = 9 - deductible half of self-employment tax' : 'AGI; no adjustments supported yet');
  line('10', seHalf, 'Schedule 1 adjustments: deductible half of self-employment tax');
  /**
   * Standard deduction with the rules around it, from the 2025 Form 1040 instructions (line 12 and its chart and worksheet):
   *   - extra amount per person aged 65 or older and per person blind (IRC 63(f)); a person reaches 65 the day before the birthday;
   *   - a spouse's boxes count on a joint return, and on a separate return only when that spouse had no income, files no return and
   *     cannot be claimed as a dependent; they never count for head of household;
   *   - someone who can be claimed as a dependent has a limited basic amount (IRC 63(c)(5)), worksheet for line 12e;
   *   - a married person filing separately whose spouse itemizes has no standard deduction (IRC 63(c)(6)(A)).
   * With none of the facts below entered, this is the basic standard deduction, as in taxapp.
   */
  function standardDeduction(): { std: Dec; stdHow: string } {
    const married = status === 'mfj' || status === 'mfs';
    if (status === 'mfs' && truthy(get('taxpayer.spouse_itemizes'))) return { std: D(0), stdHow: ' (zero: the spouse itemizes on a separate return, IRC 63(c)(6)(A))' };
    const aged = (who: 'taxpayer' | 'spouse') => { const dob = get(`${who}.dob`); return typeof dob === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dob) && dob <= `${year - 64}-01-01`; };
    const blind = (who: 'taxpayer' | 'spouse') => truthy(get(`${who}.blind`));
    const spouseCounts = (status === 'mfj' && !qss) || (status === 'mfs' && truthy(get('spouse.no_income_no_return_not_dependent')));
    let boxes = (aged('taxpayer') ? 1 : 0) + (blind('taxpayer') ? 1 : 0);
    if (spouseCounts) boxes += (aged('spouse') ? 1 : 0) + (blind('spouse') ? 1 : 0);
    const claimed = truthy(get('taxpayer.dependent')) || (status === 'mfj' && !qss && truthy(get('spouse.dependent')));
    if (!boxes && !claimed) return { std: stdBasic, stdHow: '' };
    const AB = P.aged_blind;
    if (!AB) throw new RangeError("this year's tax parameters have no aged_blind section (needed for the additional standard deduction and the dependent's limit)");
    const per = D(married ? AB.married_amount : AB.unmarried_amount); // unmarried: single and head of household
    let basic = stdBasic, how = '';
    if (claimed) {
      const earned = wages.add(bizNet).sub(seHalf); // Form 1040 line 1z + Schedule 1 line 3 - line 15 (the other Schedule 1 lines are not supported)
      const l2 = max2(D(AB.dependent_minimum), earned.add(D(AB.dependent_earned_add)));
      basic = min2(l2, stdBasic);
      how = `dependent's limit ${basic} (greater of ${AB.dependent_minimum} or earned income ${earned} + ${AB.dependent_earned_add}, no more than ${stdBasic})`;
    }
    const total = basic.add(per.mul(D(boxes)));
    return { std: total, stdHow: ` ${total}: ${claimed ? how : `basic ${stdBasic}`}` + (boxes ? ` + ${boxes} x ${per} (age 65 or older or blind)` : '') };
  }
  /**
   * Schedule 1-A "Additional deductions" (P.L. 119-21, tax years 2025 to 2028), Form 1040 line 13b. Line numbers are those of the 2025
   * Schedule 1-A. Allowed with the standard deduction or with itemizing; they lower taxable income, not AGI. The amounts entered as
   * qualified tips, qualified overtime and loan interest are taken as entered: whether the work, the pay or the vehicle qualifies is
   * for the person to decide from the instructions (the app lists this as not checked).
   */
  function schedule1a(magi: Dec): { total: Dec; how: string; used: boolean } {
    const S = P.sch1a;
    if (!S) throw new RangeError("this year's tax parameters have no sch1a section (needed for Schedule 1-A)");
    const married = status === 'mfj' && !qss;
    const people: ('taxpayer' | 'spouse')[] = married ? ['taxpayer', 'spouse'] : ['taxpayer'];
    const ssn = (w: 'taxpayer' | 'spouse') => truthy(get(`${w}.ssn_valid`));
    const parts: string[] = [];
    let total = D(0), used = false;
    const thr = (a: number, j: number) => D(married ? j : a);
    // tips and overtime: no deduction on a separate return; a valid Social Security number for the person who earned them
    const reduce = (cap: Dec, thrA: number, thrJ: number, perThousand: number, roundUp: boolean) => {
      const excess = magi.sub(thr(thrA, thrJ));
      if (!excess.gt(D(0))) return { amount: cap, cut: D(0) };
      const steps = roundUp ? excess.div(D(1000)).ceil() : excess.floorDiv(D(1000));
      const cut = steps.mul(D(perThousand));
      return { amount: max2(D(0), cap.sub(cut)), cut };
    };
    const earned = (key: 'tips' | 'overtime') => {
      let sum = D(0);
      for (const w of people) {
        const amt = fact(`${key}.${w}`);
        if (!amt.gt(D(0))) continue;
        if (!ssn(w)) { W.push(`Schedule 1-A: ${key} of the ${w} not deducted, because ${w}.ssn_valid is not yes (a Social Security number valid for employment, issued by the filing deadline, is required)`); continue; }
        sum = sum.add(amt);
      }
      if (!married && status !== 'mfs' && fact(`${key}.spouse`).gt(D(0))) W.push(`Schedule 1-A: ${key}.spouse is ignored; only a joint return counts a spouse's amount`);
      return sum;
    };
    for (const key of ['tips', 'overtime'] as const) {
      const amountsGiven = fact(`${key}.taxpayer`).gt(D(0)) || fact(`${key}.spouse`).gt(D(0));
      if (!amountsGiven) continue;
      if (status === 'mfs') { W.push(`Schedule 1-A: qualified ${key === 'tips' ? 'tips' : 'overtime'} cannot be deducted on a separate return (a married person must file jointly)`); continue; }
      const entered = earned(key);
      if (!entered.gt(D(0))) continue;
      const cap = key === 'tips' ? D(S.tips_max) : D(married ? S.overtime_max_joint : S.overtime_max);
      const base = min2(entered, cap);
      const { amount, cut } = reduce(base, S.tips_overtime_threshold, S.tips_overtime_threshold_joint, S.tips_overtime_per_thousand, false);
      total = total.add(amount); used = true;
      parts.push(`qualified ${key} ${amount} (entered ${entered}, limit ${cap}${cut.gt(D(0)) ? `, reduced ${cut} for income over ${thr(S.tips_overtime_threshold, S.tips_overtime_threshold_joint)}` : ''})`);
    }
    // passenger vehicle loan interest: allowed on a separate return; interest already deducted on Schedule C, E or F is not entered here
    const interest = fact('vehicle_loan.interest');
    if (interest.gt(D(0))) {
      if (!truthy(get('vehicle_loan.qualifies'))) W.push('Schedule 1-A: vehicle loan interest not deducted, because vehicle_loan.qualifies is not yes (new vehicle, final assembly in the U.S., personal use, first lien, loan taken out after 2024)');
      else if (!truthy(get('vehicle_loan.vin'))) W.push('Schedule 1-A: vehicle loan interest not deducted, because vehicle_loan.vin is missing (the vehicle identification number must be on the return)');
      else {
        const base = min2(interest, D(S.vehicle_max));
        const { amount, cut } = reduce(base, S.vehicle_threshold, S.vehicle_threshold_joint, S.vehicle_per_thousand, true);
        total = total.add(amount); used = true;
        parts.push(`vehicle loan interest ${amount} (entered ${interest}, limit ${S.vehicle_max}${cut.gt(D(0)) ? `, reduced ${cut} for income over ${thr(S.vehicle_threshold, S.vehicle_threshold_joint)}` : ''})`);
      }
    }
    // seniors: per person aged 65 or older at the end of the year, on a joint return when married; needs a valid Social Security number
    const senior = people.filter((w) => { const dob = get(`${w}.dob`); return typeof dob === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dob) && dob <= `${year - 64}-01-01`; });
    if (senior.length && status === 'mfs') W.push('Schedule 1-A: the deduction for seniors cannot be taken on a separate return');
    else if (senior.length) {
      const ok = senior.filter(ssn);
      for (const w of senior) if (!ssn(w)) W.push(`Schedule 1-A: the deduction for seniors is not taken for the ${w} until ${w}.ssn_valid is yes (a Social Security number issued by the filing deadline is required)`);
      if (ok.length) {
        const excess = magi.sub(thr(S.senior_threshold, S.senior_threshold_joint));
        const each = excess.gt(D(0)) ? max2(D(0), D(S.senior_amount).sub(excess.mul(D(String(S.senior_rate))))) : D(S.senior_amount);
        const t = each.mul(D(ok.length));
        total = total.add(t); used = true;
        parts.push(`seniors ${t} (${ok.length} x ${each}${excess.gt(D(0)) ? `, ${S.senior_amount} less ${S.senior_rate} of income over ${thr(S.senior_threshold, S.senior_threshold_joint)}` : ''})`);
      }
    }
    if (used) total = r0(total);
    return { total, how: parts.length ? `Schedule 1-A line 38 (income for the limits: AGI ${magi}): ${parts.join('; ')}` : 'no additional deductions', used };
  }
  const H = P.high_income;
  const stdBasic = D(P.standard_deduction[status]);
  const { std, stdHow } = standardDeduction();

  // Schedule A
  const medRaw = fact('medical.total');
  const med = max2(D(0), medRaw.sub(l11.mul(D(String(H.medical_agi_floor)))));
  const [stW] = total('^w2\\.\\d+\\.box(17|19)$'); // state AND local income tax withheld
  const saltPaid = stW.add(fact('salt.state_estimated')).add(fact('salt.real_estate')).add(fact('salt.personal_property'));
  let cap = D(H.salt_cap[status]).sub(D(String(H.salt_phaseout_rate)).mul(max2(D(0), l11.sub(D(H.salt_phaseout_start[status])))));
  cap = max2(D(H.salt_floor[status]), cap);
  const salt = min2(saltPaid, cap);
  const [mortRaw] = total('^1098\\.\\d+\\.box1$');
  let mort = mortRaw;
  if (mortRaw.gt(D(0))) {
    // Pub. 936: if average acquisition-debt balance exceeds the limit, deduct interest x limit / average balance
    const mlimit = D(H.mortgage_debt_limit[status]);
    const [begin] = total('^1098\\.\\d+\\.box2$');
    const [endb] = total('^mortgage\\.\\d+\\.end_balance$');
    const [avgF, avgKeys] = total('^mortgage\\.\\d+\\.avg_balance$');
    let avg: Dec | null = null;
    if (avgKeys.length) avg = avgF;
    else if (begin.gt(D(0)) && endb.gt(D(0))) {
      avg = begin.add(endb).div(D(2));
      W.push(`Mortgage average balance estimated as (begin ${begin} + end ${endb}) / 2 = ${avg}. If principal was paid down unevenly (e.g. a lump sum), provide mortgage.N.avg_balance (average of first-of-month balances); the limit result can change.`);
    } else {
      W.push('Mortgage balance data missing (1098 box 2, mortgage.N.end_balance): $750k limit NOT checked');
    }
    if (avg !== null && avg.gt(mlimit)) {
      mort = r0(mortRaw.mul(mlimit).div(avg));
      W.push(`Mortgage interest limited: ${mortRaw} x ${mlimit} / ${avg} = ${mort}`);
    }
  }
  const cashA = min2(fact('charity.cash'), l11.mul(D(String(H.charity_cash_agi_limit))));
  // long-term appreciated stock (FMV deduction, IRC 170(e)(1) not triggered): 30% AGI limit, within the 60% overall cap
  const propA = min2(min2(fact('charity.stock_ltcg_fmv'), l11.mul(D(String(H.charity_property_agi_limit)))),
    max2(D(0), l11.mul(D(String(H.charity_cash_agi_limit))).sub(cashA)));
  // Rules that start with tax year 2026 (P.L. 119-21): only when the year's pack has a law_2026 section
  const LAW = P.law_2026 as Record<string, number> | undefined;
  const joint = status === 'mfj' && !qss;
  const charityLimited = cashA.add(propA);
  const charity = LAW ? max2(D(0), charityLimited.sub(l11.mul(D(String(LAW.charity_floor))))) : charityLimited; // 0.5% of AGI floor, IRC 170(b)(1)(I)
  let mip = D(0);
  const mipRaw = fact('mortgage_insurance.premiums');
  if (mipRaw.gt(D(0))) {
    if (!LAW) W.push('mortgage_insurance.premiums is ignored: the deduction for mortgage insurance premiums starts with tax year 2026');
    else { // IRC 163(h)(3)(E): reduced 10% for each 1,000 (500 if married filing separately) of AGI over 100,000 (50,000), gone at 110,000
      const sep = status === 'mfs';
      const excessM = l11.sub(D(sep ? LAW.mip_threshold_mfs : LAW.mip_threshold));
      const stepsM = excessM.gt(D(0)) ? excessM.div(D(sep ? LAW.mip_step_mfs : LAW.mip_step)).ceil() : D(0);
      mip = r0(mipRaw.mul(D(1).sub(min2(D(1), stepsM.mul(D(String(LAW.mip_step_pct)))))));
    }
  }
  const itemized = r0(med.add(salt).add(mort).add(mip).add(charity));
  line('Sch A', itemized, `medical ${med} (over 7.5% AGI) + SALT ${salt} (paid ${saltPaid}, cap ${cap}) + mortgage ${mort} (1098 interest ${mortRaw})` + (LAW ? ` + mortgage insurance ${mip}` : '') + ` + charity ${charity}` + (LAW ? ` (${charityLimited} within the limits, less 0.5% of AGI)` : ''));
  // charitable deduction for people who do not itemize (IRC 170(p)): cash to public charities, at most 1,000 (2,000 joint), only with the standard deduction
  let nonItem = D(0);
  if (LAW && !std.isZero()) nonItem = min2(fact('charity.nonitemizer_cash'), D(joint ? LAW.nonitemizer_charity_joint : LAW.nonitemizer_charity));
  let itemize = itemized.gt(std.add(nonItem));
  let ded = itemize ? itemized : std;
  let n12f = itemize ? D(0) : nonItem;
  line('12', ded, itemize ? 'itemized (Sch A)' : `standard deduction${stdHow} (itemized ${itemized} lower)`);
  if (n12f.gt(D(0))) line('12f', n12f, 'charitable contribution deduction for non-itemizers: cash gifts to public charities, at most 1,000 (2,000 joint), IRC 170(p)');
  if (LAW && !itemize && fact('charity.cash').gt(D(0)) && !has(facts, 'charity.nonitemizer_cash')) W.push(`Charity: you take the standard deduction, so cash gifts are not deducted on Schedule A. Up to ${joint ? LAW.nonitemizer_charity_joint : LAW.nonitemizer_charity} of cash gifts to public charities (not donor-advised funds or supporting organizations) can be deducted on line 12f: enter that amount as charity.nonitemizer_cash`);
  const s1a = schedule1a(l11);
  if (s1a.used) line('13b', s1a.total, s1a.how);
  const ti0 = max2(D(0), l11.sub(ded).sub(n12f).sub(s1a.total));

  // Qualified business income deduction (Form 8995 below the income threshold, 8995-A above it)
  let qbiDed = D(0), qbiHow = 'no self-employment income, so no qualified business income';
  if (own.size) {
    const Q = P.qbi;
    if (!Q) throw new RangeError("this year's tax parameters have no qbi section (needed for the qualified business income deduction)");
    const rate = D(String(Q.rate));
    const ncg = qd.add(max2(D(0), min2(lt.add(cgd), net)));
    const capQ = rate.mul(max2(D(0), ti0.sub(ncg)));
    let qs = new Map<string, Dec>();
    for (const [who, [nc, t]] of own) qs.set(who, nc.sub(!seTax.isZero() ? seHalf.mul(t).div(seTax) : D(0)));
    const vals = [...qs.values()];
    const pos = sumD(vals.filter((v) => v.gt(D(0)))), neg = sumD(vals.filter((v) => v.lt(D(0))));
    if (pos.gt(D(0)) && neg.lt(D(0))) { // a loss in one business nets against the other's profit
      const adj = new Map<string, Dec>();
      for (const [w, v] of qs) adj.set(w, v.gt(D(0)) ? v.mul(pos.add(neg)).div(pos) : D(0));
      qs = adj;
    }
    const thrQ = D(String(Q.threshold[other])), rng = D(String(Q.phase_in_range[other]));
    const frac = ti0.gt(thrQ) ? min2(D(1), max2(D(0), ti0.sub(thrQ).div(rng))) : D(0);
    let compTotal = D(0);
    const parts: string[] = [];
    for (const [who, v0] of qs) {
      let v = v0;
      if (v.le(D(0))) continue;
      let qw = fact(`qbi.w2wages.${who}`), ubia = fact(`qbi.ubia.${who}`);
      const sstb = truthy(get(`qbi.sstb.${who}`));
      if (ti0.gt(thrQ)) {
        if (!has(facts, `qbi.w2wages.${who}`)) {
          W.push(`QBI (${who}): taxable income ${ti0} is above the ${thrQ} threshold, so the deduction is limited by W-2 wages paid by the business; qbi.w2wages.${who} was not provided and is treated as 0 (deduction 0 unless the business has no limit). Enter it, and qbi.ubia.${who} if the business owns depreciable property`);
        }
        if (!has(facts, `qbi.sstb.${who}`)) {
          W.push(`QBI (${who}): not marked as a specified service trade or business; assumed it is NOT one (qbi.sstb.${who} = 1 if it is: health, law, accounting, consulting, financial services, performing arts, athletics, or any business whose main asset is the owner's skill or reputation)`);
        }
      }
      if (sstb && !frac.isZero()) {
        const keep = D(1).sub(frac);
        v = v.mul(keep); qw = qw.mul(keep); ubia = ubia.mul(keep);
      }
      let comp = rate.mul(v);
      const lim = max2(D(String(Q.wage_share)).mul(qw), D(String(Q.wage_ubia_wage_share)).mul(qw).add(D(String(Q.wage_ubia_ubia_share)).mul(ubia)));
      if (!frac.isZero() && comp.gt(lim)) comp = frac.ge(D(1)) ? lim : comp.sub(comp.sub(lim).mul(frac));
      compTotal = compTotal.add(comp);
      parts.push(`${who} ${rate.mul(v).toFixed(2)}` + (!comp.eq(rate.mul(v)) ? ` limited to ${comp.toFixed(2)}` : ''));
    }
    qbiDed = r0(min2(compTotal, capQ));
    if (!parts.length) {
      qbiHow = 'qualified business income is zero or a loss (a loss carries to next year; carryforward not tracked): deduction 0';
      if (sumD([...qs.values()]).lt(D(0))) W.push('QBI: negative qualified business income carries forward to next year (Form 8995 line 16); not tracked by this app');
    } else {
      qbiHow = `20% of qualified business income (profit - deductible half of SE tax): ${parts.join('; ')}; capped at 20% x (taxable income ${ti0} - net capital gain ${ncg}) = ${capQ.toFixed(2)}` +
        (!frac.isZero() ? `; taxable income over the ${thrQ} threshold: wage/UBIA limit` + ([...qs.keys()].some((w) => truthy(get(`qbi.sstb.${w}`))) ? ', specified-service phase-out' : '') + ` phased in ${pct0(frac)}` : '');
    }
    // Minimum deduction for active qualified business income (2026, IRC 199A(i); Form 8995 lines 16 and 17): 400 when the income of the businesses
    // the person materially participates in adds up to at least 1,000; the deduction is the greater of that and the ordinary amount
    if (LAW) {
      const active = [...qs].filter(([who]) => truthy(get(`qbi.active.${who}`))).reduce((t, [, v]) => t.add(v), D(0));
      if (active.ge(D(LAW.qbi_minimum_threshold)) && D(LAW.qbi_minimum).gt(qbiDed)) {
        qbiDed = D(LAW.qbi_minimum);
        qbiHow = `minimum deduction ${qbiDed}: income from businesses you materially participate in is ${active.toFixed(2)}, at least ${LAW.qbi_minimum_threshold}; the ordinary 20% amount was lower`;
      }
    }
  }
  line('13', qbiDed, qbiHow);
  // Limit on the tax value of itemized deductions (IRC 68, 2026): 5.4% (the IRS worksheet's rate; the statute says 2/37) of the smaller of the
  // itemized deductions and the income over the start of the 37% bracket, after the other deductions but not used for the QBI deduction above
  if (LAW && itemize) {
    const brs = (P.brackets[status] as [number | null, number][]).filter(([t]) => t !== null);
    const thr37 = D(brs[brs.length - 1][0] as number);
    const over = max2(D(0), l11.sub(s1a.total).sub(qbiDed).sub(thr37));
    if (over.gt(D(0))) {
      const red = r0(min2(itemized, over).mul(D(String(LAW.itemized_reduction_rate))));
      const after = itemized.sub(red);
      itemize = after.gt(std.add(nonItem));
      ded = itemize ? after : std;
      n12f = itemize ? D(0) : nonItem;
      line('12', ded, itemize ? `itemized (Sch A) ${itemized} less ${red}: ${LAW.itemized_reduction_rate} of the smaller of the itemized deductions and the income over ${thr37} (Itemized Deduction Worksheet, Schedule A line 18)` : `standard deduction${stdHow} (itemized ${after} lower after the limit)`);
      if (n12f.gt(D(0))) line('12f', n12f, 'charitable contribution deduction for non-itemizers (IRC 170(p))');
    }
  }
  const tiFinal = max2(D(0), l11.sub(ded).sub(n12f).sub(s1a.total));
  const l15 = line('15', max2(D(0), tiFinal.sub(qbiDed)), '11 - 12 - 13 (QBI deduction), floor 0');

  // Qualified Dividends and Capital Gain Tax Worksheet
  const ltgPref = max2(D(0), min2(lt.add(cgd), net));
  const pref = qd.add(ltgPref);
  let tax: Dec;
  if (pref.gt(D(0)) && l15.gt(D(0))) {
    const z = D(P.ltcg.zero_rate_max[status]), f = D(P.ltcg.fifteen_rate_max[status]);
    const w4 = min2(l15, pref), w5 = max2(D(0), l15.sub(w4));
    const w7 = min2(l15, z), w8 = min2(w5, w7), w9 = w7.sub(w8);
    const w10 = min2(l15, w4), w12 = w10.sub(w9);
    const w14 = min2(l15, f), w16 = max2(D(0), w14.sub(w5.add(w9))), w17 = min2(w12, w16);
    const w18 = w17.mul(D('0.15')), w19 = w9.add(w17), w20 = w10.sub(w19), w21 = w20.mul(D('0.20'));
    const w23 = r0(w18.add(w21)).add(taxOn(w5, status, P));
    tax = line('16', min2(w23, taxOn(l15, status, P)), `QDCG worksheet: ordinary ${w5}, 0%:${w9}, 15%:${w17}, 20%:${w20}`);
  } else {
    tax = line('16', taxOn(l15, status, P), 'Tax Table / rate schedule');
  }
  const thr = D(H.addl_threshold[other]); // Form 8959; the investment income tax below uses 250,000 for a surviving spouse too
  const thrN = D(H.addl_threshold[status]);
  const [mw] = total('^w2\\.\\d+\\.box5$'); const [mt] = total('^w2\\.\\d+\\.box6$');
  const am1 = max2(D(0), mw.sub(thr)).mul(D(String(H.addl_medicare_rate)));
  const am2 = max2(D(0), seEarnTotal.sub(max2(D(0), thr.sub(mw)))).mul(D(String(H.addl_medicare_rate)));
  const am = line('8959', r0(am1.add(am2)),
    `0.9% x (Medicare wages ${mw} - threshold ${thr}), Part I` + (!seEarnTotal.isZero() ? ` + 0.9% x (self-employment earnings ${seEarnTotal} - unused threshold), Part II` : ''));
  const amCredit = max2(D(0), mt.sub(mw.mul(D(String(H.medicare_employee_rate)))));
  line('25c', amCredit, 'Form 8959 Part V: Medicare tax withheld (box 6) above 1.45% of box 5');
  const nii = max2(D(0), intr.add(od).add(l7));
  const niit = line('8960', r0(min2(nii, max2(D(0), l11.sub(thrN))).mul(D(String(H.niit_rate)))),
    `3.8% x min(NII ${nii}, MAGI ${l11} - ${thrN}); NII = interest+dividends+net gains only`);
  if (!retPenalty.isZero()) line('5329', retPenalty, '10% additional tax on early distribution (code 1, no exception)');
  const kids = fact('dependents.children_under_17').toInt(), odeps = fact('dependents.other').toInt();
  let ctc = D(0);
  if (kids || odeps) {
    const C = P.credits;
    const fullC = D(C.ctc_per_child).mul(D(kids)).add(D(C.odc_per_dependent).mul(D(odeps)));
    const over = max2(D(0), l11.sub(D(C.phaseout_start[other])));
    const steps = over.div(D(C.phaseout_step)).ceil(); // each $1,000 or fraction
    ctc = min2(tax, max2(D(0), fullC.sub(steps.mul(D(C.phaseout_per_step)))));
    line('19', ctc, `Child tax credit / credit for other dependents: ${kids} x ${C.ctc_per_child} + ${odeps} x ${C.odc_per_dependent} = ${fullC}, less ${C.phaseout_per_step} per $1,000 of AGI over ${C.phaseout_start[other]}; limited to income tax (line 16). Refundable part (ACTC) not modeled`);
  }
  const l24 = line('24', tax.sub(ctc).add(am).add(niit).add(retPenalty).add(hsaTax).add(seTax),
    '16 - 19 credits + 8959 + NIIT 8960 + 5329 early-distribution tax + HSA excise + SE tax (Sch 2)' + (!ctc.isZero() ? '' : '; no credits'));

  let wh = D(0);
  for (const [key, v] of Object.entries(facts)) if (/^(w2\.\d+\.box2|int\.\d+\.box4|div\.\d+\.box4|r\.\d+\.box4|nec\.\d+\.box4)$/.test(key)) wh = wh.add(dd(v));
  line('25', wh, 'federal withholding from W-2 box2, 1099 box4 (INT, DIV, R, NEC)');
  const est = dd(has(facts, 'payments.estimated') ? facts['payments.estimated'] : 0);
  const l33 = line('33', wh.add(est).add(amCredit), '25 + 25c + estimated payments');
  line('34', max2(D(0), l33.sub(l24)), 'refund if payments exceed tax');
  line('37', max2(D(0), l24.sub(l33)), 'amount owed');

  if (l11.gt(D(200000))) {
    W.push('NOT computed at this income: AMT (Form 6251; SALT add-back is the usual trigger), other credits (child care, education, saver\'s, energy), estimated-tax penalty (Form 2210; 110% prior-year safe harbor applies over $150k AGI), excess Social Security withholding from multiple employers, NIIT on rental/K-1 income');
  }
  if (Object.keys(facts).some((key) => key.endsWith('.type') && key.startsWith('donation.') && facts[key] === 'stock') && !has(facts, 'charity.stock_ltcg_fmv')) {
    W.push('NONCASH stock gifts detected but charity.stock_ltcg_fmv not provided: deduction NOT computed (needs basis, holding period >1yr, FMV = mean of high/low on transfer date; Form 8283)');
  }
  if (mortRaw.gt(D(0))) {
    W.push('Mortgage assumed to be acquisition debt on a post-12/15/2017 loan; home-equity use of proceeds, points, and pre-2018 grandfathered debt are not modeled');
  }
  return { lines: L, warnings: W };
}
