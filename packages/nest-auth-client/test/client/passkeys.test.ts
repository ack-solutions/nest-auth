/**
 * client.passkey — the two-step ceremonies against a real local HTTP server,
 * with the browser prompt replaced by the documented `create` / `get` hooks,
 * plus the WebAuthn JSON <-> ArrayBuffer conversion against a stubbed navigator.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import http from 'node:http';
import { AuthClient, MemoryStorage, createPasskeyCredential, getPasskeyCredential, isPasskeySupported } from '../../src';
import { makeValidJwt } from '../fixtures/jwt.fixtures';

let server: http.Server;
let baseUrl = '';
const seen: Array<{ method: string; url: string; body: any; auth?: string }> = [];
const tokens = () => ({ accessToken: makeValidJwt({ sub: 'u-1' }), refreshToken: makeValidJwt({ sub: 'u-1', type: 'refresh' }), isRequiresMfa: false });

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      seen.push({ method: req.method!, url: req.url!, body, auth: req.headers.authorization as string | undefined });
      res.setHeader('Content-Type', 'application/json');
      const url = req.url!;
      if (url.endsWith('/options')) return res.end(JSON.stringify({ challengeId: 'c-1', options: { challenge: 'Y2hhbGxlbmdl', rpId: 'test.local' } }));
      if (url === '/auth/passkey/login/verify') {
        if (body.response?.id !== 'cred-1') {
          res.statusCode = 401;
          return res.end(JSON.stringify({ code: 'PASSKEY_VERIFICATION_FAILED', message: 'no' }));
        }
        return res.end(JSON.stringify(tokens()));
      }
      if (url === '/auth/passkey/register/verify') {
        return res.end(JSON.stringify(body.acceptanceToken ? tokens() : { id: 'p-1', label: body.label ?? null, transports: [], backedUp: false }));
      }
      if (url === '/auth/passkeys') return res.end(JSON.stringify([{ id: 'p-1', label: 'MacBook' }]));
      if (req.method === 'DELETE') return res.end(JSON.stringify({ message: 'Passkey removed', revokedSessions: 1 }));
      return res.end(JSON.stringify({ id: 'p-1', label: body.label }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});
afterAll(async () => new Promise<void>((r) => server.close(() => r())));
afterEach(() => { seen.length = 0; });

const newClient = () => new AuthClient({ baseUrl, accessTokenType: 'header', storage: new MemoryStorage(), autoRefresh: false });

describe('client.passkey', () => {
  it('login: options, the prompt, verify — and the client is signed in', async () => {
    const client = newClient();
    await client.ready();
    let prompted: any;
    const res = await client.passkey.login({ tenantId: 't-1', get: async (options) => { prompted = options; return { id: 'cred-1' }; } });
    expect(prompted).toEqual({ challenge: 'Y2hhbGxlbmdl', rpId: 'test.local' });
    expect(await client.getAccessToken()).toBe(res.accessToken);
    expect(seen.map((r) => r.url)).toEqual(['/auth/passkey/login/options', '/auth/passkey/login/verify']);
    expect(seen[1].body).toEqual({ challengeId: 'c-1', response: { id: 'cred-1' }, tenantId: 't-1' });
  });

  it('a refused passkey throws the server code and stores nothing', async () => {
    const client = newClient();
    await client.ready();
    await expect(client.passkey.login({ get: async () => ({ id: 'other' }) })).rejects.toMatchObject({ code: 'PASSKEY_VERIFICATION_FAILED' });
    expect(await client.getAccessToken()).toBeFalsy();
  });

  it('register while signed in returns the passkey; with an acceptanceToken it signs in', async () => {
    const client = newClient();
    await client.ready();
    const joined = await client.passkey.register({ acceptanceToken: 'at-1', create: async () => ({ id: 'cred-1' }) });
    expect((joined as any).accessToken).toBeTruthy();
    expect(seen[0].body).toEqual({ acceptanceToken: 'at-1' });
    expect(seen[1].body).toEqual({ acceptanceToken: 'at-1', challengeId: 'c-1', response: { id: 'cred-1' } });

    seen.length = 0;
    const added = await client.passkey.register({ label: 'Phone', create: async () => ({ id: 'cred-2' }) });
    expect(added).toMatchObject({ id: 'p-1', label: 'Phone' });
    expect(seen.every((r) => r.auth?.startsWith('Bearer '))).toBe(true);

    expect((await client.passkey.list())[0].id).toBe('p-1');
    expect((await client.passkey.rename('p-1', 'Laptop')).label).toBe('Laptop');
    expect((await client.passkey.remove('p-1')).revokedSessions).toBe(1);
    expect(seen.slice(-2).map((r) => `${r.method} ${r.url}`)).toEqual(['PATCH /auth/passkeys/p-1', 'DELETE /auth/passkeys/p-1']);
  });
});

describe('WebAuthn JSON conversion', () => {
  const g = globalThis as any;
  const saved = { nav: Object.getOwnPropertyDescriptor(g, 'navigator'), pkc: g.PublicKeyCredential };
  afterEach(() => {
    if (saved.nav) Object.defineProperty(g, 'navigator', saved.nav); else delete g.navigator;
    g.PublicKeyCredential = saved.pkc;
  });
  const bytes = (...n: number[]) => new Uint8Array(n).buffer;

  it('is unsupported without navigator.credentials, and says so', async () => {
    Object.defineProperty(g, 'navigator', { value: {}, configurable: true });
    g.PublicKeyCredential = undefined;
    expect(isPasskeySupported()).toBe(false);
    await expect(getPasskeyCredential({ challenge: 'AA' })).rejects.toThrow(/not available/);
  });

  it('decodes the options to buffers and encodes the answer to base64url', async () => {
    let received: any;
    g.PublicKeyCredential = function () { /* marker */ };
    Object.defineProperty(g, 'navigator', {
      configurable: true,
      value: {
        credentials: {
          create: async (arg: any) => {
            received = arg.publicKey;
            return {
              id: 'abc', rawId: bytes(251, 255), type: 'public-key',
              response: { clientDataJSON: bytes(1, 2), attestationObject: bytes(3), getTransports: () => ['internal'] },
              getClientExtensionResults: () => ({}),
            };
          },
          get: async (arg: any) => {
            received = arg.publicKey;
            return {
              id: 'abc', rawId: bytes(251, 255), type: 'public-key',
              response: { clientDataJSON: bytes(1), authenticatorData: bytes(2), signature: bytes(3), userHandle: null },
              getClientExtensionResults: () => ({}),
            };
          },
        },
      },
    });
    expect(isPasskeySupported()).toBe(true);

    const created = await createPasskeyCredential({ challenge: '-_8', user: { id: 'AQI', name: 'a' }, excludeCredentials: [{ id: 'Aw', type: 'public-key' }] });
    expect(Array.from(new Uint8Array(received.challenge))).toEqual([251, 255]);
    expect(Array.from(new Uint8Array(received.user.id))).toEqual([1, 2]);
    expect(Array.from(new Uint8Array(received.excludeCredentials[0].id))).toEqual([3]);
    expect(created).toMatchObject({ id: 'abc', rawId: '-_8', response: { clientDataJSON: 'AQI', attestationObject: 'Aw', transports: ['internal'] } });

    const got = await getPasskeyCredential({ challenge: '-_8' });
    expect(got.response).toEqual({ clientDataJSON: 'AQ', authenticatorData: 'Ag', signature: 'Aw', userHandle: undefined });
  });
});
