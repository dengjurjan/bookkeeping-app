// The guided steps of a return and where each stands (port of taxapp's Ctx._step_status). A step is done only when the values it needs are on the
// return AND confirmed; a value read from a document that nobody has confirmed does not finish a step. Steps whose pages are not built yet are
// listed apart, so the progress never claims more than the app can do.
export type StepId = 'basics' | 'documents' | 'review' | 'payments' | 'deductions' | 'dependents' | 'retirement' | 'results';
export type StepState = 'done' | 'todo' | 'warn' | 'opt';
export type Step = { id: StepId; label: string; state: StepState; note: string };

export const STEP_LABELS: [StepId, string][] = [
  ['basics', 'Basics'], ['documents', 'Documents'], ['review', 'Review extracted data'], ['payments', 'Payments & withholding'],
  ['deductions', 'Deductions'], ['dependents', 'Dependents & credits'], ['retirement', 'Retirement & HSA'], ['results', 'Results'],
];
/** Steps of the old taxapp that this app does not have yet. The return is not complete without them. */
export const STEPS_NOT_BUILT = ['Business income', 'Investments & gifts', 'State return'];

export function stepStatus(input: { filingStatus: string | null; married: boolean; hasSpouse: boolean; documents: number; facts: { key: string; confirmed: boolean }[] }): Step[] {
  const confirmed = new Set(input.facts.filter((f) => f.confirmed).map((f) => f.key));
  const unconfirmed = input.facts.filter((f) => !f.confirmed).length;
  const any = (re: RegExp) => input.facts.some((f) => re.test(f.key));
  // on a married return each W-2 belongs to one of the two people (it decides, for one, whose Social Security wages count toward self-employment tax)
  const unowned = [...new Set(input.facts.map((f) => /^w2\.(\d+)\.box1$/.exec(f.key)?.[1]).filter((n): n is string => !!n))].filter((n) => !confirmed.has(`w2.${n}.owner`));
  const s: Record<StepId, [StepState, string]> = {
    basics: !input.filingStatus ? ['todo', 'Choose the filing status'] : input.married && !input.hasSpouse ? ['todo', "Add the spouse's name"] : ['done', 'Filing status'],
    documents: input.documents > 0 ? ['done', `${input.documents} document${input.documents === 1 ? '' : 's'} read`] : ['todo', 'Pick your tax forms'],
    review: input.married && unowned.length ? ['warn', `Say whose ${unowned.length === 1 ? 'W-2 it is' : 'each W-2 is'}`] : unconfirmed > 0 ? ['warn', `${unconfirmed} unconfirmed`] : input.documents > 0 ? ['done', 'All confirmed'] : input.facts.length > 0 ? ['done', 'No documents to review'] : ['todo', 'Nothing to review yet'],
    payments: confirmed.has('payments.estimated') ? ['done', 'Estimated payments'] : ['todo', 'Estimated payments'],
    deductions: (() => {
      const need: string[] = [];
      if (!confirmed.has('salt.state_estimated')) need.push('state estimated payments');
      if (any(/^1098\.\d+\.box1$/) && !confirmed.has('mortgage.0.avg_balance')) need.push('mortgage average balance');
      return need.length ? ['todo', need.join(', ')] : ['done', 'Complete'];
    })(),
    dependents: confirmed.has('dependents.children_under_17') ? ['done', 'Children and other dependents'] : ['todo', 'Children and other dependents'],
    retirement: any(/^w2\.\d+\.box12\.w$/) && !confirmed.has('hsa.coverage') ? ['todo', 'HSA coverage'] : ['done', 'Complete'],
    results: ['opt', ''],
  };
  return STEP_LABELS.map(([id, label]) => ({ id, label, state: s[id][0], note: s[id][1] }));
}
