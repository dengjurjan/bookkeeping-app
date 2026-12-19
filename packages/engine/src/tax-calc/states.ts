// The state return (PLAN.md MI-110). This program computes no state income tax. It does not even say that a state has none: that was looked for at the
// states' own official pages on 2026-12-18 and could not be confirmed from them (several refused automated reading, others do not state it), so a claim
// that a state does not tax would be a guess. Every state, and the District of Columbia, therefore gives a blocker that stays on the return until a person sets
// it aside with a reason ("prepared in the state's own software", "I confirmed this state has no income tax", ...), which is kept and shown in every report.
export const STATES: Record<string, string> = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida',
  GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland',
  MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey',
  NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island',
  SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
};

export const stateBlockerText = (code: string) => ({
  form: `State return: ${STATES[code]}`,
  detail: `The ${STATES[code]} state return is not computed by this program, and it does not say whether ${STATES[code]} taxes this income. The state part of the return is missing until a person sets this aside with a reason.`,
});
