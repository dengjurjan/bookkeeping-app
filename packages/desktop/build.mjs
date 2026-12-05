// Builds the desktop app into packages/desktop/stage: the screens, the shell and engine as one file, and only the
// runtime packages that cannot be bundled. Staging in its own folder means the program's native database library is
// rebuilt for Electron there and never touches the copy the tests use.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const stage = join(here, 'stage');
const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const product = process.env.BOOKS_PRODUCT_NAME || 'Books';
const version = process.env.BOOKS_VERSION || rootPkg.version;
const run = (cmd, args, cwd = root, env = {}) => execFileSync(cmd, args, { cwd, stdio: 'inherit', env: { ...process.env, ...env } });

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

// 1. the screens
run(process.execPath, [join(root, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', 'packages/ui', '--outDir', join(stage, 'ui'), '--emptyOutDir']);

// 2. the shell and the engine as one file. These stay outside because they hold native code or data files.
const external = ['electron', 'better-sqlite3-multiple-ciphers', 'pdfkit', 'electron-updater'];
await build({
  entryPoints: [join(here, 'src', 'main.ts')], outfile: join(stage, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node24',
  external, sourcemap: false, minify: false, legalComments: 'none',
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
cpSync(join(here, 'src', 'preload.cjs'), join(stage, 'preload.cjs'));

// 3. what the installed app is made of
const deps = {
  'better-sqlite3-multiple-ciphers': rootPkg.dependencies['better-sqlite3-multiple-ciphers'],
  pdfkit: rootPkg.dependencies.pdfkit,
  'electron-updater': JSON.parse(readFileSync(join(root, 'node_modules', 'electron-updater', 'package.json'), 'utf8')).version,
};
writeFileSync(join(stage, 'package.json'), JSON.stringify({
  name: 'books-desktop', productName: product, version, description: `${product}: bookkeeping on your own computer`, author: process.env.BOOKS_AUTHOR || product,
  main: 'main.mjs', type: 'module', private: true, dependencies: deps,
}, null, 2));
run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts'], stage);
console.log(`Staged ${product} ${version} in ${stage}`);
