// Credit card statements printed in the Chase style. Everything here is SYNTHETIC (made-up names, amounts and merchants). Payments are printed
// as a plain "-x" under "PAYMENTS AND OTHER CREDITS", purchases under "PURCHASE", and the closing date follows the opening date on one line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import PDFDocument from 'pdfkit';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { readStatementLines } from '../src/pdf-lines.ts';

function makePdf(lines: string[]): Promise<Buffer> {
  return new Promise((resolve) => {
    const d = new PDFDocument({ size: 'A4', margin: 40 });
    const chunks: Buffer[] = [];
    d.on('data', (c: Buffer) => chunks.push(c));
    d.on('end', () => resolve(Buffer.concat(chunks)));
    let y = 30;
    for (const l of lines) { d.fontSize(8).text(l, 40, y, { lineBreak: false }); y += 11; }
    d.end();
  });
}

const CHASE = (over: Record<string, string> = {}) => [
  'Example Freedom Card', 'New Balance $2.50', 'Minimum Payment Due $2.50', 'Payment Due Date: 04/10/27',
  'ACCOUNT SUMMARY', 'Previous Balance $100.00', `Payment, Credits ${over.pc ?? '-$110.00'}`, 'Purchases +$12.50', 'Cash Advances $0.00',
  'Balance Transfers $0.00', 'Fees Charged $0.00', 'Interest Charged $0.00', 'New Balance $2.50', 'Opening/Closing Date 02/17/27 - 03/16/27',
  'ACCOUNT ACTIVITY', 'Date of', 'Transaction Merchant Name or Transaction Description $ Amount',
  'PAYMENTS AND OTHER CREDITS', '02/25 EXAMPLE PAYMENT - THANK YOU -100.00', '03/02 TEST STORE RETURN -10.00',
  'PURCHASE', '02/20 COFFEE SHOP TOWNVILLE OH 7.50', '03/01 PARTS STORE CITYVILLE ST 5.00',
  '2027 Totals Year-to-Date', 'Total fees charged in 2027 $0.00', 'Total interest charged in 2027 $0.00',
];

test('payments are credits, purchases are charges, and the section totals and summary agree', () => {
  const r = readStatementLines(CHASE());
  assert.deepEqual(r.rows, [
    ['2027-02-25', 'EXAMPLE PAYMENT - THANK YOU', '100.00'], ['2027-03-02', 'TEST STORE RETURN', '10.00'],
    ['2027-02-20', 'COFFEE SHOP TOWNVILLE OH', '-7.50'], ['2027-03-01', 'PARTS STORE CITYVILLE ST', '-5.00'],
  ]);
  assert.deepEqual([r.hints.opening?.amount, r.hints.closing?.amount, r.hints.closingDate], ['100.00', '2.50', '2027-03-16']);
  assert.deepEqual(r.hints.proofs!.map((p) => [p.what, p.printed === p.read]), [['Payments', true], ['Cash Advances', true], ['Account summary', true]]);
  assert.deepEqual(r.unplaced, []);
});

test('the PDF previews as adding up, and a wrong printed total is refused', async () => {
  const svc = createService(openDb(':memory:'), { today: () => '2027-05-01' });
  const card = svc.createAccount({ code: '2150', name: 'Example card', type: 'liability' }).id as string;
  const mapping = { skipRows: 0, dateColumn: 0, dateFormat: 'ymd', descriptionColumns: [1], amount: { kind: 'signed', column: 2, positiveIs: 'in' }, numberStyle: 'plain' } as const;
  const req = async (lines: string[]) => ({ accountId: card, filename: 'chase.pdf', pdfBase64: (await makePdf(lines)).toString('base64'), mapping });
  const ok = svc.previewStatement(await req(CHASE()));
  assert.equal(ok.ok, true, JSON.stringify(ok.issues));
  assert.deepEqual([ok.lineCount, ok.opening, ok.closing], [4, '100', '2.5']);
  assert.equal(svc.previewStatement(await req(CHASE({ pc: '-$111.00' }))).ok, false);
});
