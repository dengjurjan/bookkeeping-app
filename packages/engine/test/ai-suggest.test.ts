// Apple's on-device model as a second opinion on lines the plain rules could not place. The model is never trusted: these tests stand a
// fake helper in its place and prove that only acceptable answers are used, that it is asked only about unplaced lines, that it is
// never shown an amount or a date, and that the rules carry on when it is missing or misbehaves.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { askModel, parseAnswers } from '../src/ai-suggest.ts';
import { suggest, type AcctRef } from '../src/bank-suggest.ts';

/** The stand-in helper is a shell script, which Windows cannot run; Apple's model exists only on a Mac in any case. */
const noShell = process.platform === 'win32' ? 'the stand-in helper is a shell script' : false;
const APPLE = { kind: 'apple' } as const;
const A = (id: string, c: string, name: string, type: string, extra: Partial<AcctRef> = {}): AcctRef => ({ id, code: c, name, type, archived: false, control: false, ...extra });
const L = (id: string, description: string, amount: bigint) => ({ id, date: '2026-05-05', description, amount, accountId: 'bank' });
const accounts = [A('bank', '1000', 'Checking', 'asset'), A('fuel', '6100', 'Fuel', 'expense'), A('sales', '4000', 'Sales', 'revenue'), A('eq', '3000', 'Owner equity', 'equity'), A('ar', '1100', 'Receivable', 'asset', { control: true })];

/** A stand-in for books-suggest: --check succeeds, and it answers with the given lines of output, saving what it was sent. */
function fake(answers: string, ok = true) {
  const dir = mkdtempSync(join(tmpdir(), 'fake-ai-'));
  const sent = join(dir, 'sent.json');
  const bin = join(dir, 'books-suggest');
  writeFileSync(bin, `#!/bin/sh\nif [ "$1" = "--check" ]; then ${ok ? 'echo OK; exit 0' : 'echo unavailable; exit 1'}; fi\ncat > '${sent}'\ncat <<'EOF'\n${answers}\nEOF\n`);
  chmodSync(bin, 0o755);
  return { bin, sent };
}
const withBin = <T,>(bin: string, fn: () => T): T => { const old = process.env.BOOKS_SUGGEST_BIN; process.env.BOOKS_SUGGEST_BIN = bin; try { return fn(); } finally { if (old === undefined) delete process.env.BOOKS_SUGGEST_BIN; else process.env.BOOKS_SUGGEST_BIN = old; } };

test('only an offered account that fits the direction of the money is accepted', () => {
  const lines = [L('a', 'SHELL', -100n), L('b', 'CLIENT', 500n), L('c', 'REVENUE ON AN OUTGOING LINE', -100n), L('d', 'EXPENSE ON AN INCOMING LINE', 100n), L('e', 'BANK ITSELF', -100n), L('f', 'UNKNOWN NUMBER', -100n), L('g', 'EQUITY', -100n), L('h', 'CONTROL', -100n)];
  const offered = new Map<number, AcctRef>([[1, accounts[1]!], [2, accounts[2]!], [3, accounts[0]!]]); // fuel, sales, bank; equity and control were never offered
  const out = [
    '{"id":"a","n":1,"why":"fuel"}', '{"id":"b","n":2,"why":"sale"}', '{"id":"c","n":2,"why":"x"}', '{"id":"d","n":1,"why":"x"}',
    '{"id":"e","n":3,"why":"x"}', '{"id":"f","n":99,"why":"x"}', '{"id":"g","n":4,"why":"x"}', '{"id":"h","n":5}', 'not json', '{"id":"zzz","n":1}', '{"id":"a2","n":"1"}',
  ].join('\n');
  const picks = parseAnswers(out, offered, new Map(lines.map((l) => [l.id, l])));
  assert.deepEqual([...picks.keys()].sort(), ['a', 'b']);
  assert.equal(picks.get('a')!.accountId, 'fuel');
});

test('what the model says is cleaned and kept short; control characters never reach the screen', () => {
  const offered = new Map<number, AcctRef>([[1, accounts[1]!]]);
  const picks = parseAnswers(JSON.stringify({ id: 'a', n: 1, why: 'x\u0007\n'.repeat(80) }), offered, new Map([['a', L('a', 'SHELL', -1n)]]));
  const why = picks.get('a')!.why;
  assert.ok(why.length <= 80);
  assert.doesNotMatch(why, /[\u0000-\u001f]/);
});

test('it is asked only about lines the rules could not place, and never sees an amount or a date', { skip: noShell }, () => {
  const lines = [L('l1', 'SHELL OIL 5542', -4500n), L('l2', 'ZOOM.US 888', -1500n), L('l3', 'XQ77 REF 99812', -700n)];
  const first = suggest({ accounts, lines, matches: new Map(), history: [] });
  assert.ok(first.unplaced.includes('l3'));
  assert.ok(!first.unplaced.includes('l2'), 'a line a category fits is not sent to the model');
  const f = fake('{"id":"l3","n":2,"why":"fuel"}'); // 1 is the bank account, 2 is Fuel
  const r = withBin(f.bin, () => askModel(lines.filter((l) => first.unplaced.includes(l.id)), accounts, APPLE));
  assert.equal(r.status, 'used');
  const sent = readFileSync(f.sent, 'utf8');
  assert.doesNotMatch(sent, /4500|1500|700|2026-05|"amount"|"date"/);
  assert.ok(!sent.includes('Owner equity') && !sent.includes('Receivable'), 'equity and control accounts are not offered');
  const second = suggest({ accounts, lines, matches: new Map(), history: [], ai: r.picks });
  const p = second.proposals.find((x) => x.lineId === 'l3')!;
  assert.equal(p.source, 'apple');
  assert.equal(p.accountId, 'fuel');
  assert.equal(p.confidence, 'low');
  assert.equal(second.proposals.find((x) => x.lineId === 'l2')!.source, 'rules');
  assert.ok(!second.newAccounts.some((n) => /uncategori/i.test(n.name)), 'the model placed l3, so no uncategorized account is proposed for it');
});

test('when the model is missing, switched off, or answers nothing usable, the rules’ answer stands', { skip: noShell }, () => {
  const lines = [L('l3', 'XQ77 REF 99812', -700n)];
  const none = withBin(fake('', false).bin, () => askModel(lines, accounts, APPLE));
  assert.equal(none.status, 'unavailable');
  const junk = withBin(fake('garbage\n{"id":"l3","n":0}').bin, () => askModel(lines, accounts, APPLE));
  assert.equal(junk.picks.size, 0);
  process.env.BOOKS_NO_AI = '1';
  try { assert.equal(withBin(fake('{"id":"l3","n":1}').bin, () => askModel(lines, accounts, APPLE)).status, 'off'); } finally { delete process.env.BOOKS_NO_AI; }
  assert.equal(askModel([], accounts, APPLE).status, 'nothing_to_ask');
  const out = suggest({ accounts, lines, matches: new Map(), history: [], ai: junk.picks });
  assert.equal(out.proposals[0]!.source, 'rules');
  assert.equal(out.proposals[0]!.confidence, 'low');
});

test('the search runs as a job that reports how many lines are looked at, and ends with the same result as the direct call', { skip: noShell }, async () => {
  const { openDb } = await import('../src/db.ts');
  const { createService } = await import('../src/service.ts');
  const svc = createService(openDb(':memory:'), { today: () => '2026-06-30' });
  const bank = svc.listAccounts().find((a) => a.code === '1000')!.id;
  const csv = ['Date,Description,Amount,Balance', '2026-05-02,SHELL OIL 12,-40.00,-40.00', '2026-05-03,XQ77 REF 1,-15.00,-55.00', '2026-05-04,XQ78 REF 2,-5.00,-60.00'].join('\n');
  const map = { skipRows: 1, dateColumn: 0, dateFormat: 'ymd', descriptionColumns: [1], amount: { kind: 'signed', column: 2, positiveIs: 'in' }, balanceColumn: 3, numberStyle: 'us' };
  const s = svc.importStatement({ accountId: bank, filename: 'a.csv', csv, mapping: map, openingBalance: '0' } as never);
  const direct = withBin(fake('').bin, () => svc.proposeBankEntries({ statementId: s.id }));
  const started = withBin(fake('').bin, () => svc.startBankProposals({ statementId: s.id }));
  assert.equal(started.total, 3);
  let p = svc.bankProposalProgress(started.jobId);
  for (let i = 0; i < 100 && !p.done; i++) { await new Promise((r) => setTimeout(r, 50)); p = svc.bankProposalProgress(started.jobId); }
  assert.equal(p.done, true);
  assert.equal(p.processed, 3);
  assert.deepEqual(p.result!.proposals.map((x) => x.lineId), direct.proposals.map((x) => x.lineId));
  assert.throws(() => svc.bankProposalProgress(started.jobId), /no longer running/); // fetched once, then gone
  assert.throws(() => svc.bankProposalProgress('nope'), /no longer running/);
});
