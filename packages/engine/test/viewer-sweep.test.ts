// A9 of docs/PLAN-ADDENDUM.md: every action the service offers, called by a viewer with junk or no input, must change nothing in the books.
// New actions are covered the day they are added: a viewer who can write through any of them fails here, with the name of the action.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { secureOwner } from './support.ts';

const PW = 'a long enough passphrase 1';
const JUNK: unknown[][] = [[], [undefined], [{}], ['x'], ['x', {}], [{ id: 'x' }], ['x', 'y', 'z']];

test('a viewer calling any service action changes no data', async () => {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => '2026-12-14' }) as unknown as Record<string, unknown> & { as: <T>(id: string, fn: () => T) => T; createUser: (i: unknown) => { id: string } };
  secureOwner(svc as never);
  const vic = svc.createUser({ username: 'vic', role: 'viewer', password: PW }).id;
  const names = Object.keys(svc).filter((k) => typeof svc[k] === 'function').sort();
  assert.ok(names.length > 150, `the service offers ${names.length} actions`);
  // What a viewer legitimately does to their own session or record, or what is not an action on the books at all. Each line says why.
  const EXEMPT = new Set<string>([
    'endAllSessions', 'signOutOthers', // the person's own sign-ins
    'logSecurityEvent',                // written by the engine itself about a device; no route lets a caller choose what it says
    'confirmSelf',                     // counts the person's own wrong passwords against their own record
    'logDenied',                       // the record that a refusal happened
    'setPassword',                     // a viewer may change their own password (never anyone else's: security.test.ts)
  ]);
  // Every exemption must name a real action, so the list cannot rot into a hiding place.
  for (const name of EXEMPT) assert.ok(names.includes(name), `${name} is exempt but is not an action of the service any more`);
  const total = () => (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
  // The meter must see a real write, or this test proves nothing.
  const m0 = total(); svc.createUser({ username: 'meter', role: 'viewer', password: PW }); assert.ok(total() > m0, 'the change counter sees a write');
  // Junk is refused for being junk, which could hide a missing permission check. So the main writes are also tried with input that is valid
  // (and, for the first one, exactly what the owner could send), so that only the permission stands between a viewer and the change.
  const settings = (svc.getSettings as () => Record<string, unknown>)();
  const VALID: Record<string, unknown[][]> = {
    updateSettings: [[{ ...settings }]],
    createAccount: [[{ code: '9901', name: 'Sweep account', type: 'expense' }]],
    createCustomer: [[{ name: 'Sweep customer', termsDays: 30 }]],
    createVendor: [[{ name: 'Sweep vendor', termsDays: 30 }]],
    createUser: [[{ username: 'sweep', role: 'owner', password: PW }, PW]],
  };
  for (const k of Object.keys(VALID)) assert.ok(names.includes(k), `${k} is no longer an action of the service`);
  const changed: string[] = [];
  for (const name of names) {
    if (EXEMPT.has(name)) continue;
    for (const args of [...JUNK, ...(VALID[name] ?? [])]) {
      const before = total();
      try { const r = svc.as(vic, () => (svc[name] as (...a: unknown[]) => unknown)(...args)); if (r instanceof Promise) await r.catch(() => undefined); } catch { /* refused or invalid: what we want */ }
      if (total() !== before) { changed.push(`${name}(${JSON.stringify(args)})`); break; }
    }
  }
  assert.deepEqual(changed, [], `a viewer changed data through: ${changed.join(', ')}`);
});
