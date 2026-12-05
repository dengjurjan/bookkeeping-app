// Long random runs of the whole engine (see packages/engine/test/fuzz-lib.ts).
//   node scripts/long-run.ts                    200 seeds x 600 operations, every decimal setting
//   node scripts/long-run.ts 50 1000            50 seeds x 1000 operations
// Prints a summary and exits with an error if any run left the books unhealthy. "Leaks" (a mistake only the database refused) are listed too.
import { fuzz, type FuzzResult } from '../packages/engine/test/fuzz-lib.ts';

const seeds = Number(process.argv[2] ?? 200);
const ops = Number(process.argv[3] ?? 600);
const placesList = [0, 1, 2, 3, 4, 6];
const t0 = Date.now();
let done = 0; let refused = 0; const refusedBy: Record<string, number> = {}; const failures: FuzzResult[] = []; const leaks = new Map<string, { n: number; example: string; seed: number; places: number }>();
for (let seed = 1; seed <= seeds; seed++) {
  const places = placesList[seed % placesList.length];
  const r = fuzz({ seed, ops, places, checkEvery: 25 });
  done += r.done;
  for (const [c, n] of Object.entries(r.refused)) { refused += n; refusedBy[c] = (refusedBy[c] ?? 0) + n; }
  for (const l of r.leaks) { const k = `${l.op}: ${l.message.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '<id>').slice(0, 110)}`; const cur = leaks.get(k); if (cur) cur.n++; else leaks.set(k, { n: 1, example: l.message, seed, places }); }
  if (r.failure) { failures.push(r); console.log(`seed ${seed} (${places} places) FAILED: ${r.failure}`); }
  if (seed % 25 === 0) console.log(`  ... ${seed}/${seeds} runs, ${done} operations done, ${refused} refused, ${failures.length} failures, ${leaks.size} kinds of leak`);
}
console.log(`\n${seeds} runs x ${ops} operations in ${((Date.now() - t0) / 1000).toFixed(0)}s: ${done} accepted, ${refused} refused by the engine, ${failures.length} runs left the books unhealthy.`);
console.log('Most common refusals:', Object.entries(refusedBy).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([c, n]) => `${c} ${n}`).join(', '));
if (leaks.size) { console.log(`\nMistakes only the database caught (the engine should have said so first): ${leaks.size} kinds`); for (const [k, v] of [...leaks].sort((a, b) => b[1].n - a[1].n)) console.log(`  ${v.n}x ${k}   (seed ${v.seed}, ${v.places} places)`); }
process.exit(failures.length ? 1 : 0);
