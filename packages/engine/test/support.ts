import type { Service } from '../src/service.ts';

/**
 * Gets a fresh company ready for more than one person: the first user sets their own password and automatic sign-in is turned off,
 * which is what the engine now requires before anyone else can be added. Safe to call again.
 */
/** The owner's password that secureOwner sets; actions that ask for it again (step-up) are given this. */
export const OWNER_PW = 'the first passphrase of all';
export function secureOwner(svc: Service, password = OWNER_PW): void {
  const me = svc.listUsers().find((u) => u.id === 'user-owner');
  if (me && !me.hasPassword) svc.setPassword(me.id, { newPassword: password });
  if (svc.listUsers().some((u) => u.autoSignIn)) svc.setAutoSignIn(null);
}
