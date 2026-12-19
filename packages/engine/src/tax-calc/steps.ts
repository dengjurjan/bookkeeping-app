// The guided steps of a return and where each stands (port of taxapp's Ctx._step_status). A step is done only when the values it needs are on the
// return AND confirmed; a value read from a document that nobody has confirmed does not finish a step. Steps whose pages are not built yet are
// listed apart, so the progress never claims more than the app can do.
export type StepId = 'basics' | 'documents' | 'review' | 'business' | 'payments' | 'deductions' | 'dependents' | 'retirement' | 'investments' | 'state' | 'results';
export type StepState = 'done' | 'todo' | 'warn' | 'opt';
export type Step = { id: StepId; label: string; state: StepState; note: string };

export const STEP_LABELS: [StepId, string][] = [
  ['basics', 'Basics'], ['documents', 'Documents'], ['review', 'Review extracted data'], ['business', 'Business income'], ['payments', 'Payments & withholding'],
  ['deductions', 'Deductions'], ['dependents', 'Dependents & credits'], ['retirement', 'Retirement & HSA'], ['investments', 'Investments & gifts'], ['state', 'State return'], ['results', 'Results'],
];
/** Steps of the old taxapp that this app does not have yet. The return is not complete without them. */
export const STEPS_NOT_BUILT: string[] = [];

export function stepStatus(input: { filingStatus: string | null; married: boolean; hasSpouse: boolean; documents: number; facts: { key: string; confirmed: boolean; value?: string }[];
  /** What the linked companies say (MI-66): the owners whose books carry business activity, and how many linked companies could not be read right now. */
  books?: { owners: ('taxpayer' | 'spouse')[]; unread: number };
  /** Blockers on the return (see tax_blockers): only the state blocker matters to a step, the rest are shown beside the progress. */
  blockers?: { kind: 'form' | 'amount' | 'state'; open: boolean }[] }): Step[] {
  const confirmed = new Set(input.facts.filter((f) => f.confirmed).map((f) => f.key));
  const unconfirmed = input.facts.filter((f) => !f.confirmed).length;
  const any = (re: RegExp) => input.facts.some((f) => re.test(f.key));
  // on a married return each W-2 belongs to one of the two people (it decides, for one, whose Social Security wages count toward self-employment tax)
  const unowned = [...new Set(input.facts.map((f) => /^w2\.(\d+)\.box1$/.exec(f.key)?.[1]).filter((n): n is string => !!n))].filter((n) => !confirmed.has(`w2.${n}.owner`));
  const s: Record<StepId, [StepState, string]> = {
    basics: !input.filingStatus ? ['todo', 'Choose the filing status'] : input.married && !input.hasSpouse ? ['todo', "Add the spouse's name"] : ['done', 'Filing status'],
    documents: input.documents > 0 ? ['done', `${input.documents} document${input.documents === 1 ? '' : 's'} read`] : ['todo', 'Pick your tax forms'],
    review: input.married && unowned.length ? ['warn', `Say whose ${unowned.length === 1 ? 'W-2 it is' : 'each W-2 is'}`] : unconfirmed > 0 ? ['warn', `${unconfirmed} unconfirmed`] : input.documents > 0 ? ['done', 'All confirmed'] : input.facts.length > 0 ? ['done', 'No documents to review'] : ['todo', 'Nothing to review yet'],
    // Port of taxapp's business step. Business income needs its expenses said: the books supply them for an owner who has books; for any other owner
    // with business receipts (1099-NEC or other receipts) the person must answer, even if the answer is 0. A linked company that cannot be read leaves
    // its income out of the figures, so the step is not done while one is unread.
    business: (() => {
      const booked = new Set(input.books?.owners ?? []);
      const unread = input.books?.unread ?? 0;
      if (unread > 0) return ['warn', `${unread} linked ${unread === 1 ? 'company is' : 'companies are'} not read, so ${unread === 1 ? 'its' : 'their'} income is not in the figures`] as [StepState, string];
      const valueOf = (key: string) => input.facts.find((f) => f.key === key && f.confirmed)?.value;
      const receipts = new Set<'taxpayer' | 'spouse'>();
      for (const f of input.facts) {
        const n = /^nec\.(\d+)\.box1$/.exec(f.key)?.[1];
        if (n !== undefined && f.confirmed) receipts.add(valueOf(`nec.${n}.owner`) === 'spouse' ? 'spouse' : 'taxpayer');
        const w = /^bus\.receipts\.(taxpayer|spouse)$/.exec(f.key)?.[1] as 'taxpayer' | 'spouse' | undefined;
        if (w && f.confirmed) receipts.add(w);
      }
      const missing = [...receipts].filter((w) => !booked.has(w) && !confirmed.has(`bus.expenses.${w}`));
      const hasBusiness = receipts.size > 0 || booked.size > 0 || any(/^bus\.expenses\.(taxpayer|spouse)$/);
      return missing.length ? ['todo', 'Business expenses'] : hasBusiness ? ['done', 'Business expenses'] : ['done', 'No business income found'];
    })(),
    payments: confirmed.has('payments.estimated') ? ['done', 'Estimated payments'] : ['todo', 'Estimated payments'],
    deductions: (() => {
      const need: string[] = [];
      if (!confirmed.has('salt.state_estimated')) need.push('state estimated payments');
      if (any(/^1098\.\d+\.box1$/) && !confirmed.has('mortgage.0.avg_balance')) need.push('mortgage average balance');
      return need.length ? ['todo', need.join(', ')] : ['done', 'Complete'];
    })(),
    dependents: confirmed.has('dependents.children_under_17') ? ['done', 'Children and other dependents'] : ['todo', 'Children and other dependents'],
    // Sales and carryovers have no reader yet, so each must be answered by the person (0 counts). A stock gift needs its fair market value:
    // without it the deduction is left out (taxapp: "Resolve unknown basis / gift value").
    investments: (() => {
      const need = ['capgain.short', 'capgain.long', 'carryover.capital_loss_short', 'carryover.capital_loss_long'].filter((k) => !confirmed.has(k));
      const gift = input.facts.some((f) => f.confirmed && /^donation\.\d+\.type$/.test(f.key) && f.value === 'stock');
      if (gift && !confirmed.has('charity.stock_ltcg_fmv')) return ['warn', 'Fair market value of the gifted stock'] as [StepState, string];
      return need.length ? ['todo', need.some((k) => k.startsWith('capgain')) ? 'Sales of investments' : 'Capital loss carryover'] : ['done', 'Complete'];
    })(),
    // The residence state must be answered. This program computes no state return, so the state blocker (made when the answer is saved) must be set aside
    // by a person with a reason before the step is done; a step is never done on an unanswered or unhandled state.
    state: !confirmed.has('taxpayer.state') ? ['todo', 'Residence state'] : (input.blockers ?? []).some((b) => b.kind === 'state' && b.open) ? ['warn', 'State return not computed'] : ['done', 'Residence state'],
    retirement: any(/^w2\.\d+\.box12\.w$/) && !confirmed.has('hsa.coverage') ? ['todo', 'HSA coverage'] : ['done', 'Complete'],
    results: ['opt', ''],
  };
  return STEP_LABELS.map(([id, label]) => ({ id, label, state: s[id][0], note: s[id][1] }));
}
