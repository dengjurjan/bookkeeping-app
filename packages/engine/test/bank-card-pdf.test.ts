// Credit card statements printed in the American Express style (MI-114), in two layouts. Everything here is SYNTHETIC: made-up names, amounts
// and merchants, drawn into a PDF with pdfkit, so the tests carry no real statement. They check the signs (a charge is plain, a payment or
// credit is "-$x"), posting-date stars, entries that run over several lines, every section total, and that nothing unbalanced is ever kept.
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
    for (const l of lines) { if (y > 790) { d.addPage(); y = 30; } d.fontSize(8).text(l, 40, y, { lineBreak: false }); y += 11; }
    d.end();
  });
}

// ---- layout 1: "Payments Amount" / "Credits Amount" / "New Charges" headings, summary lines with +/- signs
const A = (over: Record<string, string> = {}) => [
  'Example Card p. 1/3', 'Closing Date 03/16/27', 'New Balance $1,450.00', 'Minimum Payment Due $35.00', 'Payment Due Date 04/10/27',
  'Account Summary', 'Previous Balance $1,000.00', `Payments/Credits ${over.pc ?? '-$600.00'}`, 'New Charges +$1,050.00', 'Fees +$0.00', 'Interest Charged +$0.00', 'New Balance $1,450.00',
  'Payments and Credits', 'Summary', 'Total', 'Payments -$400.00', 'Credits -$200.00', 'Total Payments and Credits -$600.00',
  'Detail *Indicates posting date',
  'Payments Amount', '02/28/27* EXAMPLE PAYMENT - THANK YOU -$400.00',
  'Credits Amount',
  '03/10/27 SKYWAYS AIR -$100.00', 'CITYVILLE', 'SKYWAYS AIR', 'Ticket Number: 0000000001', 'Passenger Name: TEST/ONE', 'Document Type: EXAMPLE CREDIT',
  '03/10/27 SKYWAYS AIR -$100.00', 'CITYVILLE', 'SKYWAYS AIR', 'Ticket Number: 0000000002', 'Passenger Name: TEST/TWO', 'Document Type: EXAMPLE CREDIT',
  'New Charges', 'Summary', 'Total', `Total New Charges ${over.charges ?? '$1,050.00'}`, 'Detail', 'TEST HOLDER', 'Card Ending 1-00000', 'Amount',
  '02/20/27 COFFEE SHOP TOWNVILLE OH $7.50', '555-0100',
  '02/21/27 HOTEL EXAMPLE CITYVILLE ST $1,000.00', 'Arrival Date Departure Date', '02/19/27 02/21/27', 'LODGING',
  '03/01/27 PARTS STORE', 'REGION CITYVILLE', '$42.50', 'Continued on next page',
  'Fees', 'Amount', 'Total Fees for this Period $0.00', 'Interest Charged', 'Amount', 'Total Interest Charged for this Period $0.00',
  'About Trailing Interest', 'Total Fees in 2027 $0.00',
];
// ---- layout 2: "Payments Details" / "Credits Details" / "New Charges Details", "Less Payments/Credits" unsigned in the summary, a fee line
const B = (over: Record<string, string> = {}) => [
  'Example Card p. 1/3', 'Closing Date 04/16/27', 'Payment Summary', 'New Balance $370.00', 'Minimum Payment Due $35.00', 'Payment Due Date 05/10/27',
  'Account Summary', 'Previous Balance $1,450.00', 'Less Payments/Credits $1,475.00', 'Plus New Charges $300.00', `Plus Fees ${over.fees ?? '$95.00'}`, 'Plus Interest Charged $0.00', 'Equals New Balance $370.00',
  'Payments and Credits Summary', 'Category Account Details Total', 'Payments -$1,450.00', 'Credits TEST HOLDER 1-00000 -$25.00', 'Total Payments and Credits -$1,475.00',
  'Payments Details', 'Date Description Amount',
  '03/20/27* MOBILE PAYMENT - THANK YOU -$1,000.00', '04/02/27* MOBILE PAYMENT - THANK YOU -$450.00',
  'Credits Details', 'Date Description Amount', '04/05/27 EXAMPLE RIDESHARE CREDIT -$25.00',
  'New Charges Summary', 'Category Account Details Total', 'Total New Charges $300.00', 'New Charges Details', 'Date Description Amount',
  '03/15/27 DINER EXAMPLE TOWNVILLE OH $60.00', '04/01/27 BOOK SHOP TOWNVILLE OH $240.00',
  'Fees', 'Date Description Amount', '04/16/27 ANNUAL FEE $95.00', 'Total Fees for this Period $95.00',
  'Interest Charged', 'Total Interest Charged for this Period $0.00', 'About Trailing Interest',
];

const setup = () => {
  const svc = createService(openDb(':memory:'), { today: () => '2027-05-01' });
  return { svc, card: svc.createAccount({ code: '2150', name: 'Example card', type: 'liability' }).id as string };
};
const MAP = { skipRows: 0, dateColumn: 0, dateFormat: 'ymd', descriptionColumns: [1], amount: { kind: 'signed', column: 2, positiveIs: 'in' }, numberStyle: 'plain' } as const;
const req = (card: string, pdf: Buffer, name = 'card.pdf', extra: object = {}) => ({ accountId: card, filename: name, pdfBase64: pdf.toString('base64'), mapping: MAP, ...extra });

test('layout 1 read on its own: posting stars, minus-dollar credits, entries over several lines, section totals', () => {
  const r = readStatementLines(A());
  // ledger side: a charge is minus, a payment or credit plus
  assert.deepEqual(r.rows, [
    ['2027-02-28', 'EXAMPLE PAYMENT - THANK YOU', '400.00'],
    ['2027-03-10', 'SKYWAYS AIR', '100.00'], ['2027-03-10', 'SKYWAYS AIR', '100.00'],
    ['2027-02-20', 'COFFEE SHOP TOWNVILLE OH', '-7.50'], ['2027-02-21', 'HOTEL EXAMPLE CITYVILLE ST', '-1000.00'],
    ['2027-03-01', 'PARTS STORE', '-42.50'], // the amount sits three lines under the date
  ]);
  assert.deepEqual([r.hints.opening?.amount, r.hints.closing?.amount, r.hints.closingDate], ['1000.00', '1450.00', '2027-03-16']);
  assert.deepEqual(r.hints.proofs!.map((p) => [p.what, p.printed === p.read]), [['Payments', true], ['Credits', true], ['New Charges', true], ['Fees', true], ['Interest Charged', true], ['Account summary', true]]);
  assert.deepEqual(r.unplaced, []);
});

test('layout 2 read on its own: unsigned summary, Details headings, a fee under Fees', () => {
  const r = readStatementLines(B());
  assert.deepEqual(r.rows, [
    ['2027-03-20', 'MOBILE PAYMENT - THANK YOU', '1000.00'], ['2027-04-02', 'MOBILE PAYMENT - THANK YOU', '450.00'], ['2027-04-05', 'EXAMPLE RIDESHARE CREDIT', '25.00'],
    ['2027-03-15', 'DINER EXAMPLE TOWNVILLE OH', '-60.00'], ['2027-04-01', 'BOOK SHOP TOWNVILLE OH', '-240.00'], ['2027-04-16', 'ANNUAL FEE', '-95.00'],
  ]);
  assert.deepEqual(r.hints.proofs!.map((p) => [p.what, p.printed === p.read]), [['Payments', true], ['Credits', true], ['New Charges', true], ['Fees', true], ['Interest Charged', true], ['Account summary', true]]);
});

test('both layouts are previewed with the balances taken from the PDF, add up, import, and chain from one month to the next', async () => {
  const { svc, card } = setup();
  const a = await makePdf(A()), b = await makePdf(B());
  const pa = svc.previewStatement(req(card, a, 'a.pdf'));
  assert.equal(pa.ok, true, JSON.stringify(pa.issues));
  assert.deepEqual([pa.lineCount, pa.opening, pa.closing], [6, '1000', '1450']);
  assert.match(pa.notes.join(' '), /Opening balance taken from the PDF/);
  svc.importStatement(req(card, a, 'a.pdf'));
  const pb = svc.previewStatement(req(card, b, 'b.pdf'));
  assert.equal(pb.ok, true, JSON.stringify(pb.issues));
  assert.deepEqual([pb.lineCount, pb.opening, pb.closing, pb.previousClosing], [6, '1450', '370', '1450']);
  svc.importStatement(req(card, b, 'b.pdf'));
  assert.equal(svc.checkBooks().ok, true);
  // a later statement that does not start where this one ended is caught against the previous closing
  const gap = svc.previewStatement(req(card, await makePdf(B().map((l) => l.replace('Previous Balance $1,450.00', 'Previous Balance $1,449.00'))), 'gap.pdf'));
  assert.equal(gap.ok, false);
});

test('a section total that the lines do not reproduce is refused with the exact difference, and so is a summary that does not add up', async () => {
  const { svc, card } = setup();
  const msg = (pdf: Buffer) => svc.previewStatement(req(card, pdf)).issues.map((i) => i.message).join(' ');
  const wrongCharges = msg(await makePdf(A({ charges: '$1,051.00' })));
  assert.match(wrongCharges, /Total New Charges \$1,051\.00/);
  assert.match(wrongCharges, /1(\.00)? too little/);
  assert.match(msg(await makePdf(A({ pc: '-$500.00' }))), /account summary does not add up/);
  assert.match(msg(await makePdf(B({ fees: '$96.00' }))), /account summary does not add up/);
  // a line lost: the section total and the balance both say so
  const lost = msg(await makePdf(A().filter((l) => !l.startsWith('02/20/27') && l !== '555-0100')));
  assert.match(lost, /Total New Charges/);
  assert.match(lost, /does not add up/);
  const r = svc.previewStatement(req(card, await makePdf(A()), 'x.pdf', { closingBalance: '1450.01' }));
  assert.equal(r.ok, false);
});
