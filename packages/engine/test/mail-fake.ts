// A stand-in for Microsoft's sign-in service, and a secret store that lives in memory, so no mail test ever reaches the network or the real keychain.
import type { MicrosoftClient, PollResult, RefreshResult, MailAccess, Tokens } from '../src/mail-microsoft.ts';
import type { SecretStore } from '../src/secrets.ts';

export const idToken = (claims: Record<string, unknown>) => `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;

export function memorySecrets(): SecretStore & { all: () => Record<string, string> } {
  const m = new Map<string, string>();
  return { get: (n) => m.get(n) ?? null, set: (n, v) => { m.set(n, v); }, delete: (n) => { m.delete(n); }, has: (n) => m.has(n), protection: () => 'keychain', all: () => Object.fromEntries(m) };
}

export function fakeMicrosoft(clock: () => number = Date.now) {
  let n = 0;
  const f = {
    /** Which account the next sign-in is for. */
    account: { address: 'ap@example.com', name: 'AP Team' } as { address: string; name: string } | null,
    /** What the next poll answers, when it is not "done". */
    poll: 'done' as PollResult['status'],
    refreshAnswer: 'ok' as RefreshResult['status'],
    asked: [] as { what: string; access: MailAccess }[],
    startFails: false,
    expiresInSeconds: 900,
    intervalSeconds: 5,
    tokens(): Tokens {
      n += 1;
      return { accessToken: `ACCESS-${n}`, refreshToken: `REFRESH-${n}`, idToken: f.account ? idToken({ email: f.account.address, name: f.account.name }) : null, expiresAt: clock() + 3600_000, scope: '' };
    },
    client: null as unknown as MicrosoftClient,
  };
  f.client = {
    async startDeviceCode(access) {
      f.asked.push({ what: 'start', access });
      if (f.startFails) throw Object.assign(new Error('Microsoft could not be reached.'), { kind: 'unreachable' });
      n += 1;
      return { deviceCode: `DEVICECODE-${n}`, userCode: `USER${n}`, verificationUri: 'https://login.microsoft.com/device', expiresInSeconds: f.expiresInSeconds, intervalSeconds: f.intervalSeconds };
    },
    async pollDeviceCode(_code, access) {
      f.asked.push({ what: 'poll', access });
      return f.poll === 'done' ? { status: 'done', tokens: f.tokens() } : ({ status: f.poll } as PollResult);
    },
    async refresh(_token, access) {
      f.asked.push({ what: 'refresh', access });
      return f.refreshAnswer === 'ok' ? { status: 'ok', tokens: f.tokens() } : ({ status: f.refreshAnswer } as RefreshResult);
    },
  };
  return f;
}
