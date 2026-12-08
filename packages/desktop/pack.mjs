// Makes the installers from the staged app. Usage: node packages/desktop/pack.mjs [dir|mac|win|linux] (default: dir, an unpacked app for this computer).
// Branding comes from the environment: BOOKS_PRODUCT_NAME, BOOKS_APP_ID. BOOKS_UPDATE_URL turns on the update check in that build.
// Signing is never automatic: pass your own certificate through electron-builder's usual variables (CSC_LINK, CSC_KEY_PASSWORD, or CSC_NAME
// on a Mac, plus APPLE_ID for notarisation). Without them the installer is unsigned and the operating system will warn about it.
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkBuild } from './release-guard.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const what = process.argv[2] ?? 'dir';
const product = process.env.BOOKS_PRODUCT_NAME || 'Bookkeeping';
const appId = process.env.BOOKS_APP_ID || 'app.books.desktop';
const args = ['--config', 'electron-builder.yml', `-c.appId=${appId}`, `-c.productName=${product}`];
if (what === 'dir') args.push('--mac', 'dir', `--${process.arch === 'arm64' ? 'arm64' : 'x64'}`);
else if (['mac', 'win', 'linux'].includes(what)) args.push(`--${what}`);
else throw new Error(`Unknown target ${what}`);
if (process.env.BOOKS_UPDATE_URL) args.push('-c.publish.provider=generic', `-c.publish.url=${process.env.BOOKS_UPDATE_URL}`);
// A Mac signing identity (the name of a certificate in your keychain) is the only thing that switches signing on; the file default is "unsigned".
const signing = !!(process.env.CSC_LINK || process.env.CSC_NAME);
if (process.env.CSC_NAME && (what === 'mac' || what === 'dir')) args.push(`-c.mac.identity=${process.env.CSC_NAME}`);
// A signed Mac build needs the hardened runtime, or Apple will not notarise it (the file default of false is for unsigned development builds).
if (signing && (what === 'mac' || what === 'dir')) args.push('-c.mac.hardenedRuntime=true');
if (!signing) { process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'false'; console.log('No signing certificate supplied: this build will be UNSIGNED.'); }
const problems = checkBuild({ release: process.env.BOOKS_RELEASE === '1', signing, updateUrl: process.env.BOOKS_UPDATE_URL });
if (problems.length) { for (const p of problems) console.error('Refusing to build: ' + p); process.exit(1); }
// the builder's own script, run by this Node: the .bin shortcut is a .cmd file on Windows, which cannot be started without a shell
execFileSync(process.execPath, [join(root, 'node_modules', 'electron-builder', 'cli.js'), ...args], { cwd: here, stdio: 'inherit', env: process.env });
