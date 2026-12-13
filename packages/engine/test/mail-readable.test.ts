// Mail intake, Phase 3: which captured files can be read. A photo (HEIC) is read like a JPEG, a file with the wrong or no extension is kept under a name the
// books accept, and a CSV is never taken for a bill (it is a statement, imported on the Bank screen).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileKind, nameForKind } from '../src/bill-scan.ts';
import { sniffContentType } from '../src/mail.ts';

const HEIC = Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0, 0, 0, 0]);

test('a HEIC photo is recognised by its first bytes, as the capture and the reader both see it', () => {
  assert.equal(fileKind(HEIC), 'heic');
  assert.equal(sniffContentType(HEIC), 'image/heic');
  assert.equal(fileKind(Buffer.from('a,b\n1,2\n')), null, 'a CSV is not a bill');
  assert.equal(fileKind(Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32])), null, 'another ftyp file (a video) is not a photo');
});

test('a file keeps a name that matches what it really is', () => {
  assert.equal(nameForKind('IMG_0042.HEIC', 'heic'), 'IMG_0042.HEIC');
  assert.equal(nameForKind('receipt', 'heic'), 'receipt.heic');
  assert.equal(nameForKind('scan.png', 'jpg'), 'scan.jpg', 'a wrong extension is replaced');
  assert.equal(nameForKind('photo.jpeg', 'jpg'), 'photo.jpeg');
  assert.equal(nameForKind('invoice.v2', 'pdf'), 'invoice.pdf');
  assert.equal(nameForKind('a.PDF', 'pdf'), 'a.PDF');
});
