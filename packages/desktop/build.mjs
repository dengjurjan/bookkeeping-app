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
const product = process.env.BOOKS_PRODUCT_NAME || 'Bookkeeping';
const version = process.env.BOOKS_VERSION || rootPkg.version;
// On Windows npm is a .cmd file, which cannot be started without a shell. The arguments here are fixed words, never anything typed by a person.
const run = (cmd, args, cwd = root, env = {}) => {
  const cmdFile = process.platform === 'win32' && cmd === 'npm';
  return execFileSync(cmdFile ? 'npm.cmd' : cmd, args, { cwd, stdio: 'inherit', env: { ...process.env, ...env }, ...(cmdFile ? { shell: true } : {}) });
};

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
// the statement PDF reader runs as its own short-lived process (see packages/engine/src/pdf-text.ts), next to the bundle
cpSync(join(root, 'packages', 'engine', 'src', 'pdf-worker.mjs'), join(stage, 'pdf-worker.mjs'));

// the text recognition helper for scanned statements (macOS only: it uses Apple's Vision framework)
if (process.platform === 'darwin') {
  run('swiftc', ['-O', join(root, 'packages', 'engine', 'native', 'books-ocr.swift'), '-o', join(stage, 'books-ocr')]);
  // the account suggestion helper (Apple's on-device language model; needs macOS 26 or later at run time, else the plain rules are used)
  run('swiftc', ['-O', join(root, 'packages', 'engine', 'native', 'books-suggest.swift'), '-o', join(stage, 'books-suggest')]);
  // the bill reader (Apple's on-device model reads a dropped vendor bill; without it the plain rules read it)
  run('swiftc', ['-O', join(root, 'packages', 'engine', 'native', 'books-bill.swift'), '-o', join(stage, 'books-bill')]);
} else if (process.platform === 'win32') {
  // the text recognition helper for Windows: one self-contained file that uses the recognition built into Windows (needs the .NET SDK to build, nothing to run)
  const out = join(stage, 'win-ocr');
  run('dotnet', ['publish', join(root, 'packages', 'engine', 'native', 'windows', 'books-ocr', 'books-ocr.csproj'), '-c', 'Release', '-r', process.arch === 'arm64' ? 'win-arm64' : 'win-x64', '-o', out]);
  cpSync(join(out, 'books-ocr.exe'), join(stage, 'books-ocr.exe'));
  rmSync(out, { recursive: true, force: true });
  // there is no Apple Intelligence on Windows: the account and bill helpers are not part of this build, and the app says so
} else console.log('Skipping the text recognition helper: it exists for macOS and Windows only, so scanned statements are not readable in this build.');

// 3. what the installed app is made of
const deps = {
  'better-sqlite3-multiple-ciphers': rootPkg.dependencies['better-sqlite3-multiple-ciphers'],
  pdfkit: rootPkg.dependencies.pdfkit,
  'pdfjs-dist': rootPkg.dependencies['pdfjs-dist'],
  'electron-updater': JSON.parse(readFileSync(join(root, 'node_modules', 'electron-updater', 'package.json'), 'utf8')).version,
};
writeFileSync(join(stage, 'package.json'), JSON.stringify({
  name: 'books-desktop', productName: product, version, description: `${product}: bookkeeping on your own computer`, author: process.env.BOOKS_AUTHOR || product,
  main: 'main.mjs', type: 'module', private: true, dependencies: deps,
  // the same patched sub-package the root pins for the shipped updater (MI-112)
  ...(rootPkg.overrides?.['electron-updater'] ? { overrides: { 'electron-updater': rootPkg.overrides['electron-updater'] } } : {}),
  // the Linux .deb needs a home page; a build can name its own (BOOKS_HOMEPAGE), else the repository it was built from
  ...((process.env.BOOKS_HOMEPAGE || process.env.GITHUB_REPOSITORY) ? { homepage: process.env.BOOKS_HOMEPAGE || `https://github.com/${process.env.GITHUB_REPOSITORY}` } : {}),
}, null, 2));
run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts'], stage);
console.log(`Staged ${product} ${version} in ${stage}`);
