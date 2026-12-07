// Which AI the company uses, and the keys for the outside ones. The CHOICE (and who agreed to what, and when) lives in the company file; the
// KEYS live outside it, on this computer only (secrets.ts), so opening the same company file on another computer finds the choice but not
// the key, and nothing is sent from there until someone connects the service on that computer too.
import type { Db } from './db.ts';
import { ApiError } from './errors.ts';
import type { SecretStore } from './secrets.ts';
import { CloudError, failureText, isCloudProvider, listModels, PROVIDER_INFO, type CloudProvider } from './ai-cloud.ts';
import type { AiRoute } from './ai-suggest.ts';

type Row = Record<string, any>;
/** The outside service in use for bank suggestions, if any. Apple Intelligence is a separate on/off setting. */
export type AiRemote = 'none' | CloudProvider;
export const secretName = (p: CloudProvider) => `ai.${p}`;
const last4 = (k: string) => k.slice(-4);

export type AiCtx = {
  db: Db;
  tx: <T>(fn: () => T) => T;
  requirePerm: (p: 'settings.manage') => void;
  log: (table: string, recordId: string, action: string, detail: unknown) => void;
  actor: () => string;
  /** Runs something as a given person: work that continues after a network wait has to carry its person with it. */
  as: <T>(userId: string, fn: () => T) => T;
  now: () => string;
  secrets: SecretStore | null;
};

export function createAi(ctx: AiCtx) {
  const { db, tx, requirePerm, secrets } = ctx;
  const provider = (v: unknown): CloudProvider => {
    if (!isCloudProvider(v)) throw new ApiError(404, 'not_found', 'That AI service is not known.');
    return v;
  };
  const settingsRow = () => db.prepare('SELECT apple_intelligence, ai_remote, ai_model FROM company_settings WHERE id = 1').get() as Row;
  const consentOf = (p: CloudProvider) => db.prepare('SELECT at, by_user FROM ai_consents WHERE provider = ?').get(p) as Row | undefined;
  const needStore = () => { if (!secrets) throw new ApiError(409, 'no_key_store', 'This program cannot keep keys on this computer.'); return secrets; };

  /** What is connected on THIS computer. Never the key itself: only whether there is one and its last four characters, so a person can tell which one it is. */
  function status() {
    requirePerm('settings.manage');
    const st = settingsRow();
    const one = (p: CloudProvider) => {
      const key = secrets?.get(secretName(p)) ?? null;
      const c = consentOf(p);
      return { provider: p, label: PROVIDER_INFO[p].label, keyUrl: PROVIDER_INFO[p].keyUrl, termsUrl: PROVIDER_INFO[p].termsUrl, connected: !!key, keyEnding: key ? last4(key) : null, consentAt: (c?.at ?? null) as string | null, consentBy: (c?.by_user ?? null) as string | null };
    };
    return { apple: Number(st.apple_intelligence) === 1, selected: st.ai_remote as AiRemote, model: st.ai_model as string, storage: secrets ? secrets.protection() : 'none', providers: [one('anthropic'), one('openai')] };
  }

  /** The key shape check shared by verify and connect. */
  const cleanKey = (v: { apiKey?: unknown }) => {
    const key = typeof v.apiKey === 'string' ? v.apiKey.trim() : '';
    if (key.length < 20 || key.length > 400 || /[\s\u0000-\u001f]/.test(key)) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'apiKey', message: 'Paste the whole key, with no spaces.' }]);
    return key;
  };
  const askService = async (p: CloudProvider, key: string) => {
    try { return await listModels(p, key); }
    catch (e) { const kind = e instanceof CloudError ? e.kind : 'failed'; throw new ApiError(kind === 'rejected' ? 422 : 502, kind === 'rejected' ? 'key_rejected' : 'ai_unreachable', failureText[kind], kind === 'rejected' ? [{ path: 'apiKey', message: failureText[kind] }] : []); }
  };

  /** Proves a key works with a harmless request and keeps NOTHING: no key, no agreement, no setting. Saving is a separate step (connect). */
  async function verify(name: unknown, input: unknown) {
    requirePerm('settings.manage');
    const p = provider(name);
    const key = cleanKey((input ?? {}) as { apiKey?: unknown });
    const models = await askService(p, key);
    return { ok: true as const, models, keyEnding: last4(key) };
  }

  /**
   * Connects a service on this computer: the key is proven with a harmless request (listing the models it may use), and only then kept.
   * The person's agreement to send text to that service is recorded here, with who and when, and the audit trail notes it (never the key).
   */
  async function connect(name: unknown, input: unknown) {
    requirePerm('settings.manage');
    const p = provider(name);
    const store = needStore();
    const v = (input ?? {}) as { apiKey?: unknown; consent?: unknown };
    const bad = (path: string, message: string) => new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path, message }]);
    if (v.consent !== true) throw bad('consent', `Confirm that you agree to send bank line descriptions to ${PROVIDER_INFO[p].label}.`);
    const key = cleanKey(v);
    const who = ctx.actor();
    const models = await askService(p, key);
    // The wait above ended the request's own sign-in context: finish as the same person, and only if they may still do it.
    return ctx.as(who, () => {
      requirePerm('settings.manage');
      tx(() => {
        db.prepare('INSERT INTO ai_consents(provider, at, by_user) VALUES (?, ?, ?) ON CONFLICT(provider) DO UPDATE SET at = excluded.at, by_user = excluded.by_user').run(p, ctx.now(), who);
        ctx.log('ai_service', p, 'connected', { provider: p, consent: true });
      });
      store.set(secretName(p), key);
      return { models, keyEnding: last4(key) };
    });
  }

  /** The models the connected key can use, fetched fresh. */
  async function models(name: unknown) {
    requirePerm('settings.manage');
    const p = provider(name);
    const key = secrets?.get(secretName(p)) ?? null;
    if (!key) throw new ApiError(409, 'ai_not_connected', `${PROVIDER_INFO[p].label} is not connected on this computer.`);
    try { return { models: await listModels(p, key) }; }
    catch (e) { const kind = e instanceof CloudError ? e.kind : 'failed'; throw new ApiError(kind === 'rejected' ? 409 : 502, kind === 'rejected' ? 'key_rejected' : 'ai_unreachable', failureText[kind]); }
  }

  /** Forgets the key on this computer and withdraws the agreement. If that service was the one in use, the company goes back to plain rules first. */
  function disconnect(name: unknown) {
    requirePerm('settings.manage');
    const p = provider(name);
    const wasSelected = settingsRow().ai_remote === p;
    tx(() => {
      if (wasSelected) db.prepare("UPDATE company_settings SET ai_remote = 'none', ai_model = '', updated_at = ? WHERE id = 1").run(ctx.now());
      db.prepare('DELETE FROM ai_consents WHERE provider = ?').run(p);
      ctx.log('ai_service', p, 'disconnected', { provider: p, switchedOff: wasSelected });
    });
    secrets?.delete(secretName(p));
    return { ok: true as const, switchedOff: wasSelected };
  }

  /** The engine-side checks for choosing a service (the database repeats the agreement and model checks as triggers). */
  function checkChoice(choice: AiRemote, model: string) {
    if (!isCloudProvider(choice)) return;
    const issue = (path: string, message: string) => new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path, message }]);
    if (!secrets?.has(secretName(choice)) || !secrets.get(secretName(choice))) throw new ApiError(409, 'ai_not_connected', `${PROVIDER_INFO[choice].label} is not connected on this computer. Connect it first.`);
    if (!consentOf(choice)) throw new ApiError(409, 'ai_consent_required', `Agree to send bank line descriptions to ${PROVIDER_INFO[choice].label} when you connect it.`);
    if (!model) throw issue('aiModel', 'Choose a model.');
  }

  /**
   * Who may be asked about bank lines right now. Read again at every search, so a change of choice or a disconnect takes effect at once.
   * An outside service, when one is in use, is the one asked (and only it: if it cannot be used here, the plain rules answer rather than a
   * different AI being used without anyone saying so). Otherwise Apple's on-device model, if its switch is on, otherwise nobody.
   */
  function route(): AiRoute {
    const st = settingsRow();
    const choice = st.ai_remote as AiRemote;
    if (choice === 'none') return Number(st.apple_intelligence) === 1 ? { kind: 'apple' } : { kind: 'off' };
    const key = secrets?.get(secretName(choice)) ?? null;
    if (!key) return { kind: 'unavailable', provider: choice, reason: `${PROVIDER_INFO[choice].label} is not connected on this computer. Connect it in Settings, AI.` };
    if (!consentOf(choice)) return { kind: 'unavailable', provider: choice, reason: `No one has agreed to send text to ${PROVIDER_INFO[choice].label}. Connect it again in Settings, AI.` };
    const model = st.ai_model as string;
    if (!model) return { kind: 'unavailable', provider: choice, reason: 'No model is chosen. Choose one in Settings, AI.' };
    return { kind: 'cloud', provider: choice, model, apiKey: key };
  }

  /** Bills and statements are read by Apple's on-device model (if its switch is on) or by plain rules only: an outside service is used for bank suggestions. */
  const appleAllowed = () => Number(settingsRow().apple_intelligence) === 1;

  return { status, verify, connect, models, disconnect, checkChoice, route, appleAllowed };
}
export type Ai = ReturnType<typeof createAi>;
