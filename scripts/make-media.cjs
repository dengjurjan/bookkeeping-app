// Draws the program's pictures (logo, banner, social preview, installer artwork) from one source drawing and renders them to PNG
// with Electron. Usage: node_modules/electron/dist/Electron.app/Contents/MacOS/Electron scripts/make-media.cjs
// The icon itself (packages/desktop/assets/icon.svg) is the source of the mark; icon.icns/.ico are made from its PNG by hand (see assets/README).
const { app, BrowserWindow } = require('electron');
const fs = require('fs'); const path = require('path');
const root = path.join(__dirname, '..'); const assets = path.join(root, 'packages/desktop/assets'); const media = path.join(root, 'docs/media');
const FONT = "-apple-system, 'SF Pro Display', 'Helvetica Neue', Arial, sans-serif";
// The mark: the rounded square with the open ledger. Drawn in a 1024 box (the square itself spans 100..924).
const mark = `<linearGradient id="ibg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3b7bf5"/><stop offset="1" stop-color="#1d4ed8"/></linearGradient>
<linearGradient id="pg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#e3eaf8"/></linearGradient>`;
const markBody = `<rect x="100" y="100" width="824" height="824" rx="185" fill="url(#ibg)"/>
<path d="M512 330 C440 292 340 286 262 306 L262 712 C340 692 440 698 512 736 Z" fill="url(#pg)"/><path d="M512 330 C584 292 684 286 762 306 L762 712 C684 692 584 698 512 736 Z" fill="url(#pg)"/>
<path d="M512 330 L512 736" stroke="#b9c6e4" stroke-width="6" fill="none"/>
<g stroke="#9db4e8" stroke-width="16" stroke-linecap="round" fill="none"><path d="M318 420 C370 410 420 412 456 424"/><path d="M318 492 C370 482 420 484 456 496"/><path d="M318 564 C370 554 420 556 456 568"/><path d="M568 424 C604 412 654 410 706 420"/><path d="M568 496 C604 484 654 482 706 492"/></g>
<path d="M580 576 L628 624 L710 530" stroke="#16a34a" stroke-width="30" stroke-linecap="round" stroke-linejoin="round" fill="none"/>`;
// Put the mark's square at (x, y) with side `size`.
const place = (x, y, size) => { const k = size / 824; return `<g transform="translate(${x - 100 * k} ${y - 100 * k}) scale(${k})">${markBody}</g>`; };
const wrap = (w, h, body, extra = '') => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><defs>${mark}${extra}</defs>${body}</svg>`;
const night = '<linearGradient id="night" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#14161a"/><stop offset="1" stop-color="#1b2540"/></linearGradient>';
const t = (x, y, size, fill, text, o = '') => `<text x="${x}" y="${y}" font-family="${FONT}" font-size="${size}" fill="${fill}" ${o}>${text}</text>`;

const jobs = [];
// The mark on its own, transparent
jobs.push({ out: path.join(media, 'logo.png'), w: 1024, h: 1024, transparent: true, svg: wrap(1024, 1024, markBody) });
// README banner
jobs.push({ out: path.join(media, 'banner.png'), w: 1600, h: 480, svg: wrap(1600, 480,
  `<rect width="1600" height="480" fill="url(#night)"/>${place(130, 72, 336)}` +
  t(530, 232, 118, '#e8eaee', 'Bookkeeping', 'font-weight="700" letter-spacing="-2"') +
  t(534, 300, 38, '#9aa3b2', 'Accrual bookkeeping for small businesses,') + t(534, 350, 38, '#9aa3b2', 'on your own computer.'), night) });
// GitHub social preview (1280x640)
jobs.push({ out: path.join(media, 'social-preview.png'), w: 1280, h: 640, svg: wrap(1280, 640,
  `<rect width="1280" height="640" fill="url(#night)"/>${place(490, 80, 300)}` +
  t(640, 478, 100, '#e8eaee', 'Bookkeeping', 'font-weight="700" letter-spacing="-2" text-anchor="middle"') +
  t(640, 540, 32, '#9aa3b2', 'Accrual bookkeeping for small businesses, on your own computer.', 'text-anchor="middle"'), night) });
// Mac disk image background (660x400 and the 2x for sharp screens); the app sits at (180,190) and Applications at (480,190)
const dmg = (s) => wrap(660, 400,
  `<rect width="660" height="400" fill="#f4f6fb"/><rect width="660" height="6" fill="url(#ibg)"/>` +
  `<path d="M262 190 L398 190" stroke="#9db4e8" stroke-width="5" stroke-linecap="round"/><path d="M382 172 L400 190 L382 208" stroke="#9db4e8" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>` +
  t(330, 52, 26, '#1f2937', 'Drag Bookkeeping to Applications', 'font-weight="600" text-anchor="middle"') +
  t(330, 352, 14, '#6b7280', 'Your books stay on this computer, in files you control.', 'text-anchor="middle"'));
jobs.push({ out: path.join(assets, 'installer/dmg-background.png'), w: 660, h: 400, svg: dmg(1) });
jobs.push({ out: path.join(assets, 'installer/dmg-background@2x.png'), w: 1320, h: 800, svg: dmg(2).replace('width="660" height="400"', 'width="1320" height="800"') });
// Windows installer: the welcome-page sidebar (164x314) and the header strip (150x57)
jobs.push({ out: path.join(assets, 'installer/sidebar.png'), w: 164, h: 314, svg: wrap(164, 314,
  `<rect width="164" height="314" fill="url(#night)"/>${place(32, 52, 100)}` +
  t(82, 196, 20, '#e8eaee', 'Bookkeeping', 'font-weight="700" text-anchor="middle"') +
  t(82, 220, 11, '#9aa3b2', 'on your own computer', 'text-anchor="middle"'), night) });
jobs.push({ out: path.join(assets, 'installer/header.png'), w: 150, h: 57, svg: wrap(150, 57,
  `<rect width="150" height="57" fill="#ffffff"/>${place(94, 5, 47)}`) });

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'media-'));
  try {
    // One window for every picture: closing a window ends the page loader, and the next load then fails.
    const win = new BrowserWindow({ width: 1024, height: 1024, show: false, frame: false, transparent: true, useContentSize: true, enableLargerThanScreen: true, webPreferences: { offscreen: true } });
    for (const [i, j] of jobs.entries()) {
      win.setContentSize(j.w, j.h);
      const svg = j.svg.replace('<svg ', '<svg style="display:block" ');
      const file = path.join(tmp, `${i}.html`);
      fs.writeFileSync(file, `<!doctype html><html><body style="margin:0;background:transparent">${svg}</body></html>`);
      await win.loadFile(file);
      await new Promise((r) => setTimeout(r, 600));
      const img = await win.webContents.capturePage({ x: 0, y: 0, width: j.w, height: j.h });
      fs.mkdirSync(path.dirname(j.out), { recursive: true }); fs.writeFileSync(j.out, img.toPNG());
      console.log('made', path.relative(root, j.out), img.getSize().width + 'x' + img.getSize().height);
    }
  } catch (e) { console.error('failed:', e.message.slice(0, 200)); process.exitCode = 1; }
  fs.rmSync(tmp, { recursive: true, force: true });
  app.quit();
});
