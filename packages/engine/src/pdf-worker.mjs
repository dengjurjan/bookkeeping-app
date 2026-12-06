// Reads the text of a PDF and reports where each piece of text sits. It runs as a short-lived worker thread (see pdf-text.ts) with a memory
// limit, and the engine stops waiting for it after a time limit, so a hostile or broken PDF cannot hang the engine. It runs no scripts from
// the PDF, loads no fonts and fetches nothing. It never decides anything.
import { parentPort, workerData } from 'node:worker_threads';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';

const MAX_PAGES = 60;
const MAX_ITEMS = 300000;
const data = new Uint8Array(workerData.bytes);
const out = (o) => { workerData.port.postMessage(o); Atomics.store(workerData.signal, 0, 1); Atomics.notify(workerData.signal, 0); parentPort.close(); };
async function run() {
  const doc = await pdfjs.getDocument({
    data, isEvalSupported: false, useSystemFonts: false, disableFontFace: true, useWorkerFetch: false, enableXfa: false, stopAtErrors: false, verbosity: 0,
  }).promise;
  if (doc.numPages > MAX_PAGES) return out({ error: 'too_many_pages', pages: doc.numPages });
  const pages = [];
  let count = 0;
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const tc = await page.getTextContent();
    const items = [];
    for (const it of tc.items) {
      if (typeof it.str !== 'string' || it.str.trim() === '') continue;
      items.push({ s: it.str, x: it.transform[4], y: it.transform[5], w: it.width, h: Math.abs(it.transform[3]) || it.height || 10 });
      if (++count > MAX_ITEMS) return out({ error: 'too_much_text' });
    }
    pages.push(items);
  }
  out({ pages });
}
run().catch((e) => {
  const name = String(e && e.name);
  out({ error: name === 'PasswordException' ? 'encrypted' : 'unreadable', detail: String(e && e.message).slice(0, 200) });
});
