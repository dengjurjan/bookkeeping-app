// The company's Apple Intelligence switch: on, the on-device model may be asked; off, it is never run, anywhere. "Never run" is proved
// with stand-in helpers that leave a mark whenever they are started at all (even just to ask whether the model is ready).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import PDFDocument from 'pdfkit';
import { openDb, MIGRATIONS } from '../src/db.ts';
import { createService, type Service } from '../src/service.ts';
import { secureOwner } from './support.ts';
import Database from 'better-sqlite3-multiple-ciphers';
import { removeDir } from './remove-dir.ts';
/** The stand-in helper is a shell script, which Windows cannot run. */
const noShell = process.platform === 'win32' ? 'the stand-in helper is a shell script' : false;

const dir = mkdtempSync(join(tmpdir(), 'ai-setting-'));
let n = 0;
/** A stand-in helper: leaves `marker` behind the moment it is started, then answers `reply`. */
function spy(name: string, reply: string) {
  const marker = join(dir, `${name}-${++n}.ran`);
  const bin = join(dir, `${name}-${n}`);
  writeFileSync(bin, `#!/bin/sh\ntouch '${marker}'\nif [ "$1" = "--check" ]; then echo OK; exit 0; fi\ncat > /dev/null\ncat <<'EOF'\n${reply}\nEOF\n`);
  chmodSync(bin, 0o755);
  return { bin, marker };
}
const SUGGEST_ANSWER = '{"id":"l2","n":2,"why":"fuel"}';
const BILL = ['Hartwell Office Supply Co.', 'INVOICE', 'Invoice No: HW-20931    Invoice Date: March 4, 2026', 'Due Date: April 3, 2026', 'Copy paper, case    4    38.50    154.00', 'Total Due    154.00'];
const GOOD_BILL = { vendor: 'Hartwell Office Supply Co.', number: 'HW-20931', date: '2026-03-04', due: '2026-04-03', total: '154.00', lines: [{ d: 'Copy paper, case', qty: 4, price: 38.5 }] };
function pdf(lines: string[]): Promise<Buffer> {
  return new Promise((resolve) => {
    const d = new PDFDocument({ size: 'A4', margin: 40 });
    const chunks: Buffer[] = [];
    d.on('data', (c: Buffer) => chunks.push(c)); d.on('end', () => resolve(Buffer.concat(chunks)));
    let y = 60; for (const l of lines) { d.text(l, 40, y, { lineBreak: false }); y += 18; }
    d.end();
  });
}
const clean = () => { delete process.env.BOOKS_NO_AI; delete process.env.BOOKS_BILL_BIN; delete process.env.BOOKS_SUGGEST_BIN; };
const world = () => { clean(); return createService(openDb(':memory:'), { today: () => '2026-06-30', appleSupported: () => true }); };
const setAi = (svc: Service, on: boolean) => svc.updateSettings({ ...svc.getSettings(), appleIntelligence: on });

function statement(svc: Service) {
  const bank = svc.listAccounts().find((a) => a.code === '1000')!.id;
  const csv = ['Date,Description,Amount,Balance', '2026-05-02,XQ77 REF 1,-40.00,-40.00', '2026-05-03,XQ78 REF 2,-15.00,-55.00'].join('\n');
  const map = { skipRows: 1, dateColumn: 0, dateFormat: 'ymd', descriptionColumns: [1], amount: { kind: 'signed', column: 2, positiveIs: 'in' }, balanceColumn: 3, numberStyle: 'us' };
  return svc.importStatement({ accountId: bank, filename: 'a.csv', csv, mapping: map, openingBalance: '0' } as never);
}
async function drop(svc: Service, filename: string, bytes: Buffer) {
  const { jobId } = svc.startBillDrop({ filename, fileBase64: bytes.toString('base64') });
  for (let i = 0; i < 200; i++) { const p = svc.billDropProgress(jobId); if (p.done) return p.result!; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error('the drop never finished');
}

test('Apple Intelligence starts on, is saved, shows in the audit trail, and only a real boolean (and a known remote service) is accepted', () => {
  const svc = world();
  assert.equal(svc.getSettings().appleIntelligence, true, 'on by default: it is what every earlier company already did');
  assert.equal(svc.getSettings().aiRemote, 'none', 'and no outside service');
  setAi(svc, false);
  assert.equal(svc.getSettings().appleIntelligence, false);
  setAi(svc, true);
  assert.equal(svc.getSettings().appleIntelligence, true);
  for (const bad of ['yes', 1, 0, null, undefined, 'false', 'on'])
    assert.throws(() => svc.updateSettings({ ...svc.getSettings(), appleIntelligence: bad }), (e: { status?: number }) => e.status === 422, `refused: ${String(bad)}`);
  for (const bad of ['apple', 'gemini', 'Anthropic', 1, null, true])
    assert.throws(() => svc.updateSettings({ ...svc.getSettings(), aiRemote: bad }), (e: { status?: number }) => e.status === 422, `refused: ${String(bad)}`);
  assert.equal(svc.getSettings().appleIntelligence, true, 'a refused change changes nothing');
  assert.throws(() => svc.updateSettings({ ...svc.getSettings(), appleIntelligence: true, aiRemote: 'anthropic', aiModel: 'm' }), (e: { status?: number }) => e.status === 422, 'one AI at a time');
  const last = svc.listAudit({}).find((r) => r.table === 'company_settings');
  assert.ok(last, 'the change is in the audit trail');
});

test('the database itself refuses an unknown remote service, and an outside one without an agreement or a model', () => {
  const db = openDb(':memory:');
  createService(db, { today: () => '2026-06-30' });
  db.exec('UPDATE company_settings SET apple_intelligence = 0');
  assert.throws(() => db.exec("UPDATE company_settings SET ai_remote = 'gemini'"), /CHECK|agreed|needs a model/i, 'refused, whichever safeguard speaks first');
  assert.equal((db.prepare('SELECT ai_remote AS r FROM company_settings').get() as { r: string }).r, 'none');
  assert.throws(() => db.exec("UPDATE company_settings SET apple_intelligence = 2"), /CHECK/i);
  assert.throws(() => db.exec("UPDATE company_settings SET ai_remote = 'anthropic', ai_model = 'm'"), /agreed/i);
  db.exec("INSERT INTO ai_consents(provider, at, by_user) VALUES ('anthropic', 'now', 'user-owner')");
  assert.throws(() => db.exec("UPDATE company_settings SET ai_remote = 'anthropic'"), /needs a model/i);
  assert.throws(() => db.exec("UPDATE company_settings SET ai_model = 'bad model!'"), /CHECK/i);
  assert.throws(() => db.exec("UPDATE company_settings SET ai_remote = 'anthropic', ai_model = 'claude-x', apple_intelligence = 1"), /only one AI/i, 'Apple and an outside service are never both in use');
  db.exec("UPDATE company_settings SET ai_remote = 'anthropic', ai_model = 'claude-x'");
  assert.throws(() => db.exec("UPDATE company_settings SET apple_intelligence = 1"), /only one AI/i);
  assert.throws(() => db.exec("DELETE FROM ai_consents WHERE provider = 'anthropic'"), /still in use/i);
  assert.throws(() => db.exec("UPDATE company_settings SET ai_model = ''"), /needs a model/i);
  db.exec("UPDATE company_settings SET apple_intelligence = 1, ai_remote = 'none', ai_model = ''"); // choosing Apple instead is allowed once the outside service is let go
  db.exec("DELETE FROM ai_consents WHERE provider = 'anthropic'");
});

test('company files from before keep what they did, whichever version of the AI setting they have', () => {
  const build = (name: string, versions: number, mutate?: (d: InstanceType<typeof Database>) => void) => {
    const file = join(dir, name);
    const raw = new Database(file);
    for (let i = 0; i < versions; i++) raw.exec(MIGRATIONS[i]);
    // a company row exists in every real file: the seed does this when a company is made
    raw.exec("INSERT INTO users(id, name, username, role, active, created_at) VALUES ('user-owner', 'owner', 'owner', 'owner', 1, 'x')");
    raw.exec("INSERT INTO company_settings(id, name, currency, fiscal_year_start_month, amount_decimals, unit_decimals, tax_rounding, date_format, number_format, product_name, accent_color, updated_at) VALUES (1, 'Old Co', 'USD', 1, 2, 2, 'line', 'YYYY-MM-DD', 'us', 'Books', '#2563eb', 'x')");
    mutate?.(raw);
    raw.exec(`PRAGMA user_version = ${versions}`);
    raw.close();
    const db = openDb(file);
    const v = db.prepare('SELECT apple_intelligence AS apple, ai_remote AS remote, ai_model AS model FROM company_settings').get() as { apple: number; remote: string; model: string };
    db.close();
    return v;
  };
  const N = MIGRATIONS.length - 37; // counted back from the last AI migration: the migrations after it (transfer links (57), tax stage 5 (56), mail gaps (55), clearing hand-posted balances (54), the draft-document rules (53), bank reconciliation, bank matching rules, the recurring timer, printed checks, bank-only payments, bill write-offs, draft emails of documents, tax-inclusive prices, line discounts, allowance for doubtful accounts, OFX statements, company logo, trusted-sender check, document entry tickets, viewer connector right, product name, session device, mail, mail sign-in, mail filing, mail drafts, mail receipts, mail outside AI, mail bank details, mail body documents, mail actions, mail cleanup, bank links) do not touch the AI setting The tax category (migration 34) and tax return files (migration 35) and tax documents (migration 36) and the integrity safeguards (migration 37) came after that too.
  assert.deepEqual(build('v14.books', N - 6), { apple: 1, remote: 'none', model: '' }, 'before any switch: the model was in use');
  assert.deepEqual(build('v15-on.books', N - 5, (d) => d.exec('UPDATE company_settings SET apple_intelligence = 1')), { apple: 1, remote: 'none', model: '' });
  assert.deepEqual(build('v15-off.books', N - 5, (d) => d.exec('UPDATE company_settings SET apple_intelligence = 0')), { apple: 0, remote: 'none', model: '' });
  assert.deepEqual(build('v16-apple.books', N - 4, (d) => d.exec("UPDATE company_settings SET ai_provider = 'apple'")), { apple: 1, remote: 'none', model: '' });
  assert.deepEqual(build('v16-none.books', N - 4, (d) => d.exec("UPDATE company_settings SET ai_provider = 'none'")), { apple: 0, remote: 'none', model: '' });
  assert.deepEqual(build('v16-remote.books', N - 4, (d) => { d.exec("INSERT INTO ai_consents(provider, at, by_user) VALUES ('openai', 'x', 'user-owner')"); d.exec("UPDATE company_settings SET ai_provider = 'openai', ai_model = 'gpt-x'"); }), { apple: 0, remote: 'openai', model: 'gpt-x' }, 'an outside service stays in use, and Apple stays off as it was');
  assert.deepEqual(build('v17-both.books', N - 3, (d) => { d.exec("INSERT INTO ai_consents(provider, at, by_user) VALUES ('openai', 'x', 'user-owner')"); d.exec("UPDATE company_settings SET ai_remote = 'openai', ai_model = 'gpt-x', apple_intelligence = 1"); }), { apple: 0, remote: 'openai', model: 'gpt-x' }, 'a file that had both on keeps the outside service and turns Apple off: one AI at a time');
});

test('only an owner can change it', () => {
  const svc = world();
  secureOwner(svc);
  const keeper = svc.createUser({ username: 'kim', role: 'bookkeeper', password: 'a fine long passphrase' });
  secureOwner(svc);
  const viewer = svc.createUser({ username: 'vic', role: 'viewer', password: 'a fine long passphrase' });
  for (const who of [keeper.id, viewer.id])
    assert.throws(() => svc.as(who, () => setAi(svc, false)), (e: { code?: string }) => e.code === 'forbidden');
  assert.equal(svc.getSettings().appleIntelligence, true, 'nothing changed');
  svc.as('user-owner', () => setAi(svc, false));
  assert.equal(svc.getSettings().appleIntelligence, false);
});

test('bank proposals: off, the model is never started; on, it is asked and its answer is used', { skip: noShell }, async () => {
  const svc = world();
  const s = statement(svc);
  const helper = spy('suggest', SUGGEST_ANSWER);
  process.env.BOOKS_SUGGEST_BIN = helper.bin;

  setAi(svc, false);
  const off = svc.proposeBankEntries({ statementId: s.id });
  assert.equal(off.assist.status, 'off');
  assert.equal(off.assist.placed, 0);
  assert.equal(existsSync(helper.marker), false, 'direct call: the helper was never started');
  const job = svc.startBankProposals({ statementId: s.id });
  let p = svc.bankProposalProgress(job.jobId);
  for (let i = 0; i < 100 && !p.done; i++) { await new Promise((r) => setTimeout(r, 25)); p = svc.bankProposalProgress(job.jobId); }
  assert.equal(p.result!.assist.status, 'off');
  assert.equal(existsSync(helper.marker), false, 'background job: the helper was never started');

  setAi(svc, true);
  assert.equal(svc.proposeBankEntries({ statementId: s.id }).assist.status, 'used');
  assert.equal(existsSync(helper.marker), true, 'switched back on, the model is used again');
  clean();
});

test('the switch is read at the moment of asking, so changing it takes effect at once', { skip: noShell }, () => {
  const svc = world();
  const s = statement(svc);
  const helper = spy('suggest', SUGGEST_ANSWER);
  process.env.BOOKS_SUGGEST_BIN = helper.bin;
  const statuses = [false, true, false, true].map((on) => { setAi(svc, on); return svc.proposeBankEntries({ statementId: s.id }).assist.status; });
  assert.deepEqual(statuses, ['off', 'used', 'off', 'used']);
  clean();
});

test('dropped bills: off, neither the bill model nor the account model is started, and the person is told why', async () => {
  const svc = world();
  const bill = spy('bill', JSON.stringify(GOOD_BILL));
  const suggest = spy('suggest', '');
  process.env.BOOKS_BILL_BIN = bill.bin; process.env.BOOKS_SUGGEST_BIN = suggest.bin;
  setAi(svc, false);
  const r = await drop(svc, 'hartwell.pdf', await pdf(BILL));
  assert.equal(r.status, 'created', r.message ?? '');
  assert.equal(existsSync(bill.marker), false, 'the bill model was never started');
  assert.equal(existsSync(suggest.marker), false, 'the account model was never started');
  assert.ok(r.warnings.some((w) => /not the chosen AI in Settings/.test(w)), r.warnings.join(' | '));
  assert.ok(!r.warnings.some((w) => /not available/.test(w)), 'it does not claim the model was missing');
  clean();
});

test('dropped bills: on, the bill model is asked', { skip: noShell }, async () => {
  const svc = world();
  const bill = spy('bill', JSON.stringify(GOOD_BILL));
  process.env.BOOKS_BILL_BIN = bill.bin; process.env.BOOKS_SUGGEST_BIN = spy('suggest', '').bin;
  setAi(svc, true);
  const r = await drop(svc, 'hartwell.pdf', await pdf(BILL));
  assert.equal(r.status, 'created', r.message ?? '');
  assert.equal(existsSync(bill.marker), true);
  clean();
});

test('statement detection: off, the model is never started; the file’s own words still work', { skip: noShell }, async () => {
  const svc = world();
  const bill = spy('bill', '{"kind":"card","institution":"Mercury","last4":"4821"}');
  process.env.BOOKS_BILL_BIN = bill.bin;
  const csv = 'Date,Description,Amount\n2026-05-02,XQ77 REF 1,-40.00';
  setAi(svc, false);
  const off = await svc.detectStatement({ filename: 'statement.csv', csv });
  assert.equal(existsSync(bill.marker), false, 'the model was never started');
  assert.equal(off.institution, null);
  setAi(svc, true);
  await svc.detectStatement({ filename: 'statement.csv', csv });
  assert.equal(existsSync(bill.marker), true, 'on again, it is asked');
  clean();
});

test.after(() => { clean(); removeDir(dir); });
