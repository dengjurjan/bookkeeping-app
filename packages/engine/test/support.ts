import type { Service } from '../src/service.ts';

/**
 * Gets a fresh company ready for more than one person: the first user sets their own password and automatic sign-in is turned off,
 * which is what the engine now requires before anyone else can be added. Safe to call again.
 */
export function secureOwner(svc: Service, password = 'the first passphrase of all'): void {
  const me = svc.listUsers().find((u) => u.id === 'user-owner');
  if (me && !me.hasPassword) svc.setPassword(me.id, { newPassword: password });
  if (svc.listUsers().some((u) => u.autoSignIn)) svc.setAutoSignIn(null);
}
