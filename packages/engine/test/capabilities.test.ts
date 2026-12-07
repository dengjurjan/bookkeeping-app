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
