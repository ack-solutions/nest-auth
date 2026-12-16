/**
 * `onVerificationRequired` — the client tells the app as soon as the server
 * says a contact must be verified (`registration.verification`): from login,
 * signup, getSessionUserData, and a request blocked with 403. Also: the
 * session-less verification calls pass `verificationToken` through.
 *
 * No mocks of the client: a real AuthClient over a real local HTTP server.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { AuthClient, MemoryStorage } from '../../src';
import type { IVerificationState } from '@ackplus/nest-auth-contracts';
import { makeValidJwt } from '../fixtures/jwt.fixtures';

const pending: IVerificationState = { required: true, policy: 'email', pending: ['email'], missing: [] };
let server: http.Server;
let baseUrl = '';
const bodies: Array<{ url: string; body: any; auth?: string }> = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      bodies.push({ url: req.url!, body, auth: req.headers.authorization as string | undefined });
      res.setHeader('Content-Type', 'application/json');
      const tokens = { accessToken: makeValidJwt({ sub: 'u-1' }), refreshToken: makeValidJwt({ sub: 'u-1', type: 'refresh' }), isRequiresMfa: false };
      switch (req.url) {
        case '/auth/login':
          res.end(JSON.stringify({ ...tokens, verification: pending }));
          return;
        case '/auth/signup':
          res.end(JSON.stringify({ message: 'created', accessToken: '', refreshToken: '', isRequiresMfa: false, verification: { ...pending, verificationToken: 'vt-1' } }));
          return;
        case '/auth/me':
          res.end(JSON.stringify({ id: 'u-1', email: 'a@b.c', permissions: [], verification: pending }));
          return;
        case '/protected':
          res.statusCode = 403;
          res.end(JSON.stringify({ code: 'EMAIL_NOT_VERIFIED', message: 'verify', verification: pending }));
          return;
        default:
          res.end(JSON.stringify({ message: 'ok' }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});
afterAll(async () => new Promise<void>((r) => server.close(() => r())));

function newClient() {
  return new AuthClient({ baseUrl, accessTokenType: 'header', storage: new MemoryStorage(), autoRefresh: false });
}

describe('AuthClient — verification state', () => {
  it('fires onVerificationRequired from login and getSessionUserData', async () => {
    const client = newClient();
    await client.ready();
    const seen: IVerificationState[] = [];
    client.onVerificationRequired((s) => seen.push(s));

    const res = await client.login({ providerName: 'email', credentials: { email: 'a@b.c', password: 'x' } });
    expect(res.verification).toEqual(pending);
    await client.getSessionUserData();
    expect(seen).toHaveLength(2);
    expect(seen[0]).toEqual(pending);
  });

  it('signup without a session returns the verificationToken, and the send/verify calls pass it through', async () => {
    const client = newClient();
    await client.ready();
    let fired = 0;
    client.onVerificationRequired(() => fired++);

    const res = await client.signup({ email: 'a@b.c', password: 'x' } as any);
    expect(fired).toBe(1);
    const vt = res.verification!.verificationToken!;
    await client.sendEmailVerification({ verificationToken: vt });
    await client.verifyEmail({ code: '123456', verificationToken: vt });
    expect(bodies.find((b) => b.url === '/auth/send-email-verification')!.body).toEqual({ verificationToken: 'vt-1' });
    expect(bodies.find((b) => b.url === '/auth/verify-email')!.body).toEqual({ code: '123456', verificationToken: 'vt-1' });
  });

  it('a 403 that carries the verification state fires it too', async () => {
    const client = newClient();
    await client.ready();
    let state: IVerificationState | undefined;
    client.onVerificationRequired((s) => (state = s));
    await expect((client as any).request('GET', '/protected', undefined).then((r: any) => {
      if (!r.ok) throw (client as any).handleError(r);
    })).rejects.toMatchObject({ code: 'EMAIL_NOT_VERIFIED' });
    expect(state).toEqual(pending);
  });

  it('a met policy fires nothing', async () => {
    const client = newClient();
    await client.ready();
    let fired = 0;
    client.onVerificationRequired(() => fired++);
    (client as any).noteVerification({ ...pending, required: false });
    expect(fired).toBe(0);
  });
});
