// Talking to Microsoft for mail intake (PLAN.md 15.2, MI-1, MI-2, MI-41): device-code sign-in, token refresh, and reading which account signed in.
// This file only speaks to Microsoft's sign-in service. It never stores anything: the engine keeps tokens in the hub's protected store (secrets.ts).
// `fetch` is passed in so tests can stand in for Microsoft, and no test ever reaches the network.

/** The Application (client) ID of the Books app registration. It identifies the program, it is not a secret. */
export const MICROSOFT_CLIENT_ID = 'c15feff7-b5ac-4fa9-a77d-473777b9481f';
/** "common" accepts both work or school accounts and personal accounts (Outlook.com, Hotmail), MI-41. */
const AUTHORITY = 'https://login.microsoftonline.com/common/oauth2/v2.0';

export type MailAccess = 'read_only' | 'full';

/**
 * The permission asked of Microsoft for an access level, and nothing more (MI-2). A "read only" mailbox is never asked for a permission that can
 * change mail, so even a bug that tried to write would be refused by Microsoft. `openid email profile` only tells us which account signed in.
 */
export function scopesFor(access: MailAccess): string {
  const mail = access === 'full' ? 'https://graph.microsoft.com/Mail.ReadWrite' : 'https://graph.microsoft.com/Mail.Read';
  return `openid email profile offline_access ${mail}`;
}

export type DeviceCode = { deviceCode: string; userCode: string; verificationUri: string; expiresInSeconds: number; intervalSeconds: number };
export type Tokens = { accessToken: string; refreshToken: string; idToken: string | null; expiresAt: number; scope: string };
export type PollResult =
  | { status: 'pending' }
  | { status: 'slow_down' }
  | { status: 'declined' }
  | { status: 'expired' }
  | { status: 'done'; tokens: Tokens };
export type RefreshResult = { status: 'ok'; tokens: Tokens } | { status: 'rejected' } | { status: 'unreachable' };

/** Anything wrong with the sign-in service itself, in words that hold no address, code or token. */
export class MicrosoftError extends Error {
  kind: 'unreachable' | 'failed';
  constructor(kind: 'unreachable' | 'failed') {
    super(kind === 'unreachable' ? 'Microsoft could not be reached. Check the internet connection.' : 'Microsoft gave an answer this program could not use.');
    this.kind = kind;
  }
}

export type MicrosoftClient = {
  startDeviceCode(access: MailAccess): Promise<DeviceCode>;
  pollDeviceCode(deviceCode: string, access: MailAccess): Promise<PollResult>;
  refresh(refreshToken: string, access: MailAccess): Promise<RefreshResult>;
};

const REQUEST_MS = 20_000;
const MAX_BODY = 200_000;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

async function post(fetchFn: typeof fetch, path: string, form: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }> {
  let res: Response;
  try {
    res = await fetchFn(AUTHORITY + path, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(REQUEST_MS),
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams(form).toString(),
    });
  } catch { throw new MicrosoftError('unreachable'); } // the error text of a failed request can hold the address; it is dropped on purpose
  const chunks: Buffer[] = []; let size = 0;
  try {
    for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) { size += c.length; if (size > MAX_BODY) throw new MicrosoftError('failed'); chunks.push(Buffer.from(c)); }
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!isObj(parsed)) throw new MicrosoftError('failed');
    return { status: res.status, body: parsed };
  } catch (e) { throw e instanceof MicrosoftError ? e : new MicrosoftError('failed'); }
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

function readTokens(b: Record<string, unknown>, nowMs: number): Tokens | null {
  const accessToken = str(b.access_token); const refreshToken = str(b.refresh_token);
  if (!accessToken || !refreshToken) return null;
  return { accessToken, refreshToken, idToken: str(b.id_token) || null, expiresAt: nowMs + Math.max(60, num(b.expires_in)) * 1000, scope: str(b.scope) };
}

export function createMicrosoftClient(opts: { clientId?: string; fetch?: typeof fetch; now?: () => number } = {}): MicrosoftClient {
  const clientId = opts.clientId ?? MICROSOFT_CLIENT_ID;
  const fetchFn = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  return {
    async startDeviceCode(access) {
      const { status, body } = await post(fetchFn, '/devicecode', { client_id: clientId, scope: scopesFor(access) });
      const deviceCode = str(body.device_code); const userCode = str(body.user_code); const verificationUri = str(body.verification_uri);
      if (status !== 200 || !deviceCode || !userCode || !/^https:\/\/[a-z0-9.-]+\.(microsoft|live)\.com\//.test(verificationUri)) throw new MicrosoftError('failed');
      return { deviceCode, userCode, verificationUri, expiresInSeconds: Math.min(1800, Math.max(60, num(body.expires_in) || 900)), intervalSeconds: Math.min(30, Math.max(3, num(body.interval) || 5)) };
    },
    async pollDeviceCode(deviceCode, access) {
      const { status, body } = await post(fetchFn, '/token', { client_id: clientId, grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode, scope: scopesFor(access) });
      if (status === 200) {
        const tokens = readTokens(body, now());
        if (!tokens) throw new MicrosoftError('failed');
        return { status: 'done', tokens };
      }
      switch (str(body.error)) {
        case 'authorization_pending': return { status: 'pending' };
        case 'slow_down': return { status: 'slow_down' };
        case 'authorization_declined': case 'access_denied': return { status: 'declined' };
        case 'expired_token': case 'code_expired': return { status: 'expired' };
        default: throw new MicrosoftError('failed');
      }
    },
    async refresh(refreshToken, access) {
      let r: { status: number; body: Record<string, unknown> };
      try { r = await post(fetchFn, '/token', { client_id: clientId, grant_type: 'refresh_token', refresh_token: refreshToken, scope: scopesFor(access) }); }
      catch (e) { if (e instanceof MicrosoftError && e.kind === 'unreachable') return { status: 'unreachable' }; throw e; }
      if (r.status === 200) {
        const tokens = readTokens(r.body, now());
        return tokens ? { status: 'ok', tokens } : { status: 'rejected' };
      }
      // Only an answer that says the sign-in itself is no longer good means "sign in again". A busy or broken service is not that.
      if (['invalid_grant', 'interaction_required', 'consent_required', 'unauthorized_client'].includes(str(r.body.error))) return { status: 'rejected' };
      return { status: 'unreachable' };
    },
  };
}

/**
 * The account an id token names. The token came straight from Microsoft over TLS in answer to the sign-in, so it is read, not re-verified.
 * Returns the lower-case address, or null when the token names none that Books can store.
 */
export function accountAddress(idToken: string | null): { address: string; name: string } | null {
  if (!idToken) return null;
  const part = idToken.split('.')[1];
  if (!part) return null;
  let claims: unknown;
  try { claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')); } catch { return null; }
  if (!isObj(claims)) return null;
  const address = (str(claims.email) || str(claims.preferred_username)).trim().toLowerCase();
  if (address.length < 3 || address.length > 254 || !/^[a-z0-9._+-]+@[a-z0-9.-]+$/.test(address)) return null;
  return { address, name: str(claims.name).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 120) };
}
