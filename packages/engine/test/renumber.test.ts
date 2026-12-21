// Renumbering the chart to 8-digit codes: nothing is stored by code, so history and balances stay; the plan is shown before anything changes;
// the owner confirms with the password; the codes the program proposes afterwards are 8 digits too. (Synthetic books only.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { nextCode } from '../src/bank-suggest.ts';
import { padCode, widthOfCodes } from '../src/codes.ts';
import { OWNER_PW, secureOwner } from './support.ts';

const PW = 'a fine long passphrase';
function setup() {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => '2026-06-30' });
  secureOwner(svc);
  const acct = (code: string) => (svc.listAccounts().find((a) => a.code === code) as { id: string }).id;
  const e = svc.postEntry(svc.createDraft({ date: '2026-06-10', memo: 'a sale', lines: [{ accountId: acct('1000'), debit: '125.50', credit: '0' }, { accountId: acct('4000'), debit: '0', credit: '125.50' }] }).id);
  const balances = () => Object.fromEntries(svc.trialBalance().accounts.map((a: any) => [a.name, a.balance]));
  const codes = () => svc.listAccounts().map((a) => a.code);
  return { db, svc, acct, e, balances, codes };
}
const fail = (f: () => unknown) => { try { f(); } catch (e) { return e as { code?: string; status?: number; message: string }; } return null; };

test('the plan pads every numeric code to 8 digits, and changes nothing until it is applied', () => {
  const { svc, codes, acct } = setup();
  const before = codes();
  const plan = svc.renumberAccounts({ width: 8 }) as any;
  assert.equal(plan.applied, false);
  assert.equal(plan.problems, 0);
  assert.equal(plan.changed, before.length);
  const r = plan.rows.find((x: any) => x.id === acct('1100'));
  assert.deepEqual([r.code, r.newCode, r.how], ['1100', '11000000', 'padded']);
  const cash = plan.rows.find((x: any) => x.code === '1010');
  if (cash) assert.equal(cash.newCode, '10000010', 'the zeros go in after the first two digits');
  assert.deepEqual(codes(), before, 'a plan changes nothing');
});

test('applying it keeps every balance and entry, changes every code, asks for the reason and the owner password, and is in the audit trail', () => {
  const { svc, balances, codes, e, acct } = setup();
  const tb = balances();
  const ar = acct('1100');
  assert.equal(fail(() => svc.renumberAccounts({ width: 8, apply: true }, OWNER_PW))?.code, 'validation_failed', 'a reason is needed');
  assert.equal(fail(() => svc.renumberAccounts({ width: 8, apply: true, reason: 'room to grow' }))?.code, 'step_up_required');
  assert.equal(fail(() => svc.renumberAccounts({ width: 8, apply: true, reason: 'room to grow' }, 'wrong password here'))?.code, 'step_up_failed');
  assert.ok(codes().every((c) => c.length === 4), 'nothing changed after the refusals');
  let backups = 0;
  const done = svc.renumberAccounts({ width: 8, apply: true, reason: 'room to grow' }, OWNER_PW, () => { backups++; }) as any;
  assert.equal(done.applied, true);
  assert.equal(backups, 1, 'the safety backup was made before the change');
  assert.ok(codes().every((c) => /^[0-9]{8}$/.test(c)));
  assert.equal(svc.listAccounts().find((a) => a.id === ar)?.code, '11000000');
  assert.deepEqual(balances(), tb, 'balances, by account name, are exactly as they were');
  assert.equal((svc.loadEntry(e.id) as any).lines.length, 2);
  assert.equal((svc.loadEntry(e.id) as any).lines[0].accountCode, '10000000');
  const rec = svc.listAudit({}).find((r: { action: string }) => r.action === 'renumber') as { detail: { reason: string; count: number; changes: unknown[] } };
  assert.equal(rec.detail.reason, 'room to grow');
  assert.equal(rec.detail.changes.length, rec.detail.count);
  assert.equal(svc.checkBooks().ok, true, JSON.stringify(svc.checkBooks().checks.filter((c) => !c.ok)));
  assert.equal(fail(() => svc.renumberAccounts({ width: 8, apply: true, reason: 'again' }, OWNER_PW))?.code, 'nothing_to_change', 'a second run has nothing to do');
});

test('a code set by hand is used; clashes, wrong lengths and codes that cannot be padded block it, and nothing is changed', () => {
  const { svc, codes, acct } = setup();
  svc.createAccount({ code: '4990.3', name: 'Odd one', type: 'revenue' });
  const odd = (svc.listAccounts().find((a) => a.code === '4990.3') as { id: string }).id;
  const before = codes();
  let plan = svc.renumberAccounts({ width: 8 }) as any;
  assert.equal(plan.problems, 1);
  assert.match(plan.rows.find((r: any) => r.id === odd).problem, /by hand/);
  assert.equal(fail(() => svc.renumberAccounts({ width: 8, apply: true, reason: 'x y z' }, OWNER_PW))?.code, 'renumber_blocked');
  plan = svc.renumberAccounts({ width: 8, changes: [{ id: odd, code: '49903000' }, { id: acct('1000'), code: '49903000' }] }) as any;
  assert.equal(plan.problems, 2, 'two accounts on one code are both flagged');
  plan = svc.renumberAccounts({ width: 8, changes: [{ id: odd, code: '12345' }] }) as any;
  assert.match(plan.rows.find((r: any) => r.id === odd).problem, /exactly 8 digits/);
  assert.deepEqual(codes(), before, 'blocked or not, a plan never changes anything');
  svc.renumberAccounts({ width: 8, changes: [{ id: odd, code: '49903000' }], apply: true, reason: 'with my own code' }, OWNER_PW);
  assert.equal(svc.listAccounts().find((a) => a.id === odd)?.code, '49903000');
});

test('two accounts can swap codes in one step without a clash on the way', () => {
  const { svc, acct } = setup();
  const cash = acct('1000');
  svc.createAccount({ code: '10000000', name: 'Already wide', type: 'asset' });
  const wide = (svc.listAccounts().find((a) => a.code === '10000000') as { id: string }).id;
  // 1000 pads to 10000000, the code "Already wide" holds now; that one moves away to 10000001 in the same step
  svc.renumberAccounts({ width: 8, changes: [{ id: wide, code: '10000001' }], apply: true, reason: 'swap them around' }, OWNER_PW);
  const now = Object.fromEntries(svc.listAccounts().map((a) => [a.id, a.code]));
  assert.equal(now[cash], '10000000', 'the old 1000 took the code the other account just left');
  assert.equal(now[wide], '10000001');
});

test('only the owner can see the plan or apply it', () => {
  const { svc, codes } = setup();
  svc.createUser({ username: 'vera', role: 'viewer', password: PW });
  svc.createUser({ username: 'acct', role: 'bookkeeper', password: PW });
  for (const name of ['vera', 'acct']) {
    const u = svc.listUsers().find((x: { username: string }) => x.username === name)!;
    assert.equal(fail(() => svc.as(u.id, () => svc.renumberAccounts({ width: 8 })))?.code, 'forbidden', `${name} cannot even see the plan`);
    assert.equal(fail(() => svc.as(u.id, () => svc.renumberAccounts({ width: 8, apply: true, reason: 'sneaky' }, PW)))?.code, 'forbidden');
  }
  assert.ok(codes().every((c) => c.length === 4));
});

test('after the renumbering the codes the program proposes follow the chart: 8 digits, in the same blocks', () => {
  const { svc } = setup();
  svc.renumberAccounts({ width: 8, apply: true, reason: 'wide codes please' }, OWNER_PW);
  const used = new Set(svc.listAccounts().map((a) => a.code));
  assert.equal(widthOfCodes(used), 8);
  assert.equal(nextCode('asset', used), '10000010');
  assert.equal(nextCode('liability', new Set(['20000000'])), '20000010');
  assert.equal(nextCode('expense', new Set(['10000000'])), '60000000');
  assert.equal(nextCode('asset', new Set(['1000'])), '1010', 'a 4-digit chart still gets 4-digit codes');
  assert.equal(padCode('1100', 8), '11000000');
  assert.equal(padCode('1010', 8), '10000010');
  assert.equal(padCode('4990', 8), '49000090');
  assert.equal(padCode('4990', 6), '490090');
  assert.equal(padCode('4990.3', 8), null);
  assert.equal(padCode('123456789', 8), null);
});
