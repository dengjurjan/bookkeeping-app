// The company logo: a setting kept inside the company file, shown on invoice and report PDFs and in the app header.
// Same care as a person's picture: PNG or JPEG only (never SVG), small, checked by content, fingerprinted, refused by the database as well.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { zip } from '../src/dataio.ts';
import { renderReportPdf, renderReportXlsx } from '../src/report-export.ts';
import { secureOwner } from './support.ts';

const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const chunk = (type: string, data: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const body = Buffer.concat([Buffer.from(type, 'latin1'), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body)); return Buffer.concat([len, body, crc]); };
const msg = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return String(e.message); } };
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])), chunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0]))), chunk('IEND', Buffer.alloc(0))]);
const b64 = (b: Buffer) => b.toString('base64');
const png = (w: number, h: number) => { const b = Buffer.from(PNG); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; };
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0'), Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x02, 0x00, 0x02, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9])]);
const company = () => { const svc = createService(openDb(':memory:'), { today: () => '2026-06-30' }); return svc; };

test('a logo is stored with its fingerprint, served back checked, and replaced or removed on request', () => {
  const svc = company();
  assert.equal(svc.getSettings().logoVersion, null);
  assert.equal(code(() => svc.readLogo()), 'not_found');
  svc.setLogo({ contentType: 'image/png', contentBase64: b64(PNG) });
  const sha = createHash('sha256').update(PNG).digest('hex');
  assert.equal(svc.getSettings().logoVersion, sha);
  const got = svc.readLogo();
  assert.deepEqual([got.contentType, got.sha256, got.bytes.equals(PNG)], ['image/png', sha, true]);
  svc.setLogo({ contentType: 'image/jpeg', contentBase64: b64(JPEG) });
  assert.equal(svc.readLogo().contentType, 'image/jpeg');
  svc.removeLogo();
  assert.equal(svc.getSettings().logoVersion, null);
  assert.equal(code(() => svc.readLogo()), 'not_found');
});

test('only pictures that really are PNG or JPEG, of sensible size, are accepted', () => {
  const svc = company();
  const set = (contentType: string, bytes: Buffer) => code(() => svc.setLogo({ contentType, contentBase64: b64(bytes) }));
  assert.equal(set('image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>')), 'validation_failed', 'SVG can carry scripts');
  assert.equal(set('image/webp', PNG), 'validation_failed', 'the PDF writer cannot draw WebP');
  assert.equal(set('image/png', Buffer.from('not an image at all, just text')), 'validation_failed');
  assert.equal(set('image/jpeg', PNG), 'validation_failed', 'the content must match the stated type');
  assert.equal(set('image/png', png(5000, 5000)), 'validation_failed', 'too many pixels');
  assert.equal(set('image/png', Buffer.concat([PNG, Buffer.alloc(1024 * 1024)])), 'validation_failed', 'too large');
  assert.equal(code(() => svc.setLogo({ contentType: 'image/png', contentBase64: '!!!notbase64' })), 'validation_failed');
  assert.equal(svc.getSettings().logoVersion, null, 'nothing was stored by any of these');
});

test('the database itself refuses a bad logo, even around the engine', () => {
  const db = openDb(':memory:');
  const bad = (type: string, bytes: Buffer) => msg(() => db.prepare("INSERT INTO company_logo (id, image, content_type, sha256, updated_at) VALUES (1, ?, ?, ?, '2026-01-01T00:00:00Z')").run(bytes, type, 'a'.repeat(64)));
  assert.match(String(bad('image/png', Buffer.from('<svg></svg> padded to be long enough'))), /logo/);
  assert.match(String(bad('image/svg+xml', PNG)), /logo/);
  assert.match(String(bad('image/png', Buffer.concat([PNG, Buffer.alloc(1024 * 1024)]))), /logo/);
  assert.notEqual(msg(() => db.prepare("INSERT INTO company_logo (id, image, content_type, sha256, updated_at) VALUES (2, ?, 'image/png', ?, '2026-01-01T00:00:00Z')").run(PNG, 'a'.repeat(64))), 'no error', 'only one logo per company');
});

test('only people who may change settings can set or remove the logo; everyone signed in can see it; the audit trail never holds the picture', () => {
  const svc = company();
  svc.setLogo({ contentType: 'image/png', contentBase64: b64(PNG) });
  secureOwner(svc);
  const vw = svc.createUser({ username: 'vic', name: 'Vic', role: 'viewer', password: 'a long enough passphrase' });
  assert.equal(svc.as(vw.id, () => code(() => svc.setLogo({ contentType: 'image/png', contentBase64: b64(PNG) }))), 'forbidden');
  assert.equal(svc.as(vw.id, () => code(() => svc.removeLogo())), 'forbidden');
  assert.equal(svc.as(vw.id, () => code(() => svc.readLogo())), 'no error');
  const trail = JSON.stringify(svc.listAudit ? svc.listAudit({}) : []);
  assert.ok(!trail.includes(b64(PNG)) && !trail.includes(PNG.toString('latin1')));
});

test('Check my books notices a logo that no longer matches its fingerprint', () => {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => '2026-06-30' });
  svc.setLogo({ contentType: 'image/png', contentBase64: b64(PNG) });
  assert.equal(svc.checkBooks().checks.find((c) => c.id === 'logo_valid')?.ok, true);
  db.prepare("UPDATE company_logo SET sha256 = ?").run('b'.repeat(64));
  const c = svc.checkBooks().checks.find((x) => x.id === 'logo_valid');
  assert.equal(c?.ok, false);
});

test('the logo is drawn at the top of report PDFs when there is one, and nothing changes when there is not', async () => {
  const svc = company();
  const plain = await renderReportPdf(svc.exportReportDoc('balance_sheet', {}), { compress: false });
  assert.ok(!plain.toString('latin1').includes('/Subtype /Image'));
  svc.setLogo({ contentType: 'image/png', contentBase64: b64(PNG) });
  const doc = svc.exportReportDoc('balance_sheet', {});
  assert.ok(doc.logo?.equals(PNG));
  const withLogo = await renderReportPdf(doc, { compress: false });
  assert.ok(withLogo.toString('latin1').includes('/Subtype /Image'));
  assert.equal(withLogo.subarray(0, 5).toString(), '%PDF-');
  assert.ok(renderReportXlsx(doc, zip).length > 0, 'Excel files carry no logo and still work');
});

test('the logo is drawn on the invoice PDF too', async () => {
  const svc = company();
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const cust = svc.createCustomer({ name: 'Cust' });
  const inv = svc.postInvoice(svc.createInvoiceDraft({ customerId: cust.id, issueDate: '2026-05-01', lines: [{ description: 'S', quantity: '1', unitPrice: '10', revenueAccountId: acct('4000'), taxRateId: null }] }).id) as any;
  const { renderInvoicePdf } = await import('../src/pdf.ts');
  const data = (svc as any).invoicePdfData(inv.id);
  assert.equal(data.logo ?? null, null);
  svc.setLogo({ contentType: 'image/png', contentBase64: b64(PNG) });
  const data2 = (svc as any).invoicePdfData(inv.id);
  assert.ok(data2.logo.equals(PNG));
  assert.ok((await renderInvoicePdf(data2, { compress: false })).toString('latin1').includes('/Subtype /Image'));
  assert.ok(!(await renderInvoicePdf(data, { compress: false })).toString('latin1').includes('/Subtype /Image'));
});

test('saving the settings screen as it was read (it carries the logo fingerprint) still works and does not touch the logo', () => {
  const svc = company();
  svc.setLogo({ contentType: 'image/png', contentBase64: b64(PNG) });
  const s = svc.getSettings() as any;
  svc.updateSettings({ ...s, productName: 'Renamed' });
  assert.equal((svc.getSettings() as any).productName, 'Renamed');
  assert.equal((svc.getSettings() as any).logoVersion, s.logoVersion);
});
