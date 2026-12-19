// What each kind of fact on a return must look like. The calculation reads text like "11605.00"; a flag typed as "no" would be read as
// true by the original's rules, so flags are stored as yes/no and turned into 1/0 here, and nothing is accepted that the calculation
// would misread. A key the calculation does not know is allowed (it is reported as "UNSUPPORTED fact ignored"), never guessed at.
import type { Facts } from './calc.ts';
import { STATES } from './states.ts';

export type FactKind = 'amount' | 'count' | 'flag' | 'text' | 'date' | { choice: string[] };

const AMOUNT = [
  /^w2\.\d+\.box(1|2|3|4|5|6|16|17|18|19)$/, /^w2\.\d+\.box12\.(d|dd|w)$/, /^int\.\d+\.box(1|4)$/, /^div\.\d+\.box(1a|1b|2a|4)$/, /^1098\.\d+\.box(1|2)$/,
  /^mortgage\.\d+\.(end_balance|avg_balance)$/, /^salt\.(state_estimated|real_estate|personal_property)$/, /^medical\.total$/, /^charity\.(cash|stock_ltcg_fmv)$/,
  /^capgain\.(short|long)$/, /^b\.\d+\.(short|long)_net$/, /^r\.\d+\.(box1|box2a|box4)$/, /^r_override\.\d+\.taxable$/, /^hsa\.direct_contributions$/,
  /^payments\.estimated$/, /^carryover\.capital_loss_(short|long)$/, /^nec\.\d+\.(box1|box4)$/, /^bus\.(receipts|expenses)\.(taxpayer|spouse)$/,
  /^qbi\.(w2wages|ubia)\.(taxpayer|spouse)$/, /^(tips|overtime)\.(taxpayer|spouse)$/, /^vehicle_loan\.interest$/, /^lot_override\.\d+\.\d+\.basis$/, /^donation\.\d+\.(shares|stated_value)$/,
];
const COUNT = [/^dependents\.(children_under_17|other)$/, /^hsa\.catchup_persons$/];
const FLAG = [/^r\.\d+\.(ira|taxable_not_determined)$/, /^r_override\.\d+\.exception$/, /^qbi\.sstb\.(taxpayer|spouse)$/,
  /^(taxpayer|spouse)\.(blind|dependent|ssn_valid)$/, /^qbi\.active\.(taxpayer|spouse)$/, /^vehicle_loan\.qualifies$/, /^taxpayer\.spouse_itemizes$/, /^spouse\.no_income_no_return_not_dependent$/];
const OWNER = [/^(div|int)\.\d+\.owner$/, /^r\.\d+\.owner$/, /^nec\.\d+\.owner$/, /^w2\.\d+\.owner$/];
const DATE = [/^(taxpayer|spouse)\.dob$/, /^mortgage\.\d+\.origination_date$/, /^r\.\d+\.date$/, /^donation\.\d+\.date$/];

export function factKind(key: string): FactKind | null {
  if (AMOUNT.some((r) => r.test(key))) return 'amount';
  if (COUNT.some((r) => r.test(key))) return 'count';
  if (FLAG.some((r) => r.test(key))) return 'flag';
  if (OWNER.some((r) => r.test(key))) return { choice: ['taxpayer', 'spouse'] };
  if (DATE.some((r) => r.test(key))) return 'date';
  if (key === 'taxpayer.state') return { choice: Object.keys(STATES) };
  if (key === 'hsa.coverage') return { choice: ['self', 'family'] };
  if (/^lot_override\.\d+\.\d+\.term$/.test(key)) return { choice: ['short', 'long', 'undetermined'] };
  if (/^r\.\d+\.code$/.test(key)) return 'text';
  if (/^donation\.\d+\.(org|type|ticker|goods_services)$/.test(key) || key === 'vehicle_loan.vin') return 'text';
  return null;
}

/** Why a value cannot be kept for this fact, or null when it can. */
export function factProblem(key: string, value: string): string | null {
  if (key === 'taxpayer.filing_status') return 'The filing status is set on the return itself, not as a fact.';
  const k = factKind(key);
  if (k === null || k === 'text') return null;
  if (k === 'amount') return /^-?\d+(\.\d+)?$/.test(value) ? null : 'Give an amount in digits, for example 1234.56 (no commas or currency signs).';
  if (k === 'count') return /^\d{1,3}$/.test(value) ? null : 'Give a whole number, for example 2.';
  if (k === 'flag') return value === 'yes' || value === 'no' ? null : 'Answer yes or no.';
  if (k === 'date') return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) ? null : 'Give a date as YYYY-MM-DD.';
  return k.choice.includes(value) ? null : `Choose one of: ${k.choice.join(', ')}.`;
}

/** The facts as the calculation reads them: flags become 1 or 0, the rest stay text; the filing status comes from the return. */
export function toEngineFacts(rows: { key: string; value: string }[], filingStatus: string | null): Facts {
  const f: Facts = {};
  if (filingStatus) f['taxpayer.filing_status'] = filingStatus;
  for (const { key: stored, value } of rows) {
    // A stored key is lower case (the file's own rule), but the form's box 12 codes are capital letters, and that is how the calculation names them.
    const key = stored.replace(/(\.box12\.)([a-z]+)$/, (_m, a: string, c: string) => a + c.toUpperCase());
    const k = factKind(stored);
    f[key] = k === 'flag' ? (value === 'yes' ? 1 : 0) : value;
  }
  return f;
}
