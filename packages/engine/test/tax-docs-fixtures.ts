// Made-up document layouts shared by the reader tests and the end-to-end import test. Never a real document.
import PDFDocument from 'pdfkit';
import type { PdfItem } from '../src/pdf-text.ts';

export const it = (s: string, x: number, y: number, w = s.length * 3): PdfItem => ({ s, x, y, w, h: 6 });

export function w2Page(opts: { fused?: boolean; summary?: string[] } = {}): PdfItem[] {
  const a: PdfItem[] = [it('Wage and Tax Statement', 200, 740), it('Control number', 29, 716)];
  const cell = (num: string, label: string, x: number, y: number, value: string) => {
    a.push(it(num, x - 8, y), it(label, x, y), it(value, x + 8, y + 8));
  };
  cell('1', 'Wages, tips, other comp.', 37, 605, '52000.00'); cell('2', 'Federal income tax withheld', 123, 606, '6100.50');
  cell('3', 'Social security wages', 37, 587, '52000.00'); cell('4', 'Social security tax withheld', 123, 587, '3224.00');
  cell('5', 'Medicare wages and tips', 37, 569, '52000.00'); cell('6', 'Medicare tax withheld', 123, 569, '754.00');
  a.push(it('12a', 115, 524), it('D', 132, 524), it('2400.00', 142, 524), it('12b', 115, 516), it('W', 132, 516), it('1100.00', 142, 516));
  if (opts.fused) a.push(it('16State', 105, 452), it('17State', 156, 452), it('18Local', 105, 430), it('19Local', 156, 430));
  else a.push(it('16', 105, 452), it('State wages, tips, etc.', 113, 452), it('17', 156, 452), it('State income tax', 164, 452), it('18', 105, 430), it('Local wages, tips, etc.', 113, 430), it('19', 156, 430), it('Local income tax', 164, 430));
  a.push(it('52000.00', 108, 444), it('2100.25', 159, 444), it('52000.00', 108, 422), it('520.00', 159, 422));
  (opts.summary ?? ['Total Reported Wages $52,000.00 $52,000.00 $52,000.00', 'Tax Withheld $6,100.50 $3,224.00 $754.00']).forEach((s, i) => a.push(it(s, 200, 300 - 10 * i)));
  return a;
}

/** A one-page PDF with each piece of text drawn at its position (PDF points, origin bottom-left), so the real reading path can be tested. */
export function pdfOf(items: PdfItem[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const d = new PDFDocument({ size: [612, 792], margin: 0 });
    const chunks: Buffer[] = [];
    d.on('data', (c: Buffer) => chunks.push(c)); d.on('end', () => resolve(Buffer.concat(chunks))); d.on('error', reject);
    d.fontSize(6);
    for (const i of items) d.text(i.s, i.x, 792 - i.y - 5, { lineBreak: false });
    d.end();
  });
}
