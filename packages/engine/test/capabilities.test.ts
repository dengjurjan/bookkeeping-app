// What this computer can do depends on the system (text recognition, Apple's on-device model). The program says so plainly, and it never
// lets a choice through that cannot work here. These run on every system; the parts that need a real recogniser skip where there is none.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createService } from '../src/service.ts';
import { openDb } from '../src/db.ts';
import { helperEnv } from '../src/helpers.ts';
import { appleSupported } from '../src/ai-suggest.ts';
import { ocrAvailable, ocrStatus } from '../src/ocr.ts';

test('the capability report says what this system can do, and is consistent with itself', () => {
  const svc = createService(openDb(':memory:'), { today: () => '2026-06-30' });
  const c = svc.capabilities();
  assert.equal(c.platform, process.platform);
  assert.equal(typeof c.ocr.available, 'boolean');
  assert.equal(c.ocr.available, ocrAvailable() && ocrStatus().available);
  assert.equal(c.ocr.available, c.ocr.reason === null, 'a reason is given exactly when it is not available');
  assert.equal(c.localModel.available, c.localModel.reason === null);
  if (!['darwin', 'win32'].includes(process.platform)) { assert.equal(c.ocr.available, false); assert.match(String(c.ocr.reason), /macOS or Windows/); }
  if (process.platform !== 'darwin' && !process.env.BOOKS_SUGGEST_BIN && !process.env.BOOKS_BILL_BIN) {
    assert.equal(c.localModel.available, false);
    assert.match(String(c.localModel.reason), /only available on a Mac/);
  }
  const s = svc.aiStatus();
  assert.equal(s.appleAvailable, c.localModel.available);
  assert.equal(s.appleReason, c.localModel.reason);
});

test('Apple Intelligence cannot be chosen where it does not exist, in the engine and in the database file alike', () => {
  const off = createService(openDb(':memory:'), { today: () => '2026-06-30', appleSupported: () => false });
  off.updateSettings({ ...off.getSettings(), appleIntelligence: false });
  assert.throws(() => off.updateSettings({ ...off.getSettings(), appleIntelligence: true }), (e: { status?: number; issues?: { path: string }[] }) => e.status === 422 && e.issues?.[0]?.path === 'appleIntelligence');
  assert.equal(off.getSettings().appleIntelligence, false, 'a refused change changes nothing');
  // a company file that already says "Apple" is not made to fail by opening it on another system: it just cannot be used there
  const on = createService(openDb(':memory:'), { today: () => '2026-06-30', appleSupported: () => true });
  on.updateSettings({ ...on.getSettings(), appleIntelligence: true });
  assert.equal(on.getSettings().appleIntelligence, true);
  assert.equal(typeof appleSupported(), 'boolean');
});

test('helpers see only a scrubbed environment: no keys, no home folder', () => {
  process.env.ANTHROPIC_API_KEY = 'not-a-real-key-just-a-marker'; // secret-scan:allow (a made-up marker)
  try {
    const env = helperEnv();
    assert.ok(!('ANTHROPIC_API_KEY' in env));
    assert.ok(!('HOME' in env) && !('USERPROFILE' in env));
    assert.equal(typeof env.PATH, 'string');
    const allowed = process.platform === 'win32' ? ['PATH', 'SystemRoot', 'windir', 'TEMP', 'TMP'] : ['PATH'];
    for (const k of Object.keys(env)) assert.ok(allowed.includes(k), `unexpected variable ${k}`);
  } finally { delete process.env.ANTHROPIC_API_KEY; }
});

import { repairOcrWords } from '../src/ocr.ts';
import type { PdfItem } from '../src/pdf-text.ts';

test('recognition that splits a number at its comma and reads zeros as letters is repaired, and ordinary words are left alone', () => {
  const w = (s: string, x: number, wd = s.length * 5): PdfItem => ({ s, x, y: 754, w: wd, h: 10, word: true });
  // as Windows read the balance line of the scanned statement: "1" and ",OOO.OO" apart, zeros as the letter O
  const read = repairOcrWords([w('LAST', 10), w('STATEMENT', 40), w('12/22/26', 100), w('1', 150, 4), w(',OOO.OO', 155)]);
  assert.deepEqual(read.map((i) => i.s), ['LAST', 'STATEMENT', '12/22/26', '1,000.00']);
  const joined = read[3]!; assert.equal(joined.x, 150); assert.ok(joined.w >= 40, 'one box that spans both pieces');
  // a date split at its slash
  assert.deepEqual(repairOcrWords([w('Statement', 0), w('01', 60, 10), w('/20/2027', 71)]).map((i) => i.s), ['Statement', '01/20/2027']);
  // a number far from the previous word, or on another line, is not glued on
  assert.deepEqual(repairOcrWords([w('1', 10, 4), w(',160.50', 80)]).map((i) => i.s), ['1', ',160.50']);
  assert.deepEqual(repairOcrWords([{ ...w('1', 10, 4) }, { ...w(',160.50', 15), y: 700 }]).map((i) => i.s), ['1', ',160.50']);
  // look-alike letters become digits only in something shaped like a number
  assert.deepEqual(repairOcrWords([w('1,l5O.OO', 0)]).map((i) => i.s), ['1,150.00']);
  for (const word of ['OIL', 'LOOP', 'Co.', 'No.5', 'Oslo,', 'Ol.Co', 'ROOM.OO', 'STATEMENT']) assert.deepEqual(repairOcrWords([w(word, 0)]).map((i) => i.s), [word], `left alone: ${word}`);
  assert.deepEqual(repairOcrWords([w('1,000.00', 0)]).map((i) => i.s), ['1,000.00'], 'good text is unchanged');
});
