// Launch at login (MI-109): the installed desktop program may start when this computer's person signs in to the computer. It is a setting of THIS computer, not of a
// company file, and the operating system holds it; the shell (packages/desktop) is the only thing that changes it, and only when asked here. Off by default: nothing is
// ever switched unless an owner asks. Owner only (the settings right). Every change is written to the audit trail of the open company.
import type { ZodType } from 'zod';
import { ApiError } from './errors.ts';
import { launchAtLoginInput } from '../../shared/src/schemas.ts';

const refuse = (status: number, code: string, message: string) => new ApiError(status, code, message);

/** What the desktop shell offers: whether this computer can do it (an installed program on a Mac or a Windows computer), what it is now, and the one way to change it. */
export type LoginItem = { supported: boolean; get: () => boolean; set: (on: boolean) => void };

export type LoginItemCtx = {
  validate: <T>(schema: ZodType<T>, input: unknown) => T;
  log: (table: string, recordId: string, action: string, detail: unknown) => void;
  requirePerm: (p: 'settings.manage') => void;
  tx: <T>(fn: () => T) => T;
};

export function createLoginItemSetting(ctx: LoginItemCtx) {
  const state = (item: LoginItem | null) => { const supported = !!item?.supported; return { supported, enabled: supported ? item!.get() === true : false }; };
  /** Reads it (no input) or changes it (input { enabled }). A request for what is already so changes nothing and leaves no record. */
  function launchAtLogin(item: LoginItem | null, input?: unknown) {
    ctx.requirePerm('settings.manage');
    if (input === undefined) return state(item);
    const { enabled } = ctx.validate(launchAtLoginInput as ZodType<{ enabled: boolean }>, input);
    if (!item?.supported) throw refuse(409, 'not_supported', 'Starting when you sign in to the computer is a setting of the installed program, on a Mac or a Windows computer.');
    if (item.get() === enabled) return state(item);
    item.set(enabled);                               // if the system refuses, this throws and nothing below happens
    ctx.tx(() => ctx.log('app', 'launch-at-login', 'launch_at_login_set', { enabled }));
    return state(item);
  }
  return { launchAtLogin };
}
