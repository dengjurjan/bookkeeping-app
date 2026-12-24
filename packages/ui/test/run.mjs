// Runs the UI tests: each packages/ui/test/*.test.tsx is bundled (screens, JSX and the shared code; packages stay as installed) and run with node:test.
// The test files only look at what a person would see and do, through the page's own screens.
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');
const out = join(here, '..', '.test-build'); // inside the project, so the bundled tests find the installed packages
rmSync(out, { recursive: true, force: true }); mkdirSync(out, { recursive: true });
const tests = readdirSync(here).filter((f) => f.endsWith('.test.tsx') && (!process.argv[2] || f.includes(process.argv[2]))).map((f) => join(here, f));
// with no file, `node --test` would go looking for every test in the project
if (!tests.length) { console.error(`No UI test file has "${process.argv[2]}" in its name.`); process.exit(1); }
try {
  await build({
    entryPoints: [...tests, join(here, 'dom.ts')], outdir: out, bundle: true, format: 'esm', platform: 'node', target: 'node24', packages: 'external', jsx: 'automatic', outExtension: { '.js': '.mjs' },
    alias: { '@shared': join(root, 'packages', 'shared', 'src') }, loader: { '.css': 'empty' }, define: { 'import.meta.env': '{"PROD":false}' }, logLevel: 'error',
  });
  const files = readdirSync(out).filter((f) => f.endsWith('.test.mjs')).map((f) => join(out, f));
  const r = spawnSync(process.execPath, ['--import', join(out, 'dom.mjs'), '--test', '--test-concurrency=1', ...files], { stdio: 'inherit', cwd: root, timeout: 500000, killSignal: 'SIGKILL' });
  process.exitCode = r.status ?? 1;
} finally { if (!process.env.KEEP) rmSync(out, { recursive: true, force: true }); }
