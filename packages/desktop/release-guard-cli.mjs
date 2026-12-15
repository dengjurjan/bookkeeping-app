// Runs the release guard as its own step (the workflow calls this before the installers are made), so a missing certificate or update
// address is stated on its own line instead of being hidden inside the packaging script. Owner's rule (2026-12-15): it WARNS, it does not
// stop the build; pass --refuse to make the same findings fatal. Reads the same environment pack.mjs does.
import { checkBuild } from './release-guard.mjs';

const refuse = process.argv.includes('--refuse');
const signing = !!(process.env.CSC_LINK || process.env.CSC_NAME);
const release = process.env.BOOKS_RELEASE === '1';
const problems = checkBuild({ release, signing, updateUrl: process.env.BOOKS_UPDATE_URL });
if (!problems.length) { console.log(`Release guard: nothing to report (${release ? 'release' : 'not a release'} build, ${signing ? 'signed' : 'unsigned'}).`); process.exit(0); }
for (const p of problems) console.log(`${process.env.GITHUB_ACTIONS ? '::warning title=Release guard::' : 'Release guard: '}${p}`);
if (refuse) process.exit(1);
console.log('These are warnings only: the build goes on, and anything it makes is NOT fit to hand to other people.');
