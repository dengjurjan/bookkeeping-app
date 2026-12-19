// What-if scenarios (PLAN.md MI-110; taxapp's "try as what-if (not saved)"). A scenario takes the confirmed facts, puts a few trial values over them (and, if asked, another
// filing status) and works the calculation again. Nothing is stored. Each trial value is held to the same rule as a fact a person types, and a key the calculation does
// not read is refused, not ignored, so a what-if never looks like it changed something it did not. The answer is always labelled as a what-if and carries the same
// blockers and rules-not-applied as the return, and only the key lines are compared.
import { ApiError } from '../errors.ts';
import { calculateReturn, type BlockerInfo, type Calculation, type LinkInput } from './assemble.ts';
import { factKind, factProblem } from './facts.ts';
import { scenarioInput } from '../../../shared/src/index.ts';

export const COMPARED = ['1a', '2b', '3b', '7', '9', '11', '12', '15', '16', '19', '24', '25', '33', '34', '37'];
type Inputs = { taxYear: number; filingStatus: string | null; facts: { key: string; value: string }[]; links: LinkInput[]; blockers: BlockerInfo[] };

export function runScenario(base: Inputs, baseCalc: Calculation, body: unknown) {
  const parsed = scenarioInput.safeParse(body);
  if (!parsed.success) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', parsed.error.issues.map((x) => ({ path: x.path.join('.'), message: x.message })));
  const { changes, filingStatus } = parsed.data;
  if (!changes.length && !filingStatus) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'changes', message: 'Give at least one value to try, or another filing status' }]);
  const issues: { path: string; message: string }[] = [];
  changes.forEach((c, i) => {
    if (c.key === 'taxpayer.filing_status') { issues.push({ path: `changes.${i}.key`, message: 'Try another filing status with the filing status choice, not as a value.' }); return; }
    if (factKind(c.key) === null) { issues.push({ path: `changes.${i}.key`, message: 'The calculation does not read this fact, so trying it would change nothing.' }); return; }
    const p = factProblem(c.key, c.value);
    if (p) issues.push({ path: `changes.${i}.value`, message: p });
  });
  if (issues.length) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', issues);
  if (base.filingStatus === null && !filingStatus) throw new ApiError(409, 'no_filing_status', 'Choose the filing status first.');
  const facts = [...base.facts.filter((f) => !changes.some((c) => c.key === f.key)), ...changes.map((c) => ({ key: c.key, value: c.value }))];
  const alt = calculateReturn({ ...base, filingStatus: filingStatus ?? base.filingStatus, facts });
  if (alt.error) throw new ApiError(422, 'scenario_failed', alt.error);
  const at = (c: Calculation, k: string) => c.lines.find((l) => l.key === k)?.value ?? '0';
  const rows = COMPARED.map((k) => {
    const a = at(baseCalc, k), b = at(alt, k);
    const mi = (x: string) => BigInt(Math.round(Number(x) * 100));
    const d = mi(b) - mi(a), abs = d < 0n ? -d : d;
    return { line: k, base: a, whatIf: b, change: `${d < 0n ? '-' : ''}${abs / 100n}.${String(abs % 100n).padStart(2, '0')}` };
  }).filter((r) => r.base !== '0' || r.whatIf !== '0');
  return {
    label: 'WHAT-IF: nothing was saved and this is not your return.',
    changes: changes.map((c) => ({ key: c.key, value: c.value })), filingStatus: filingStatus ?? null,
    rows, warnings: alt.warnings, blockers: alt.blockers.filter((b) => b.open), notModeled: alt.notModeled,
  };
}
