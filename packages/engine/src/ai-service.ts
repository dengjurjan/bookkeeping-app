// Which AI the company uses, and the keys for the outside ones. The CHOICE (and who agreed to what, and when) lives in the company file; the
// KEYS live outside it, on this computer only (secrets.ts), so opening the same company file on another computer finds the choice but not
// the key, and nothing is sent from there until someone connects the service on that computer too.
import type { Db } from './db.ts';
import { ApiError } from './errors.ts';
import type { SecretStore } from './secrets.ts';
import { CloudError, failureText, curateModels, isCloudProvider, listModels, PROVIDER_INFO, type CloudProvider } from './ai-cloud.ts';
import { cheapestOf, PRICES_AS_OF, priceList } from './ai-prices.ts';
import { appleReady, type AiRoute } from './ai-suggest.ts';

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
  const settingsRow = () => db.prepare('SELECT apple_intelligence, ai_remote, ai_model, ai_max_lines FROM company_settings WHERE id = 1').get() as Row;
  const consentOf = (p: CloudProvider) => db.prepare('SELECT at, by_user FROM ai_consents WHERE provider = ?').get(p) as Row | undefined;
  type Allowed = { enabled: boolean; sendBankLines: boolean; anonymize: boolean; sendDocuments: boolean; sendMail: boolean };
  /** What a service may do. A service never configured has the starting values: on, may be sent bank lines, text cleaned first. */
  const allowedOf = (p: CloudProvider): Allowed => {
    const r = db.prepare('SELECT enabled, send_bank_lines, anonymize, send_documents, send_mail FROM ai_service_settings WHERE provider = ?').get(p) as Row | undefined;
    return r ? { enabled: Number(r.enabled) === 1, sendBankLines: Number(r.send_bank_lines) === 1, anonymize: Number(r.anonymize) === 1, sendDocuments: Number(r.send_documents) === 1, sendMail: Number(r.send_mail) === 1 } : { enabled: true, sendBankLines: true, anonymize: true, sendDocuments: false, sendMail: false };
  };
  const needStore = () => { if (!secrets) throw new ApiError(409, 'no_key_store', 'This program cannot keep keys on this computer.'); return secrets; };

  /** What is connected on THIS computer. Never the key itself: only whether there is one and its last four characters, so a person can tell which one it is. */
  function status() {
    requirePerm('settings.manage');
    const st = settingsRow();
    const one = (p: CloudProvider) => {
      const key = secrets?.get(secretName(p)) ?? null;
      const c = consentOf(p);
      return { provider: p, label: PROVIDER_INFO[p].label, keyUrl: PROVIDER_INFO[p].keyUrl, termsUrl: PROVIDER_INFO[p].termsUrl, pricingUrl: PROVIDER_INFO[p].pricingUrl, connected: !!key, ...allowedOf(p), keyEnding: key ? last4(key) : null, consentAt: (c?.at ?? null) as string | null, consentBy: (c?.by_user ?? null) as string | null };
    };
    const apple = appleReady();
    return { apple: Number(st.apple_intelligence) === 1, appleAvailable: apple.available, appleReason: apple.reason, selected: st.ai_remote as AiRemote, model: st.ai_model as string, storage: secrets ? secrets.protection() : 'none', providers: [one('anthropic'), one('openai')] };
  }

  /** The key shape check shared by verify and connect. */
  const cleanKey = (v: { apiKey?: unknown }) => {
    const key = typeof v.apiKey === 'string' ? v.apiKey.trim() : '';
    if (key.length < 20 || key.length > 400 || /[\s\u0000-\u001f]/.test(key)) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'apiKey', message: 'Paste the whole key, with no spaces.' }]);
    return key;
  };
  const askService = async (p: CloudProvider, key: string) => {
    try { return curateModels(p, await listModels(p, key)); }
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
        db.prepare('INSERT OR IGNORE INTO ai_service_settings(provider, updated_at) VALUES (?, ?)').run(p, ctx.now());
        ctx.log('ai_service', p, 'connected', { provider: p, consent: true });
      });
      store.set(secretName(p), key);
      return { models, keyEnding: last4(key) };
    });
  }

  /**
   * This company's agreement to use a key already kept on this computer. The key is per computer and the agreement is per company file, so a
   * second company finds the service connected but with nobody's agreement; this records it without the key being typed again.
   */
  function agree(name: unknown, input: unknown) {
    requirePerm('settings.manage');
    const p = provider(name);
    if (((input ?? {}) as { consent?: unknown }).consent !== true) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'consent', message: `Confirm that you agree to send bank line descriptions to ${PROVIDER_INFO[p].label}.` }]);
    if (!secrets?.get(secretName(p))) throw new ApiError(409, 'ai_not_connected', `${PROVIDER_INFO[p].label} is not connected on this computer. Connect it first.`);
    const who = ctx.actor();
    tx(() => {
      db.prepare('INSERT INTO ai_consents(provider, at, by_user) VALUES (?, ?, ?) ON CONFLICT(provider) DO UPDATE SET at = excluded.at, by_user = excluded.by_user').run(p, ctx.now(), who);
      db.prepare('INSERT OR IGNORE INTO ai_service_settings(provider, updated_at) VALUES (?, ?)').run(p, ctx.now());
      ctx.log('ai_service', p, 'agreed', { provider: p, consent: true });
    });
    return { agreed: true };
  }

  /** The models the connected key can use, fetched fresh. */
  async function models(name: unknown) {
    requirePerm('settings.manage');
    const p = provider(name);
    const key = secrets?.get(secretName(p)) ?? null;
    if (!key) throw new ApiError(409, 'ai_not_connected', `${PROVIDER_INFO[p].label} is not connected on this computer.`);
    try {
      const st = settingsRow();
      const models = curateModels(p, await listModels(p, key), st.ai_remote === p ? (st.ai_model as string) : '');
      return { models, prices: priceList(p, models), pricesAsOf: PRICES_AS_OF, cheapest: cheapestOf(p, models) };
    }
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
      db.prepare('DELETE FROM ai_service_settings WHERE provider = ?').run(p);
      ctx.log('ai_service', p, 'disconnected', { provider: p, switchedOff: wasSelected });
    });
    secrets?.delete(secretName(p));
    return { ok: true as const, switchedOff: wasSelected };
  }

  /**
   * Changes what one connected service may do. Switching it off, or taking away bank lines, while it is the one in use first puts the company
   * back to plain rules (in the same step), so the in-use service is never one that is not allowed. Each change is in the audit trail.
   */
  function setAllowed(name: unknown, input: unknown) {
    requirePerm('settings.manage');
    const p = provider(name);
    if (!secrets?.has(secretName(p)) || !consentOf(p)) throw new ApiError(409, 'ai_not_connected', `${PROVIDER_INFO[p].label} is not connected on this computer.`);
    const v = (input ?? {}) as Record<string, unknown>;
    const now = allowedOf(p);
    const next: Allowed = { ...now };
    for (const k of ['enabled', 'sendBankLines', 'anonymize', 'sendDocuments', 'sendMail'] as const) {
      if (v[k] === undefined) continue;
      if (typeof v[k] !== 'boolean') throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: k, message: 'Must be on or off.' }]);
      next[k] = v[k] as boolean;
    }
    const changed = (Object.keys(next) as (keyof Allowed)[]).filter((k) => next[k] !== now[k]);
    const switchedOff = settingsRow().ai_remote === p && (!next.enabled || !next.sendBankLines);
    tx(() => {
      if (switchedOff) db.prepare("UPDATE company_settings SET ai_remote = 'none', ai_model = '', updated_at = ? WHERE id = 1").run(ctx.now());
      db.prepare('INSERT INTO ai_service_settings(provider, enabled, send_bank_lines, anonymize, send_documents, send_mail, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(provider) DO UPDATE SET enabled = excluded.enabled, send_bank_lines = excluded.send_bank_lines, anonymize = excluded.anonymize, send_documents = excluded.send_documents, send_mail = excluded.send_mail, updated_at = excluded.updated_at')
        .run(p, next.enabled ? 1 : 0, next.sendBankLines ? 1 : 0, next.anonymize ? 1 : 0, next.sendDocuments ? 1 : 0, next.sendMail ? 1 : 0, ctx.now());
      if (changed.length) ctx.log('ai_service', p, 'settings_changed', { provider: p, changed: Object.fromEntries(changed.map((k) => [k, next[k]])), switchedOff });
    });
    return { ...next, switchedOff };
  }

  /** The engine-side checks for choosing a service (the database repeats the agreement and model checks as triggers). */
  function checkChoice(choice: AiRemote, model: string) {
    if (!isCloudProvider(choice)) return;
    const issue = (path: string, message: string) => new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path, message }]);
    if (!secrets?.has(secretName(choice)) || !secrets.get(secretName(choice))) throw new ApiError(409, 'ai_not_connected', `${PROVIDER_INFO[choice].label} is not connected on this computer. Connect it first.`);
    if (!consentOf(choice)) throw new ApiError(409, 'ai_consent_required', `Agree to send bank line descriptions to ${PROVIDER_INFO[choice].label} when you connect it.`);
    if (!model) throw issue('aiModel', 'Choose a model.');
    const a = allowedOf(choice);
    if (!a.enabled) throw new ApiError(409, 'ai_switched_off', `${PROVIDER_INFO[choice].label} is switched off in its settings. Switch it on first.`);
    if (!a.sendBankLines) throw new ApiError(409, 'ai_switched_off', `${PROVIDER_INFO[choice].label} is not allowed to be sent bank lines in its settings. Allow that first.`);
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
    const a = allowedOf(choice);
    if (!a.enabled) return { kind: 'unavailable', provider: choice, reason: `${PROVIDER_INFO[choice].label} is switched off in its settings.` };
    if (!a.sendBankLines) return { kind: 'unavailable', provider: choice, reason: `${PROVIDER_INFO[choice].label} is not allowed to be sent bank lines in its settings.` };
    return { kind: 'cloud', provider: choice, model, apiKey: key, maxLines: Number(st.ai_max_lines), anonymize: a.anonymize };
  }

  /** Bills and statements are read by Apple's on-device model (if its switch is on) or by plain rules only: an outside service is used for bank suggestions. */
  const appleAllowed = () => Number(settingsRow().apple_intelligence) === 1;

  /**
   * Whether an outside service may be asked to read ONE DOCUMENT right now (MI-28): the service chosen in Settings, AI, connected, agreed to, switched on and
   * allowed documents. Documents carry names, addresses and amounts, so this is its own switch, off until the owner turns it on.
   */
  function documentRoute(): { ok: true; provider: CloudProvider; label: string; model: string; apiKey: string } | { ok: false; reason: string } {
    const st = settingsRow();
    const choice = st.ai_remote as AiRemote;
    if (choice === 'none') return { ok: false, reason: 'No outside AI service is chosen. The owner can connect one in Settings, AI.' };
    const label = PROVIDER_INFO[choice].label;
    const key = secrets?.get(secretName(choice)) ?? null;
    if (!key || !consentOf(choice)) return { ok: false, reason: `${label} is not connected on this computer.` };
    if (!st.ai_model) return { ok: false, reason: 'No model is chosen in Settings, AI.' };
    const a = allowedOf(choice);
    if (!a.enabled) return { ok: false, reason: `${label} is switched off in its settings.` };
    if (!a.sendDocuments) return { ok: false, reason: `${label} is not allowed to be sent documents. The owner can allow it in Settings, AI.` };
    return { ok: true, provider: choice, label, model: st.ai_model as string, apiKey: key };
  }

  /**
   * Whether an outside service may be given a mailbox's sender, subject and preview to propose a cleanup (MI-63): the service chosen in Settings, AI, connected,
   * agreed to, switched on and allowed mail for cleanup. Off until the owner turns it on.
   */
  function cleanupRoute(): { ok: true; provider: CloudProvider; label: string; model: string; apiKey: string } | { ok: false; reason: string } {
    const st = settingsRow();
    const choice = st.ai_remote as AiRemote;
    if (choice === 'none') return { ok: false, reason: 'No outside AI service is chosen. The owner can connect one in Settings, AI.' };
    const label = PROVIDER_INFO[choice].label;
    const key = secrets?.get(secretName(choice)) ?? null;
    if (!key || !consentOf(choice)) return { ok: false, reason: `${label} is not connected on this computer.` };
    if (!st.ai_model) return { ok: false, reason: 'No model is chosen in Settings, AI.' };
    const a = allowedOf(choice);
    if (!a.enabled) return { ok: false, reason: `${label} is switched off in its settings.` };
    if (!a.sendMail) return { ok: false, reason: `${label} is not allowed to be sent mail for cleanup. The owner can allow it in Settings, AI.` };
    return { ok: true, provider: choice, label, model: st.ai_model as string, apiKey: key };
  }

  return { status, verify, connect, agree, models, disconnect, setAllowed, checkChoice, route, appleAllowed, documentRoute, cleanupRoute };
}
export type Ai = ReturnType<typeof createAi>;
