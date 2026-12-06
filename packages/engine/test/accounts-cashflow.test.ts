// Creating an account can say up front that it is a bank or cash account (so Cash & Bank counts it), under the same rules as changing it later.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';

const svc = () => createService(openDb(':memory:'), { today: () => '2026-06-15' });
const fail = (fn: () => unknown) => { try { fn(); return null; } catch (e: any) { return e; } };

test('an asset created as a bank account has the cash class; without it the class follows the name', () => {
  const s = svc();
  assert.equal((s.createAccount({ code: '1010', name: 'Operating account 4433', type: 'asset', cashFlow: 'cash' }) as any).cashFlow, 'cash');
  assert.equal((s.createAccount({ code: '1011', name: 'Prepaid thing', type: 'asset' }) as any).cashFlow, 'operating');
  assert.equal((s.createAccount({ code: '1012', name: 'Savings', type: 'asset' }) as any).cashFlow, 'cash'); // the old name-based default still applies
});

test('a cash flow class that does not fit the type is refused, naming the field', () => {
  const s = svc();
  for (const [type, cashFlow] of [['liability', 'cash'], ['asset', 'financing'], ['expense', 'operating'], ['revenue', 'cash'], ['equity', 'operating']] as const) {
    const e = fail(() => s.createAccount({ code: `9${type.length}${cashFlow.length}`, name: 'X', type, cashFlow }));
    assert.ok(e, `${type}/${cashFlow} should be refused`);
    assert.equal(e.issues?.[0]?.path, 'cashFlow');
  }
  assert.equal(s.listAccounts().some((a) => a.name === 'X'), false, 'nothing was created by the refused attempts');
});

test('an unknown cash flow class is refused by validation', () => {
  const e = fail(() => svc().createAccount({ code: '1020', name: 'Y', type: 'asset', cashFlow: 'whenever' }));
  assert.ok(e);
});

test('a bank account made this way counts toward the dashboard cash', () => {
  const s = svc();
  const bank = (s.createAccount({ code: '1010', name: 'Operating 4433', type: 'asset', cashFlow: 'cash' }) as any).id;
  const eq = s.listAccounts().find((a) => a.code === '3000')!.id;
  const d = s.createDraft({ date: '2026-06-01', memo: 'start', lines: [{ accountId: bank, debit: '250', credit: '0' }, { accountId: eq, debit: '0', credit: '250' }] }) as any;
  s.postEntry(d.id);
  assert.equal(s.dashboard().cash, '250');
});
