/**
 * Regression tests for GitHub issues #37, #43, #47 and #49 (client side).
 *
 * NO MOCKS of the client: real AuthClient instances over a real local HTTP
 * server that rotates refresh tokens and treats a replaced one as stolen, the
 * way the backend does.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import { AuthClient, MemoryStorage, attachToAxios } from '../../src';
import { makeValidJwt } from '../fixtures/jwt.fixtures';

let server: http.Server;
let baseUrl = '';
let live: string | null = null;       // the one refresh token the server accepts
let counter = 0;
let sessionEnded = false;              // reuse of a replaced token ended the session
const seen: Array<{ url: string; body: any; auth?: string }> = [];

const pair = () => {
  counter += 1;
  live = makeValidJwt({ sub: 'u-1', type: 'refresh', n: counter });
  return { accessToken: makeValidJwt({ sub: 'u-1', n: counter }), refreshToken: live, isRequiresMfa: false };
};

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      seen.push({ url: req.url!, body, auth: req.headers.authorization as string | undefined });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/auth/login') return res.end(JSON.stringify(pair()));
      if (req.url === '/auth/refresh-token') {
        if (sessionEnded || body.refreshToken !== live) {
          sessionEnded = true; // a replaced token: the server takes it for stolen
          res.statusCode = 401;
          return res.end(JSON.stringify({ code: 'REFRESH_TOKEN_REUSE_DETECTED', message: 'reuse' }));
        }
        return res.end(JSON.stringify(pair()));
      }
      if (req.url === '/auth/logout') return res.end(JSON.stringify({ message: 'Logged out successfully', sessionEnded: body.refreshToken === live }));
      res.end(JSON.stringify({ message: 'ok' }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});
afterAll(async () => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => { seen.length = 0; live = null; sessionEnded = false; });

const tab = (storage: MemoryStorage) => new AuthClient({ baseUrl, accessTokenType: 'header', storage, autoRefresh: false });

describe('#37 two tabs sharing one storage', () => {
  it('a tab left idle through several renewals uses the newest refresh token, and nobody is signed out', async () => {
    const shared = new MemoryStorage(); // what localStorage is to two tabs
    const tabA = tab(shared);
    await tabA.ready();
    await tabA.login({ providerName: 'email', credentials: { email: 'a@b.c', password: 'x' } } as any);

    const tabB = tab(shared); // opens now: copies the tokens into its own memory
    await tabB.ready();
    const bStarted = await tabB.getAccessToken();

    // Tab A renews twice while tab B sits idle.
    await tabA.refresh();
    await tabA.refresh();

    // Tab B now needs a token. It must not send the one it started with.
    seen.length = 0;
    await expect(tabB.refresh()).resolves.toBeTruthy();
    expect(sessionEnded, 'the server saw a replaced refresh token').toBe(false);
    // It took the tokens the other tab had already stored: no request needed.
    expect(seen.filter((r) => r.url === '/auth/refresh-token')).toHaveLength(0);
    expect(await tabB.getAccessToken()).not.toBe(bStarted);
    expect(await tabB.getAccessToken()).toBe(await tabA.getAccessToken());

    // Both tabs keep working afterwards.
    await expect(tabA.refresh()).resolves.toBeTruthy();
    await expect(tabB.refresh()).resolves.toBeTruthy();
    expect(sessionEnded).toBe(false);
  });

  it('a tab whose tokens another tab cleared has nothing to renew with', async () => {
    const shared = new MemoryStorage();
    const tabA = tab(shared);
    await tabA.ready();
    await tabA.login({ providerName: 'email', credentials: { email: 'a@b.c', password: 'x' } } as any);
    const tabB = tab(shared);
    await tabB.ready();
    await tabA.logout();
    seen.length = 0;
    await expect(tabB.refresh()).rejects.toMatchObject({ kind: 'rejected' });
    expect(seen.some((r) => r.url === '/auth/refresh-token')).toBe(false);
  });
});

describe('#47 logout tells the server which session to end', () => {
  it('sends the refresh token, so an expired access token still ends the session', async () => {
    const client = tab(new MemoryStorage());
    await client.ready();
    await client.login({ providerName: 'email', credentials: { email: 'a@b.c', password: 'x' } } as any);
    const refresh = live;
    await client.logout();
    const call = seen.find((r) => r.url === '/auth/logout')!;
    expect(call.body).toEqual({ refreshToken: refresh });
    expect(await client.getAccessToken()).toBeFalsy();
  });
});

describe('#49 no stored session', () => {
  it('verifySession() answers { valid: false } without a request, even with no server', async () => {
    const offline = new AuthClient({ baseUrl: 'http://127.0.0.1:9', accessTokenType: 'header', storage: new MemoryStorage(), autoRefresh: false, timeout: 500 } as any);
    await offline.ready();
    await expect(offline.verifySession()).resolves.toEqual({ valid: false });
  });

  it('with a stored session and no server it stays indeterminate (never "signed out")', async () => {
    const storage = new MemoryStorage();
    const online = tab(storage);
    await online.ready();
    await online.login({ providerName: 'email', credentials: { email: 'a@b.c', password: 'x' } } as any);
    const offline = new AuthClient({ baseUrl: 'http://127.0.0.1:9', accessTokenType: 'header', storage, autoRefresh: false, timeout: 500 } as any);
    await offline.ready();
    await expect(offline.verifySession()).rejects.toBeTruthy();
    expect(await offline.getAccessToken()).toBeTruthy();
  });
});

describe('#43 attachToAxios keeps the headers object it was given', () => {
  /** What axios 1.x passes: an object with methods, not a plain record. */
  class FakeAxiosHeaders {
    private map = new Map<string, string>();
    set(name: string, value: string) { this.map.set(name.toLowerCase(), value); return this; }
    get(name: string) { return this.map.get(name.toLowerCase()); }
    has(name: string) { return this.map.has(name.toLowerCase()); }
  }
  const instance = () => {
    const handlers: Array<(config: any) => any> = [];
    return {
      handlers,
      interceptors: {
        request: { use: (fn: any) => handlers.push(fn) - 1, eject: () => undefined },
        response: { use: () => 0, eject: () => undefined },
      },
      request: async (config: any) => config,
    };
  };

  it('a later interceptor can call config.headers.has() and sees the auth header', async () => {
    const client = tab(new MemoryStorage());
    await client.ready();
    await client.login({ providerName: 'email', credentials: { email: 'a@b.c', password: 'x' } } as any);
    const axios = instance();
    attachToAxios(client, axios as any);

    const headers = new FakeAxiosHeaders().set('X-App', '1');
    const config = await axios.handlers[0]({ url: '/api/things', headers });
    expect(config.headers).toBe(headers); // the same object, methods intact
    expect(config.headers.has('Authorization')).toBe(true);
    expect(config.headers.get('Authorization')).toBe(`Bearer ${await client.getAccessToken()}`);
    expect(config.headers.get('X-App')).toBe('1');
  });

  it('plain header objects still work', async () => {
    const client = tab(new MemoryStorage());
    await client.ready();
    await client.login({ providerName: 'email', credentials: { email: 'a@b.c', password: 'x' } } as any);
    const axios = instance();
    attachToAxios(client, axios as any);
    const config = await axios.handlers[0]({ url: '/api/things', headers: { 'X-App': '1' } });
    expect(config.headers['X-App']).toBe('1');
    expect(config.headers.Authorization ?? config.headers.authorization).toMatch(/^Bearer /);
    const bare = await axios.handlers[0]({ url: '/api/things' });
    expect(bare.headers.Authorization ?? bare.headers.authorization).toMatch(/^Bearer /);
  });
});
