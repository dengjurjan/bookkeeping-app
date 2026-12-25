// The desktop shell: starts the engine inside the app, serves the built screens from it on a private port that only this
// computer can reach, and shows them in a locked-down window. The engine, not the shell, owns every rule about the books;
// the shell only opens windows, picks files and keeps a second copy of the program from running at once.
import { app, BrowserWindow, Menu, dialog, ipcMain, safeStorage, session, shell, type MenuItemConstructorOptions } from 'electron';
import type { Server } from 'node:https';
import type { RequestListener } from 'node:http';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { createApp, limitRequests, startMailMonitor, startRecurringTimer } from '../../engine/src/server.ts';
import { createSecureServer, judgeEngineCertificate, makeLoopbackCertificate } from '../../engine/src/tls.ts';
import { sameOrigin } from '../../engine/src/origin.ts';
import { createWorkspace, type Workspace } from '../../engine/src/workspace.ts';
import { defaultDataDir, userDataDir } from '../../engine/src/data-dir.ts';
import { createSecretStore } from '../../engine/src/secrets.ts';
import { checkHub, sealHub } from '../../engine/src/shell-seal.ts';
import { scrubOverrides } from '../../engine/src/lockdown.ts';
import { createHubControl, startNetworkListener } from '../../engine/src/network.ts';
import { announce } from '../../engine/src/discovery.ts';
import { createHub } from '../../engine/src/hub.ts';
import { createShellApp, type AppMode, type SpokeLink } from '../../engine/src/spoke.ts';

const here = dirname(fileURLToPath(import.meta.url));
// A packaged program does not obey the environment's development settings (where the OCR tool or the AI service is, where the data lives).
if (app.isPackaged) scrubOverrides();
const PRODUCT = process.env.BOOKS_PRODUCT_NAME || 'Bookkeeping';
const IS_DEV = !app.isPackaged && process.env.BOOKS_DESKTOP_DEV === '1';

app.setName(PRODUCT);
// An install made when the program was still called Books keeps its settings, company list and key store where they are (see userDataDir).
if (!app.commandLine.hasSwitch('user-data-dir')) app.setPath('userData', userDataDir({ appData: app.getPath('appData'), product: PRODUCT, exists: existsSync }));

/** The folder company files live in unless a company is saved elsewhere: ~/<product>/Data (see defaultDataDir). */
function dataDir(): string {
  const has = (d: string) => { try { return readdirSync(d).some((f) => f.endsWith('.books')); } catch { return false; } };
  const dir = process.env.BOOKS_DATA_DIR || defaultDataDir({ home: app.getPath('home'), documents: app.getPath('documents'), product: PRODUCT, hasCompanyFiles: has });
  mkdirSync(dir, { recursive: true });
  return dir;
}
const settingsFile = () => join(app.getPath('userData'), 'shell.json');
type ShellSettings = {
  lastCompany?: string; port?: number;
  /** What this computer is for. Absent until chosen (or until an install that already has books is recognized as standalone). */
  mode?: 'standalone' | 'spoke';
  /** The server this computer is connected to, in spoke mode. The device credential is NOT here: it is in the secret store. */
  hub?: { host: string; port: number; fingerprint: string; deviceId: string; hubName: string | null };
  /** A signature over the server's address and certificate, made with a key in the keychain (see shell-seal.ts): a rewritten shell.json is ignored. */
  hubSeal?: string;
};
function readShell(): ShellSettings {
  try { return JSON.parse(readFileSync(settingsFile(), 'utf8')); } catch { return {}; }
}
function writeShell(v: Partial<ShellSettings>) {
  try { mkdirSync(app.getPath('userData'), { recursive: true }); writeFileSync(settingsFile(), JSON.stringify({ ...readShell(), ...v }), { mode: 0o600 }); } catch { /* not worth stopping for */ }
}
/** Replaces a whole setting, including removing it (writeShell only adds and changes). */
function dropShell(...keys: (keyof ShellSettings)[]) {
  try { const v = readShell(); for (const k of keys) delete v[k]; writeFileSync(settingsFile(), JSON.stringify(v), { mode: 0o600 }); } catch { /* not worth stopping for */ }
}
const HUB_CREDENTIAL = 'hub.credential';
const hubCredentials = () => createSecretStore(join(app.getPath('userData'), 'private'), { available: () => safeStorage.isEncryptionAvailable(), encrypt: (s) => safeStorage.encryptString(s), decrypt: (b) => safeStorage.decryptString(b) });

/** The mode now. An install that already has books (a company file, or one remembered) is standalone without being asked; a new one is asked. */
function currentMode(): AppMode {
  if (process.env.BOOKS_MODE === 'standalone') return 'standalone';
  const m = readShell().mode;
  if (m) return m;
  const has = (d: string) => { try { return readdirSync(d).some((f) => f.endsWith('.books')); } catch { return false; } };
  const dir = process.env.BOOKS_DATA_DIR || defaultDataDir({ home: app.getPath('home'), documents: app.getPath('documents'), product: PRODUCT, hasCompanyFiles: has });
  return readShell().lastCompany || has(dir) || existsSync(join(app.getPath('userData'), 'companies.json')) ? 'standalone' : null;
}
const getLink = (): SpokeLink | null => {
  const shellNow = readShell(); const h = shellNow.hub;
  if (!h) return null;
  try {
    const store = hubCredentials();
    const credential = store.get(HUB_CREDENTIAL);
    if (!credential) return null;
    const verdict = checkHub(store, h, shellNow.hubSeal);
    // A pairing made before signatures existed is signed now, once, and trusted as it stands (the owner's decision, 2026-12-15).
    if (verdict === 'unsigned') writeShell({ hubSeal: sealHub(store, h) });
    else if (verdict === 'tampered') { console.error('shell.json: the server this computer was paired with does not match its signature, so it is ignored. Pair this computer again.'); return null; }
    return { ...h, credential };
  } catch (e: any) { console.error('shell.json: the pairing cannot be checked:', e?.message ?? e); return null; }
};
function saveLink(link: SpokeLink | null) {
  const store = hubCredentials();
  if (!link) { store.delete(HUB_CREDENTIAL); dropShell('hub', 'hubSeal', 'mode'); return; }
  store.set(HUB_CREDENTIAL, link.credential);
  const hub = { host: link.host, port: link.port, fingerprint: link.fingerprint, deviceId: link.deviceId, hubName: link.hubName };
  writeShell({ mode: 'spoke', hub, hubSeal: sealHub(store, hub) });
}

let workspace: Workspace | null = null;
let server: Server | null = null;
/** Closes the second listener and its announcement (see network.ts); set once the engine is running. */
let closeNetwork: (() => Promise<void>) | null = null;
let origin = '';
/** What answers the window's requests now: the first-run choice or the spoke proxy, then (standalone) the engine. Swapped when the person chooses. */
let handler: RequestListener = (_req, res) => { res.writeHead(503); res.end(); };
let appMode: AppMode = null;
/** SHA-256 of the certificate the engine made at this start; the only one the window accepts from the engine. */
let engineFingerprint = '';
let mainWindow: BrowserWindow | null = null;
let startupProblem: string | null = null;
/** Made fresh every time the program starts. Only this window's own requests carry it, so no other program on the computer can use the engine. */
const SECRET = randomBytes(32).toString('hex');

/** Starts the local server for the window. What it answers with depends on the mode (see `handler`). */
async function startShell(): Promise<void> {
  const uiDir = join(here, 'ui');
  // Encrypted even though it never leaves this computer: a certificate made now and kept in memory only, which the window trusts by its
  // fingerprint and nothing else (see lockDownSession).
  const creds = makeLoopbackCertificate();
  engineFingerprint = creds.fingerprint;
  server = limitRequests(createSecureServer(creds, (req, res) => handler(req, res)));
  appMode = currentMode();
  const shellApp = createShellApp({
    uiDir, secret: SECRET, getMode: () => appMode === 'spoke' ? 'spoke' : null, getLink, saveLink: (l) => { saveLink(l); appMode = l ? 'spoke' : null; },
    chooseStandalone: async () => { await startEngine(uiDir); writeShell({ mode: 'standalone' }); appMode = 'standalone'; },
  });
  handler = shellApp;
  if (appMode === 'standalone') await startEngine(uiDir);
  // The same private port as last time when it is free: the screens keep what they remember (a collapsed menu, for one) per address, and a new
  // random port at every start would make them forget it. If that port is taken, any free one is used and remembered instead.
  const listenOn = (p: number) => new Promise<void>((resolve, reject) => { server!.once('error', reject); server!.listen(p, '127.0.0.1', () => resolve()); });
  const wanted = readShell().port;
  try { await listenOn(wanted && wanted > 1024 ? wanted : 0); } catch { server.removeAllListeners('error'); await listenOn(0); }
  const port = (server.address() as AddressInfo).port;
  if (port !== wanted) writeShell({ port });
  origin = `https://127.0.0.1:${port}`;
  if (process.env.BOOKS_PORT_FILE) writeFileSync(process.env.BOOKS_PORT_FILE, String(port));
}

/** Standalone: the engine runs inside the app and holds the books. Also, only if the switch file says so, it serves other computers. */
async function startEngine(uiDir: string): Promise<void> {
  if (workspace) return;
  const dir = dataDir();
  // AI keys belong to this computer: outside the company files and the documents folder, under the operating system's protection.
  const secrets = createSecretStore(join(app.getPath('userData'), 'private'), { available: () => safeStorage.isEncryptionAvailable(), encrypt: (s) => safeStorage.encryptString(s), decrypt: (b) => safeStorage.decryptString(b) });
  workspace = createWorkspace({ dataDir: dir, deviceId: `desktop-${app.getPath('home').length}`, requireApprovedPaths: true, secrets, registryPath: join(app.getPath('userData'), 'companies.json') });
  // Reopen the company that was open last time. A wrong or missing password is the screens' business; anything else is shown.
  const last = readShell().lastCompany;
  const there = workspace.listFiles().filter((f) => !f.missing).map((f) => f.file);
  const candidate = last && there.includes(last) ? last : (there[0] ?? null);
  if (candidate) {
    try { workspace.open({ file: candidate }); } catch (e: any) {
      if (e?.code !== 'password_required' && e?.code !== 'wrong_password') startupProblem = `${candidate} could not be opened: ${e?.message ?? e}`;
    }
  }
  // Companies whose password the Administrator chose to keep in the keychain open by themselves, so they are served and their mailboxes watched.
  try { workspace.unlockStored(candidate); } catch (e: any) { console.error('unlock at start:', e); }
  const hub = createHub({ dir: app.getPath('userData') }); // this computer's connected devices; the network side is below
  // Off unless the owner turned it on (the file hub.json in the program folder remembers it). A failure here (certificate, port taken) must not
  // stop the app from opening.
  const ws = workspace!;
  const hubControl = createHubControl({
    dir: app.getPath('userData'),
    start: (settings) => startNetworkListener({ settings, secrets,
      handler: createApp(ws, { hub, channel: 'network' }), prepare: () => ws.setHubMode(true), onState: (r) => hub.setRunning(!!r, r?.fingerprint, r ?? undefined),
    }),
    announce: (l) => announce({ port: l.port, fingerprint: l.fingerprint }),
    afterDisable: () => ws.setHubMode(false),
  });
  closeNetwork = () => hubControl.close();
  handler = createApp(workspace, { devLog: IS_DEV, uiDir, secret: SECRET, hub, hubControl, loginItem });
  // The mail monitor: without this the app never looked at mailboxes by itself (only the standalone server did).
  startMailMonitor(workspace, (file, message) => console.error(`The mail check failed for ${file}: ${message}`));
  startRecurringTimer(workspace, (file, message) => console.error(`The recurring timer failed for ${file}: ${message}`));
  try {
    await hubControl.startFromFile();
  } catch (e: any) { startupProblem = `The server side could not start: ${e?.message ?? e}`; }
}


let quitBackedUp = false;
function currentCompanyFile(): string | undefined {
  const i = workspace?.info() as { open?: boolean; file?: string } | undefined;
  return i && i.open ? i.file?.split(/[\\/]/).pop() : undefined;
}

// ------------------------------------------------------------------ window and safety
function lockDownSession() {
  const ses = session.defaultSession;
  // The engine's address is trusted only when it presents the certificate made at this start. Any other certificate for it, however valid it
  // looks, is refused, so another program that has taken the port cannot pose as the engine. Every other address is judged as usual.
  ses.setCertificateVerifyProc((request, cb) => {
    const verdict = judgeEngineCertificate(request.hostname, request.certificate.data, engineFingerprint);
    cb(verdict === 'accept' ? 0 : verdict === 'refuse' ? -2 : -3); // -3: not ours, Chromium's own verdict
  });
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  ses.setPermissionCheckHandler(() => false);
  // Every request the window makes to the engine carries the secret, added here, below the page, so the page's own scripts never see it.
  ses.webRequest.onBeforeSendHeaders((details, cb) => {
    const u = details.url;
    if (u.startsWith(origin + '/') || u === origin) cb({ requestHeaders: { ...details.requestHeaders, 'x-books-secret': SECRET } });
    else cb({ requestHeaders: details.requestHeaders });
  });
  // Nothing may be fetched from anywhere but the engine in this app, whatever a page tries.
  ses.webRequest.onBeforeRequest((details, cb) => {
    const u = details.url;
    // The developer tools and browser extensions exist only in a development run; an installed program has neither (SEC-19).
    const ok = u.startsWith(origin + '/') || u === origin || u.startsWith('blob:' + origin) || u.startsWith('data:') || (IS_DEV && (u.startsWith('devtools:') || u.startsWith('chrome-extension:')));
    cb({ cancel: !ok });
  });
}

/**
 * A rule for every page this program ever opens, including pop-up windows (a generated PDF) and anything added later: it may not be steered
 * to another address by a link, a redirect or a script, and it may not embed a web view. The main window adds its own, stricter, rules.
 */
function guardAllContents() {
  app.on('web-contents-created', (_e, contents) => {
    const allowed = (url: string) => url.startsWith(origin + '/') || url === origin || url.startsWith('blob:' + origin);
    contents.on('will-navigate', (e, url) => { if (!allowed(url)) { e.preventDefault(); openOutside(url); } });
    contents.on('will-redirect', (e, url) => { if (!allowed(url)) { e.preventDefault(); openOutside(url); } });
    contents.on('will-attach-webview', (e) => e.preventDefault());
    contents.setWindowOpenHandler(({ url }) => { openOutside(url); return { action: 'deny' }; });
  });
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1280, height: 860, minWidth: 980, minHeight: 640, show: false, title: PRODUCT, backgroundColor: '#ffffff',
    webPreferences: {
      preload: join(here, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true,
      allowRunningInsecureContent: false, spellcheck: false, devTools: IS_DEV,
    },
  });
  mainWindow = win;
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => { if (mainWindow === win) mainWindow = null; });
  // Links never navigate this window away from the app. A web link opens in the user's browser; a generated file (a PDF) opens in a plain window.
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(origin + '/') && url !== origin) { e.preventDefault(); openOutside(url); } });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('blob:' + origin)) {
      return { action: 'allow', overrideBrowserWindowOptions: { width: 900, height: 1000, title: PRODUCT, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, devTools: IS_DEV } } };
    }
    openOutside(url);
    return { action: 'deny' };
  });
  void win.loadURL(origin + '/');
  return win;
}

function openOutside(url: string) {
  try { if (new URL(url).protocol === 'https:') void shell.openExternal(url); } catch { /* not a URL: ignore */ }
}

// ------------------------------------------------------------------ launch at login (MI-109)
/**
 * Whether this program starts when this computer's person signs in to the computer. It is done only for an installed program, on a Mac or a Windows computer,
 * and only when the engine asks (an owner switched it, see login-item.ts): nothing here sets it at start-up, so it stays off until then. The screens have no door
 * to this of their own (preload.cjs): they reach it only through the engine, which checks who is asking.
 */
const loginItem = {
  supported: app.isPackaged && (process.platform === 'darwin' || process.platform === 'win32'),
  get: () => app.getLoginItemSettings().openAtLogin,
  set: (on: boolean) => { app.setLoginItemSettings({ openAtLogin: on }); },
};

// ------------------------------------------------------------------ messages from the screens
function registerIpc() {
  // Only the app's own top-level page: exactly this origin (not one that merely starts with it), and not a frame inside it.
  const trusted = (e: Electron.IpcMainInvokeEvent) => !!e.senderFrame && !!mainWindow && e.senderFrame === mainWindow.webContents.mainFrame && sameOrigin(e.senderFrame.url, origin);
  ipcMain.handle('books:pick-backup', async (e) => {
    if (!trusted(e)) return null;
    const r = await dialog.showOpenDialog(mainWindow!, { title: 'Choose a company or backup file', properties: ['openFile'], filters: [{ name: 'Company files', extensions: ['books'] }] });
    const picked = r.canceled ? null : r.filePaths[0] ?? null;
    if (picked) workspace?.approveImportPath(picked); // the engine accepts a path to import only if it was chosen here
    return picked;
  });
  ipcMain.handle('books:pick-folder', async (e) => {
    if (!trusted(e)) return null;
    const r = await dialog.showOpenDialog(mainWindow!, { title: 'Choose where to save the new company', buttonLabel: 'Choose folder', defaultPath: appMode === 'standalone' ? dataDir() : undefined, properties: ['openDirectory', 'createDirectory'] });
    const picked = r.canceled ? null : r.filePaths[0] ?? null;
    if (picked) workspace?.approveFolder(picked); // the engine accepts a folder for a new company only if it was chosen here
    return picked;
  });
  ipcMain.handle('books:pick-backup-folder', async (e) => {
    if (!trusted(e)) return null;
    const r = await dialog.showOpenDialog(mainWindow!, { title: 'Choose a second place for automatic backups', buttonLabel: 'Choose folder', properties: ['openDirectory', 'createDirectory'] });
    const picked = r.canceled ? null : r.filePaths[0] ?? null;
    if (picked) workspace?.approveBackupFolder(picked); // the engine accepts a backup folder only if it was chosen here
    return picked;
  });
  ipcMain.handle('books:show-folder', (e) => { if (trusted(e) && appMode === 'standalone') shell.showItemInFolder(dataDir()); });
  ipcMain.handle('books:info', (e) => (trusted(e) ? { product: PRODUCT, version: app.getVersion(), folder: appMode === 'standalone' ? dataDir() : '', mode: appMode, platform: process.platform } : null));
}

function buildMenu() {
  const mac = process.platform === 'darwin';
  const template: MenuItemConstructorOptions[] = [
    ...(mac ? [{ role: 'appMenu' } as MenuItemConstructorOptions] : []),
    { label: 'File', submenu: [
      { label: 'Show company folder', click: () => { if (appMode === 'standalone') shell.showItemInFolder(dataDir()); } },
      { type: 'separator' },
      mac ? { role: 'close' } : { role: 'quit' },
    ] },
    { role: 'editMenu' },
    { label: 'View', submenu: [
      { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' },
      ...(IS_DEV ? [{ type: 'separator' } as MenuItemConstructorOptions, { role: 'reload' } as MenuItemConstructorOptions, { role: 'toggleDevTools' } as MenuItemConstructorOptions] : []),
    ] },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ------------------------------------------------------------------ updates
/**
 * Updates only run when a build was made with an update address and signed installers (see PLAN.md). Before an update is installed
 * the books are backed up, and the engine backs the file up again by itself before any structure change.
 */
async function checkForUpdates() {
  if (!app.isPackaged || !existsSync(join(process.resourcesPath, 'app-update.yml'))) return;
  try {
    // electron-updater is CommonJS and defines autoUpdater with a getter, which a named import does not see: take it from the default export
    const { autoUpdater } = (await import('electron-updater')).default;
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.allowDowngrade = false;      // an old release can never be offered as an update
    autoUpdater.allowPrerelease = false;
    autoUpdater.on('update-available', async (info) => {
      const r = await dialog.showMessageBox(mainWindow!, { type: 'info', buttons: ['Download', 'Later'], defaultId: 0, cancelId: 1, title: 'Update available',
        message: `Version ${info.version} is available.`, detail: 'Your books are backed up automatically before anything changes. Download it now?' });
      if (r.response === 0) void autoUpdater.downloadUpdate();
    });
    autoUpdater.on('update-downloaded', async () => {
      const r = await dialog.showMessageBox(mainWindow!, { type: 'info', buttons: ['Restart and update', 'Later'], defaultId: 0, cancelId: 1, title: 'Ready to update',
        message: 'The update is ready.', detail: 'A backup of the open company is made first.' });
      if (r.response !== 0) return;
      try { if (currentCompanyFile()) workspace?.backupNow(); } catch (e: any) {
        const stop = await dialog.showMessageBox(mainWindow!, { type: 'warning', buttons: ['Cancel', 'Update anyway'], defaultId: 0, cancelId: 0, title: 'Backup failed', message: 'The backup before the update failed.', detail: String(e?.message ?? e) });
        if (stop.response === 0) return;
      }
      autoUpdater.quitAndInstall();
    });
    autoUpdater.on('error', (e) => console.error('update check failed:', e?.message ?? e));
    await autoUpdater.checkForUpdates();
  } catch (e: any) { console.error('updates unavailable:', e?.message ?? e); }
}

// ------------------------------------------------------------------ start and stop
if (!app.requestSingleInstanceLock()) {
  // Two copies working on the same company folder could corrupt it, so a second launch just brings the first forward.
  app.quit();
} else {
  app.on('second-instance', () => { if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); } });
  app.whenReady().then(async () => {
    try { await startShell(); } catch (e: any) {
      dialog.showErrorBox(`${PRODUCT} could not start`, String(e?.message ?? e));
      app.exit(1);
      return;
    }
    guardAllContents();
    lockDownSession();
    registerIpc();
    buildMenu();
    createWindow();
    if (startupProblem) {
      void dialog.showMessageBox(mainWindow!, { type: 'warning', title: 'A company could not be opened', message: startupProblem,
        detail: `Nothing was changed. If this followed an update, the copies made automatically before the update are in ${join(dataDir(), 'backups')} and beside the company file.`, buttons: ['OK', 'Show the folder'] })
        .then((r) => { if (r.response === 1) shell.showItemInFolder(dataDir()); });
    }
    void checkForUpdates();
    // Automatic backups (only a computer that holds the books has anything to back up): the first time the app is running each day, a little after
    // it starts so starting is not slowed, then again every hour in case the app stays open past midnight, and once more when it quits.
    const autoBackup = (force = false) => { try { if (appMode === 'standalone' && currentCompanyFile()) workspace?.auto.run({ force }); } catch (e) { console.error('automatic backup:', e); } };
    setTimeout(() => autoBackup(), 20_000).unref();
    setInterval(() => autoBackup(), 3_600_000).unref();
    app.on('before-quit', () => { if (!quitBackedUp) { quitBackedUp = true; autoBackup(true); } });
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.on('before-quit', () => {
    const f = currentCompanyFile();
    if (f) writeShell({ lastCompany: f });
  });
  app.on('will-quit', () => { try { server?.close(); void closeNetwork?.(); workspace?.close(); } catch { /* closing */ } });
  // A page that has crashed or hung must not leave the books half open.
  // After an error nobody expected, the state of the books in memory is unknown: make a backup, say so, and start again clean.
  let crashing = false;
  const RELAUNCHED = '--books-relaunched-after-error';
  process.on('uncaughtException', (e) => {
    console.error(e);
    if (crashing) return;
    crashing = true;
    let saved = 'A backup could not be made.';
    try { if (currentCompanyFile()) { const b = workspace?.backupNow(); saved = `A backup was made first (${b?.file}).`; } else saved = 'No company was open.'; } catch { /* reported above */ }
    try { dialog.showErrorBox(`${PRODUCT} hit an unexpected problem`, `${process.argv.includes(RELAUNCHED) ? `${PRODUCT} will close` : `${PRODUCT} will restart`}. ${saved}\n\n${String((e as Error)?.message ?? e)}`); } catch { /* ignore */ }
    // A problem that happens again straight after a restart is not cured by restarting: stop instead of looping.
    if (!process.argv.includes(RELAUNCHED)) app.relaunch({ args: [...process.argv.slice(1), RELAUNCHED] });
    app.exit(1);
  });
}
