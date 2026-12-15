// Plan addendum D1 (SEC-9): reading a PDF never holds the engine still, a runaway read is stopped on memory as well as time, and one person cannot
// take every reading slot.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';
import { inSlot, MAX_PER_PERSON, peopleInUse, slotsInUse, watchMemory } from '../src/helpers.ts';
import { extractPdfItemsAsync, extractPdfTable, extractPdfTableAsync, PdfProblem } from '../src/pdf-text.ts';

const here = dirname(fileURLToPath(import.meta.url));
const makePdf = (): Promise<Buffer> => new Promise((resolve) => {
  const d = new PDFDocument({ size: 'A4', margin: 40 });
  const chunks: Buffer[] = [];
  d.on('data', (c: Buffer) => chunks.push(c)); d.on('end', () => resolve(Buffer.concat(chunks)));
  d.fontSize(10);
  ['Date|Description|Money out|Money in|Balance', '02/05/2026|Opening deposit||1,000.00|1,000.00', '05/05/2026|ACME PAYMENT||250.00|1,250.00', '09/05/2026|PARTS CO|80.50||1,169.50']
    .forEach((r, i) => r.split('|').forEach((c, j) => { if (c) d.text(c, [40, 120, 330, 400, 470][j]!, 120 + i * 16, { width: 70, lineBreak: false }); }));
  d.end();
});
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };

test('D1: the awaited reading gives the same table as the waiting one', async () => {
  const pdf = await makePdf();
  assert.deepEqual(await extractPdfTableAsync(pdf, 'u1'), extractPdfTable(pdf));
});

test('D1: other work goes on while a PDF is being read', async () => {
  const pdf = await makePdf();
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 1);
  await Promise.all(Array.from({ length: 3 }, () => extractPdfItemsAsync(pdf)));
  clearInterval(timer);
  assert.ok(ticks > 3, `the engine kept running while it waited (${ticks} timer ticks)`);
});

test('D1: a read whose memory runs away is stopped and refused in plain words', async () => {
  const pdf = await makePdf();
  let rss = 0;
  await assert.rejects(
    extractPdfItemsAsync(pdf, null, { limit: 100, every: 1, read: () => (rss += 1_000) }),
    (e: any) => e instanceof PdfProblem && e.code === 'too_big' && /memory/.test(e.message),
  );
  assert.equal(slotsInUse().running, 0, 'the slot is given back');
});

test('D1: the memory watch fires once, only past its limit, and stops when asked', async () => {
  let fired = 0; let rss = 1000;
  const stop = watchMemory(500, () => { fired++; }, { every: 1, read: () => rss });
  await new Promise((r) => setTimeout(r, 15)); assert.equal(fired, 0, 'not past the limit');
  rss = 2000; await new Promise((r) => setTimeout(r, 25)); assert.equal(fired, 1, 'once, though the memory stays high');
  stop();
  let later = 0; const stop2 = watchMemory(500, () => { later++; }, { every: 1, read: () => rss }); stop2(); rss = 99_999;
  await new Promise((r) => setTimeout(r, 15)); assert.equal(later, 0, 'a stopped watch never fires');
});

test('D1: one person cannot take every reading slot; the next is refused at once, and others still get theirs', async () => {
  const g = gate();
  const mine = Array.from({ length: MAX_PER_PERSON }, () => inSlot(() => g.p, 'ann'));
  await assert.rejects(inSlot(async () => 1, 'ann'), (e: any) => e.status === 429 && e.code === 'busy' && /already have files/.test(e.message));
  const other = inSlot(async () => 'bo got a turn', 'bo');
  g.open();
  assert.equal(await other, 'bo got a turn');
  await Promise.all(mine);
  assert.equal(await inSlot(async () => 'ann again', 'ann'), 'ann again', 'her count went back down');
  assert.deepEqual(slotsInUse(), { running: 0, waiting: 0 });
  assert.equal(peopleInUse(), 0);
});

test('D1: a refused or failed read does not leave the person counted', async () => {
  await assert.rejects(inSlot(async () => { throw new Error('boom'); }, 'cy'));
  for (let i = 0; i < MAX_PER_PERSON + 2; i++) await inSlot(async () => i, 'cy');
  assert.equal(peopleInUse(), 0);
});

test('D1: every route that takes a statement PDF reads it ahead, without holding the engine still', () => {
  const server = readFileSync(join(here, '../src/server.ts'), 'utf8');
  assert.match(server, /path === '\/api\/bank\/pdf' \|\| path === '\/api\/bank\/statements\/preview' \|\| path === '\/api\/bank\/statements'/);
  assert.match(server, /service\.readPdfAhead\(job\)\.then\(call\)/);
  assert.doesNotMatch(server, /return service\.(readPdfTable|previewStatement|importStatement)\(body\);/, 'no PDF route may call the waiting reader directly');
});

test('D1: through the engine, a statement PDF is read, previewed and imported, and a bad one is refused in words', async () => {
  const { mkdtempSync } = await import('node:fs'); const { tmpdir } = await import('node:os');
  const { createWorkspace } = await import('../src/workspace.ts'); const { createApp } = await import('../src/server.ts');
  const { createServer, fetch } = await import('./secure.ts'); const { removeDir } = await import('./remove-dir.ts');
  const dir = mkdtempSync(join(tmpdir(), 'books-readlim-'));
  const ws = createWorkspace({ dataDir: dir }); ws.create({ name: 'Read Co' });
  const srv = createServer(createApp(ws, { withoutSecret: true }));
  const port = await new Promise<number>((r) => srv.listen(0, '127.0.0.1', () => r((srv.address() as import('node:net').AddressInfo).port)));
  const post = (path: string, body: unknown) => fetch(`https://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const pdf = (await makePdf()).toString('base64');
    const table = await post('/api/bank/pdf', { pdfBase64: pdf });
    assert.equal(table.status, 200);
    assert.ok(((await table.json()) as any).rowCount >= 3);
    const bank = (ws.service!.listAccounts().find((a) => a.code === '1000')!).id;
    const MAP = { skipRows: 0, dateColumn: 0, dateFormat: 'dmy', descriptionColumns: [1], amount: { kind: 'split', outColumn: 2, inColumn: 3 }, balanceColumn: 4, numberStyle: 'plain' };
    const preview = await post('/api/bank/statements/preview', { accountId: bank, filename: 'may.pdf', pdfBase64: pdf, mapping: MAP });
    assert.equal(preview.status, 200);
    const bad = await post('/api/bank/pdf', { pdfBase64: Buffer.from('not a pdf at all').toString('base64') });
    assert.equal(bad.status, 422);
    assert.equal(((await bad.json()) as any).error.code, 'bad_pdf');
    const none = await post('/api/bank/pdf', { filename: 'x' });
    assert.ok(none.status >= 400 && none.status < 500, 'a request with no PDF is refused by the ordinary checks');
  } finally { srv.close(); ws.close(); removeDir(dir); }
});
