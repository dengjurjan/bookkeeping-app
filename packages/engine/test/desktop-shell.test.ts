// The desktop shell cannot run inside the test suite, so the settings that keep it safe are pinned here:
// loosening any of them fails a test and has to be done on purpose.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const main = readFileSync(join(here, '../../desktop/src/main.ts'), 'utf8');
const preload = readFileSync(join(here, '../../desktop/src/preload.cjs'), 'utf8');
const builder = readFileSync(join(here, '../../desktop/electron-builder.yml'), 'utf8');

test('the window cannot reach Node, other sites, or anything but the app', () => {
  for (const must of ['contextIsolation: true', 'sandbox: true', 'nodeIntegration: false', 'webSecurity: true', 'allowRunningInsecureContent: false'])
    assert.ok(main.includes(must), `main.ts must keep ${must}`);
  assert.doesNotMatch(main, /nodeIntegration:\s*true|contextIsolation:\s*false|sandbox:\s*false|webSecurity:\s*false/);
  assert.match(main, /setPermissionRequestHandler\(\(_wc, _perm, cb\) => cb\(false\)\)/);
  assert.match(main, /onBeforeRequest/);
  assert.match(main, /will-navigate/);
  assert.match(main, /setWindowOpenHandler/);
  assert.match(main, /requestSingleInstanceLock/);
  assert.match(main, /listen\(p, '127\.0\.0\.1'/); // a private port, on this computer only (the last one used if free, else any free one)
  assert.equal((main.match(/\.listen\(/g) ?? []).length, 1, 'the engine is started in exactly one place, and that place names the loopback address');
  assert.doesNotMatch(main, /listen\([^)]*'0\.0\.0\.0'/);
  assert.match(main, /devTools: IS_DEV/);
});

test('the screens can ask the shell only for four things, and the shell checks who is asking', () => {
  assert.deepEqual([...preload.matchAll(/^\s{2}(\w+):/gm)].map((m) => m[1]), ['isDesktop', 'pickBackupFile', 'pickBackupFolder', 'pickFolder', 'showCompanyFolder', 'info']);
  assert.doesNotMatch(preload, /exposeInMainWorld\('(?!booksDesktop)/);
  assert.equal((main.match(/trusted\(e\)/g) ?? []).length >= 3, true);
});

test('installers are never signed by accident and the build names no one in particular', () => {
  assert.match(builder, /identity: null/);
  assert.match(builder, /asarUnpack:[\s\S]*better-sqlite3-multiple-ciphers/);
  assert.doesNotMatch(builder, /CSC_LINK|CSC_KEY_PASSWORD|APPLE_ID|APPLE_APP_SPECIFIC|password\s*:/i); // no secret ever lives in a file
});

test('the packaged program has its Node back doors switched off', () => {
  for (const must of ['runAsNode: false', 'enableNodeOptionsEnvironmentVariable: false', 'enableNodeCliInspectArguments: false', 'onlyLoadAppFromAsar: true', 'enableEmbeddedAsarIntegrityValidation: true'])
    assert.ok(builder.includes(must), `electron-builder.yml must keep ${must}`);
});

const pack = readFileSync(join(here, '../../desktop/pack.mjs'), 'utf8');

test('every window the program opens, pop-ups included, is stopped from being steered elsewhere', () => {
  assert.match(main, /web-contents-created/);
  assert.match(main, /contents\.on\('will-navigate'/);
  assert.match(main, /contents\.on\('will-redirect'/);
  assert.match(main, /will-attach-webview/);
  assert.ok(main.indexOf('guardAllContents();') < main.indexOf('createWindow();', main.indexOf('whenReady')), 'the guard is in place before the first window exists');
});

test('an error that comes back straight after a restart stops the program instead of restarting it forever', () => {
  assert.match(main, /process\.argv\.includes\(RELAUNCHED\)\) app\.relaunch/);
});

test('signed Mac builds use the hardened runtime, and file:// gets no extra powers', () => {
  assert.match(pack, /if \(signing && \(what === 'mac' \|\| what === 'dir'\)\) args\.push\('-c\.mac\.hardenedRuntime=true'\)/);
  assert.match(builder, /grantFileProtocolExtraPrivileges: false/);
});

// Security audit S7, S12 and S14 cannot be run here (they need the screens or Electron), so what keeps them true is pinned as source.
const company = readFileSync(join(here, '../../ui/src/Company.tsx'), 'utf8');

test('S7: new companies are encrypted unless the person unticks it, and an unencrypted file shows a red warning on the Company page', () => {
  assert.match(company, /const \[protect, setProtect\] = useState\(true\)/);
  assert.match(company, /This company file is not encrypted\. Anyone who can open this computer's folders can read it/);
});

test('S12: after an uncaught error the shell makes a backup before it says anything, restarts once, and stops instead of looping', () => {
  const h = main.slice(main.indexOf("process.on('uncaughtException'"));
  const backup = h.indexOf('workspace?.backupNow()'); const box = h.indexOf('dialog.showErrorBox'); const relaunch = h.indexOf('app.relaunch');
  assert.ok(backup > 0 && box > backup && relaunch > box, 'order: backup, tell the person, restart');
  assert.match(h, /if \(!process\.argv\.includes\(RELAUNCHED\)\) app\.relaunch/);
  assert.match(h, /if \(crashing\) return/);
  assert.match(h, /app\.exit\(1\)/);
});

test('S14: the updater refuses downgrades and pre-releases, and a signing identity is only ever supplied by the person who ships', () => {
  assert.match(main, /autoUpdater\.allowDowngrade = false/);
  assert.match(main, /autoUpdater\.allowPrerelease = false/);
  assert.match(builder, /identity: null/);
  const pack = readFileSync(join(here, '../../desktop/pack.mjs'), 'utf8');
  assert.match(pack, /process\.env\.CSC_NAME/);
});

test('SEC-19: an installed program has no developer tools in any window (the pop-up included) and lets no devtools or extension address through', () => {
  assert.equal((main.match(/devTools: IS_DEV/g) ?? []).length, 2, 'the main window and the pop-up window both turn developer tools off outside development');
  assert.match(main, /IS_DEV && \(u\.startsWith\('devtools:'\) \|\| u\.startsWith\('chrome-extension:'\)\)/);
  assert.doesNotMatch(main, /\|\| u\.startsWith\('devtools:'\)/, 'devtools: must only be allowed inside the IS_DEV condition');
});

test('the updater is taken from the default export: its named export is missing when imported as a module', async () => {
  assert.match(main, /const \{ autoUpdater \} = \(await import\('electron-updater'\)\)\.default;/);
  const m = await import('electron-updater') as any;
  assert.equal('autoUpdater' in m, false);
  assert.ok(Object.getOwnPropertyDescriptor(m.default, 'autoUpdater')?.get);
});
