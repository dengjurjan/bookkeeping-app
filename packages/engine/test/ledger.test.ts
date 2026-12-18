import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { ApiError, createService, type Service } from '../src/service.ts';
import { parseAmount, toCanonical } from '../../shared/src/index.ts';

function setup() {
  const db = openDb(':memory:');
  const svc = createService(db);
  const acct = (code: string) => svc.listAccounts().find((a) => a.code === code)!.id;
  return { db, svc, acct };
}

function entry(svc: Service, a: (c: string) => string, amount: string, date = '2026-01-15') {
  return { date, memo: 'test', lines: [
    { accountId: a('1000'), debit: amount, credit: '0' },
    { accountId: a('4000'), debit: '0', credit: amount },
  ] };
}

const assertHealthy = (svc: Service) => {
  const r = svc.checkBooks();
  assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => !c.ok)));
};

test('create, post, number and report an entry', () => {
  const { svc, acct } = setup();
  const d = svc.createDraft(entry(svc, acct, '100.50'));
  assert.equal(d.status, 'draft');
  assert.equal(d.number, null);
  const p = svc.postEntry(d.id);
  assert.equal(p.status, 'posted');
  assert.equal(p.number, 1);
  const tb = svc.trialBalance();
  assert.equal(tb.totalDebit, '100.5');
  assert.equal(tb.balanced, true);
  assertHealthy(svc);
});

test('engine rejects bad input even if the UI sent it', () => {
  const { svc, acct } = setup();
  const bad = (input: unknown, msg: RegExp) =>
    assert.throws(() => svc.createDraft(input), (e: any) => e instanceof ApiError && e.status === 422 && msg.test(JSON.stringify(e.issues)));
  bad({ date: '2026-13-40', memo: '', lines: entry(svc, acct, '1').lines }, /real date/);
  bad({ date: '2026-01-01', memo: '', lines: [entry(svc, acct, '1').lines[0]] }, /two lines/);
  bad({ date: '2026-01-01', memo: '', lines: [{ accountId: acct('1000'), debit: '1', credit: '1' }, { accountId: acct('4000'), debit: '0', credit: '1' }] }, /not both/);
  bad({ date: '2026-01-01', memo: '', lines: [{ accountId: acct('1000'), debit: '-5', credit: '0' }, { accountId: acct('4000'), debit: '0', credit: '5' }] }, /negative/);
  bad({ date: '2026-01-01', memo: '', lines: [{ accountId: acct('1000'), debit: '1.234', credit: '0' }, { accountId: acct('4000'), debit: '0', credit: '1.234' }] }, /decimal places/);
  bad({ date: '2026-01-01', memo: '', lines: [{ accountId: 'nope', debit: '1', credit: '0' }, { accountId: acct('4000'), debit: '0', credit: '1' }] }, /does not exist/);
  bad({ date: '2026-01-01', memo: '', lines: [{ accountId: acct('1000'), debit: '1e3', credit: '0' }, { accountId: acct('4000'), debit: '0', credit: '1' }] }, /Invalid amount/);
  bad('garbage', /./);
  bad(null, /./);
});

test('text is sanitized by the engine', () => {
  const { svc, acct } = setup();
  const e = svc.createDraft({ ...entry(svc, acct, '5'), memo: '  hello\u0000\n\tworld  ' });
  assert.equal(e.memo, 'hello world');
});

test('unbalanced entries can be drafts but never posted', () => {
  const { svc, acct } = setup();
  const d = svc.createDraft({ date: '2026-01-01', memo: '', lines: [
    { accountId: acct('1000'), debit: '10', credit: '0' },
    { accountId: acct('4000'), debit: '0', credit: '9.99' },
  ] });
  assert.throws(() => svc.postEntry(d.id), (e: any) => e.code === 'not_balanced');
  assert.equal(svc.listEntries('posted').length, 0);
});

test('posted entries are locked in the engine', () => {
  const { svc, acct } = setup();
  const p = svc.postEntry(svc.createDraft(entry(svc, acct, '10')).id);
  assert.throws(() => svc.updateDraft(p.id, entry(svc, acct, '11')), (e: any) => e.code === 'entry_posted');
  assert.throws(() => svc.deleteDraft(p.id), (e: any) => e.code === 'entry_posted');
});

test('database triggers block direct SQL even when the engine is bypassed', () => {
  const { db, svc, acct } = setup();
  const p = svc.postEntry(svc.createDraft(entry(svc, acct, '10')).id);
  const must = (sql: string, ...params: any[]) => assert.throws(() => db.prepare(sql).run(...params), /posted|balanced|sequential|drafts|number|lines/i, sql);
  must('UPDATE journal_entries SET memo = ? WHERE id = ?', 'hacked', p.id);
  must('DELETE FROM journal_entries WHERE id = ?', p.id);
  must('UPDATE journal_lines SET debit = 999 WHERE entry_id = ?', p.id);
  must('DELETE FROM journal_lines WHERE entry_id = ?', p.id);
  must("INSERT INTO journal_lines(id, entry_id, line_no, account_id, debit, credit) VALUES ('x', ?, 9, ?, 5, 0)", p.id, acct('1000'));
  // creating an entry directly as posted is refused
  must("INSERT INTO journal_entries(id, number, date, status, created_by, device_id, created_at) VALUES ('z', 2, '2026-01-01', 'posted', 'user-owner', 'd', 'now')");
  // an unbalanced draft cannot be posted by flipping the status in SQL
  const d = svc.createDraft({ date: '2026-01-01', memo: '', lines: [
    { accountId: acct('1000'), debit: '10', credit: '0' }, { accountId: acct('4000'), debit: '0', credit: '3' }] });
  must("UPDATE journal_entries SET status='posted', number=2 WHERE id = ?", d.id);
  // a gap in numbering cannot be created
  const ok = svc.createDraft(entry(svc, acct, '1'));
  must("UPDATE journal_entries SET status='posted', number=5 WHERE id = ?", ok.id);
  // lines that break the one-sided rule are refused by CHECK constraints
  assert.throws(() => db.prepare("INSERT INTO journal_lines(id, entry_id, line_no, account_id, debit, credit) VALUES ('q', ?, 7, ?, 1, 1)").run(ok.id, acct('1000')));
  assertHealthy(svc);
});

test('reversal adds a mirror entry and cannot be repeated', () => {
  const { svc, acct } = setup();
  const p = svc.postEntry(svc.createDraft(entry(svc, acct, '250.25')).id);
  const r = svc.reverseEntry(p.id);
  assert.equal(r.reversalOf, p.id);
  assert.equal(r.number, 2);
  assert.equal(svc.trialBalance().accounts.find((a) => a.code === '1000')!.balance, '0');
  assert.throws(() => svc.reverseEntry(p.id), (e: any) => e.code === 'already_reversed');
  assert.throws(() => svc.reverseEntry(r.id), (e: any) => e.code === 'is_reversal');
  assertHealthy(svc);
});

test('drafts can be edited and deleted, and are excluded from reports', () => {
  const { svc, acct } = setup();
  const d = svc.createDraft(entry(svc, acct, '10'));
  const u = svc.updateDraft(d.id, entry(svc, acct, '20'));
  assert.equal(u.totalDebit, '20');
  assert.equal(svc.trialBalance().totalDebit, '0');
  svc.deleteDraft(d.id);
  assert.equal(svc.listEntries().length, 0);
});

test('preview computes totals in the engine', () => {
  const { svc, acct } = setup();
  const p = svc.previewEntry({ date: '2026-01-01', memo: '', lines: [
    { accountId: acct('1000'), debit: '10.10', credit: '0' }, { accountId: acct('4000'), debit: '0', credit: '10' }] });
  assert.equal(p.valid, true);
  assert.equal(p.difference, '0.1');
  assert.equal(p.balanced, false);
  assert.equal(svc.previewEntry({ date: 'x' }).valid, false);
});

test('settings: precision change is allowed, logged and warned about', () => {
  const { svc, acct } = setup();
  svc.postEntry(svc.createDraft(entry(svc, acct, '10.25')).id);
  const s = { ...svc.getSettings(), amountDecimals: 4 };
  const r = svc.updateSettings(s);
  assert.equal(r.settings.amountDecimals, 4);
  assert.match(r.warnings[0], /new entries only/);
  assert.throws(() => svc.updateSettings({ ...s, amountDecimals: 9 }), (e: any) => e.status === 422);
  assert.throws(() => svc.updateSettings({ ...s, accentColor: 'red' }), (e: any) => e.status === 422);
  // a brand colour that white text and links cannot be read on is refused in plain words; a dark one is accepted
  assert.throws(() => svc.updateSettings({ ...s, accentColor: '#ffcc00' }), (e: any) => e.status === 422 && /too light to read/.test(e.issues?.[0]?.message ?? ''));
  assert.equal(svc.updateSettings({ ...s, accentColor: '#0b5cad' }).settings.accentColor, '#0b5cad');
  // old posted amount is untouched
  assert.equal(svc.listEntries('posted')[0].totalDebit, '10.25');
});

// ---- Random sequences: many valid operations at every precision, invariants must always hold ----
function prng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

for (let places = 0; places <= 6; places++) {
  test(`random operations keep the books healthy at ${places} decimal places`, () => {
    const { svc, acct } = setup();
    svc.updateSettings({ ...svc.getSettings(), amountDecimals: places });
    const rnd = prng(1000 + places);
    const codes = ['1000', '1500', '2200', '3000', '4000', '6000', '6100']; // not 1100 or 2000: receivables and payables belong to documents
    const money = () => {
      const whole = Math.floor(rnd() * 5000);
      if (places === 0) return String(whole);
      const frac = Array.from({ length: places }, () => Math.floor(rnd() * 10)).join('');
      return `${whole}.${frac}`;
    };
    for (let i = 0; i < 150; i++) {
      const op = rnd();
      if (op < 0.55) {
        // balanced entry with 1 to 3 debit lines and 1 to 3 credit lines
        const nd = 1 + Math.floor(rnd() * 3);
        const nc = 1 + Math.floor(rnd() * 3);
        const debits = Array.from({ length: nd }, () => parseAmount(money()) + parseAmount(places === 0 ? '1' : '0.' + '0'.repeat(places - 1) + '1'));
        const total = debits.reduce((x, y) => x + y, 0n);
        const step = 10n ** BigInt(6 - places);
        const creditsRaw = Array.from({ length: nc - 1 }, () => ((total / BigInt(nc)) / step) * step);
        const last = total - creditsRaw.reduce((x, y) => x + y, 0n);
        const credits = [...creditsRaw, last].filter((c) => c > 0n);
        if (credits.length === 0) continue;
        const lines = [
          ...debits.map((d) => ({ accountId: acct(codes[Math.floor(rnd() * codes.length)]), debit: toCanonical(d), credit: '0' })),
          ...credits.map((c) => ({ accountId: acct(codes[Math.floor(rnd() * codes.length)]), debit: '0', credit: toCanonical(c) })),
        ];
        const day = String(1 + Math.floor(rnd() * 28)).padStart(2, '0');
        const d = svc.createDraft({ date: `2026-03-${day}`, memo: `random ${i}`, lines });
        svc.postEntry(d.id);
      } else if (op < 0.7) {
        const posted = svc.listEntries('posted').filter((e) => !e.reversalOf);
        const cand = posted.find((e) => !svc.listEntries('posted').some((x) => x.reversalOf === e.id));
        if (cand) svc.reverseEntry(cand.id);
      } else if (op < 0.85) {
        // a draft that is left unposted, or deleted
        const d = svc.createDraft({ date: '2026-03-01', memo: 'draft', lines: [
          { accountId: acct('1000'), debit: money() === '0' ? '1' : money(), credit: '0' },
          { accountId: acct('4000'), debit: '0', credit: '1' }] });
        if (rnd() < 0.5) svc.deleteDraft(d.id);
      } else {
        // an unbalanced draft must never post
        const d = svc.createDraft({ date: '2026-03-02', memo: 'unbalanced', lines: [
          { accountId: acct('1000'), debit: places === 0 ? '6' : '5.' + '0'.repeat(places - 1) + '1', credit: '0' },
          { accountId: acct('4000'), debit: '0', credit: '5' }] });
        assert.throws(() => svc.postEntry(d.id));
        svc.deleteDraft(d.id);
      }
      if (i % 25 === 0) assertHealthy(svc);
    }
    assertHealthy(svc);
    const tb = svc.trialBalance();
    assert.equal(tb.totalDebit, tb.totalCredit);
  });
}
