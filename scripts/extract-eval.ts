// Scores how well documents are read, against an answer sheet the owner wrote (PLAN.md 15.7). See docs/EXTRACTION-TEST-SET.md.
//   node scripts/extract-eval.ts <folder> --init     make a blank answers.csv listing the documents in the folder
//   node scripts/extract-eval.ts <folder>            read every document with the plain rules and print the scores
//   node scripts/extract-eval.ts <folder> --model    the same, asking Apple's on-device model too (a Mac)
//   add --json to print the full result instead of the summary
// The folder must be outside the repository: real documents are never kept in it.
import { evaluateFolder, formatReport, writeBlankSheet } from '../packages/engine/src/extract-eval.ts';

const args = process.argv.slice(2);
const folder = args.find((a) => !a.startsWith('--'));
if (!folder) { console.error('Usage: node scripts/extract-eval.ts <folder> [--init] [--model] [--json]'); process.exit(2); }
try {
  if (args.includes('--init')) {
    const r = writeBlankSheet(folder);
    console.log(`Made ${r.path} with ${r.files} rows. Fill in the correct answers (dates as YYYY-MM-DD, totals as plain numbers), then run again without --init.`);
  } else {
    const report = await evaluateFolder(folder, { useModel: args.includes('--model') });
    console.log(args.includes('--json') ? JSON.stringify(report, null, 2) : formatReport(report));
  }
} catch (e) {
  console.error(e instanceof Error ? e.message : 'Something went wrong.');
  process.exit(1);
}
