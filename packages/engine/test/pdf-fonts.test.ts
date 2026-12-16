// Invoice and report PDFs set text in an embedded Unicode font, so names outside Western Europe print as written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderInvoicePdf, type InvoicePdfData } from '../src/pdf.ts';
import { renderReportPdf, buildReportDoc } from '../src/report-export.ts';
import { unicodeFontsAvailable } from '../src/pdf-fonts.ts';
import { extractPdfItems } from '../src/pdf-text.ts';

const NAMES = ['Łukasz Żółć', 'Иванов Пётр', 'Ñandú Ωμέγα', 'Total € 5 £ ¥'];
const text = (pdf: Buffer) => extractPdfItems(pdf).flat().map((i) => i.s).join(' ');

const data = (): InvoicePdfData => ({
  company: { name: 'Zażółć Gęślą Jaźń Sp.', currency: 'EUR' },
  customer: { name: NAMES[0], address: `${NAMES[1]}\n${NAMES[2]}`, email: '', taxId: '' },
  invoice: { label: 'INV-1', status: 'posted', issueDate: '2026-05-01', dueDate: '2026-05-31', reference: 'Ж-1', memo: NAMES[3], subtotal: '10', taxTotal: '0', total: '10', applied: '0', writtenOff: '0', balance: '10',
    lines: [{ description: 'Büro Straße Ελληνικά', quantity: '1', unitPrice: '10', taxName: null, taxPercent: null, net: '10', tax: '0' }] },
  format: { amountDecimals: 2, unitDecimals: 2, numberFormat: 'en' as any, dateFormat: 'YYYY-MM-DD' },
});

test('the Unicode fonts are found, so PDFs do not fall back to the built-in ones', () => {
  assert.equal(unicodeFontsAvailable(), true);
});

test('an invoice PDF embeds its font and carries Latin, Greek and Cyrillic text intact', async () => {
  const pdf = await renderInvoicePdf(data(), { compress: false });
  const raw = pdf.toString('latin1');
  assert.match(raw, /LiberationSans/);
  assert.doesNotMatch(raw, /BaseFont \/Helvetica/);
  const t = text(pdf);
  for (const w of ['Łukasz', 'Żółć', 'Иванов', 'Пётр', 'Ñandú', 'Ωμέγα', 'Büro', 'Straße', 'Ελληνικά', 'Zażółć', '€', 'Ж-1']) assert.ok(t.includes(w), `${w} missing from: ${t.slice(0, 300)}`);
});

test('a report PDF carries the same text intact', async () => {
  const doc = buildReportDoc('trial_balance', { cols: [{ key: 'name', label: 'Name' }, { key: 'debit', label: 'Debit', num: true }], rows: [{ name: 'Выручка Ελληνικά', debit: '10' }] },
    { company: 'Łódź Café Ñ', currency: 'EUR', decimals: 2, madeOn: '2026-06-30', subtitle: ['€ 10'], format: { amountDecimals: 2, numberFormat: 'en' } as any });
  const t = text(await renderReportPdf(doc, { compress: false }));
  for (const w of ['Łódź', 'Выручка', 'Ελληνικά', '€']) assert.ok(t.includes(w), `${w} missing from: ${t.slice(0, 300)}`);
});
