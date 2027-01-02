/**
 * Client bugs found by the pre-release review of 2.23.
 *
 * NO MOCKS. A real `AuthClient` with a real `MemoryStorage`; the HTTP adapter
 * is a small real implementation that answers from a dispatcher.
 */

import { describe, it, expect } from 'vitest';
import { AuthClient } from '../../src/client/auth-client';
import { MemoryStorage } from '../../src/storage/memory.storage';
import type { HttpAdapter, HttpRequestOptions, HttpResponse } from '../../src/types/config.types';
import { makeValidJwt } from '../fixtures/jwt.fixtures';

type Answer = { status: number; data?: any };

function adapterFrom(dispatch: (req: HttpRequestOptions) => Answer | Promise<Answer>): HttpAdapter {
  return {
    async request<T>(req: HttpRequestOptions): Promise<HttpResponse<T>> {
      const { status, data } = await dispatch(req);
      return { status, ok: status >= 200 && status < 300, data: (data ?? null) as T, headers: {} };
    },
  };
}

function newClient(httpAdapter: HttpAdapter, opts?: any): AuthClient {
  return new AuthClient({
    baseUrl: 'http://test.local',
    accessTokenType: 'header',
    storage: new MemoryStorage(),
    httpAdapter,
    ...opts,
  });
}

async function signedIn(httpAdapter: HttpAdapter): Promise<AuthClient> {
  const client = newClient(httpAdapter);
  await client.ready();
  await (client as any).tokenManager.setTokens({ accessToken: makeValidJwt({ sub: 'u-1' }), refreshToken: 'r-1' });
  return client;
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

describe('a refresh the server rejects', () => {
  it('gives every caller waiting on it the real rejection, not "Refresh cancelled"', async () => {
    const client = await signedIn(adapterFrom(async (req) => {
      if (req.url.endsWith('/auth/refresh-token')) {
        await tick(20);
        return { status: 401, data: { message: 'Refresh token revoked', code: 'REFRESH_TOKEN_INVALID' } };
      }
      return { status: 404 };
    }));

    const results = await Promise.allSettled([client.refresh(), client.refresh(), client.refresh()]);

    for (const result of results) {
      expect(result.status).toBe('rejected');
      expect((result as PromiseRejectedResult).reason).toMatchObject({ kind: 'rejected', statusCode: 401 });
    }
  });

  it('lets verifySession() of a waiting caller answer { valid: false } instead of throwing', async () => {
    const client = await signedIn(adapterFrom(async (req) => {
      if (req.url.endsWith('/auth/refresh-token')) {
        await tick(20);
        return { status: 401, data: { message: 'Refresh token revoked' } };
      }
      return { status: 401, data: { message: 'Unauthorized' } };
    }));

    const results = await Promise.all([client.verifySession(), client.verifySession()]);
    expect(results).toEqual([{ valid: false }, { valid: false }]);
  });
});

describe('two identical requests at the same moment', () => {
  it('both refresh and retry after a 401', async () => {
    let expired = true;
    const fresh = makeValidJwt({ sub: 'u-1' });
    const client = await signedIn(adapterFrom(async (req) => {
      if (req.url.endsWith('/auth/refresh-token')) {
        expired = false;
        return { status: 200, data: { accessToken: fresh, refreshToken: 'r-2' } };
      }
      return expired ? { status: 401, data: { message: 'Unauthorized' } } : { status: 200, data: { ok: true } };
    }));

    // Pin the clock so both requests start in the same millisecond.
    const realNow = Date.now;
    const frozen = realNow();
    Date.now = () => frozen;
    let responses: HttpResponse<any>[];
    try {
      responses = await Promise.all([
        (client as any).request('GET', '/api/data'),
        (client as any).request('GET', '/api/data'),
      ]);
    } finally {
      Date.now = realNow;
    }

    expect(responses.map((r) => r.status)).toEqual([200, 200]);
  });
});

describe('attachToFetch keeps the caller\'s headers', () => {
  function recordingFetch(seen: RequestInit[]) {
    return (async (_input: any, init?: RequestInit) => {
      seen.push(init ?? {});
      return new Response('{}', { status: 200 });
    }) as typeof globalThis.fetch;
  }
  const noAnswer = adapterFrom(() => ({ status: 404 }));

  it('a Headers instance', async () => {
    const client = await signedIn(noAnswer);
    const seen: RequestInit[] = [];
    const myFetch = client.attachToFetch(recordingFetch(seen));

    await myFetch('/api/data', { method: 'POST', headers: new Headers({ 'Content-Type': 'application/json', 'X-Trace': 't-1' }) });

    const sent = new Headers(seen[0].headers);
    expect(sent.get('Content-Type')).toBe('application/json');
    expect(sent.get('X-Trace')).toBe('t-1');
    expect(sent.get('Authorization')).toMatch(/^Bearer /);
  });

  it('an array of pairs', async () => {
    const client = await signedIn(noAnswer);
    const seen: RequestInit[] = [];
    const myFetch = client.attachToFetch(recordingFetch(seen));

    await myFetch('/api/data', { headers: [['Content-Type', 'text/plain'], ['X-Trace', 't-2']] });

    const sent = new Headers(seen[0].headers);
    expect(sent.get('Content-Type')).toBe('text/plain');
    expect(sent.get('X-Trace')).toBe('t-2');
    expect(sent.get('Authorization')).toMatch(/^Bearer /);
  });

  it('a plain object still reaches fetch as a plain object', async () => {
    const client = await signedIn(noAnswer);
    const seen: RequestInit[] = [];
    const myFetch = client.attachToFetch(recordingFetch(seen));

    await myFetch('/api/data', { headers: { 'X-Trace': 't-3' } });

    expect((seen[0].headers as any)['X-Trace']).toBe('t-3');
    expect((seen[0].headers as any).Authorization).toMatch(/^Bearer /);
  });
});

describe('signup that does not sign the person in (`registration.autoLoginAfterSignup: false`)', () => {
  // What the server answers in header mode: empty token fields.
  const noSession = { message: 'Signup successful', accessToken: '', refreshToken: '', isRequiresMfa: false };

  it('leaves the client signed out, with no session', async () => {
    const client = newClient(adapterFrom((req) =>
      req.url.endsWith('/auth/signup') ? { status: 200, data: noSession } : { status: 404 }));
    await client.ready();

    const res = await client.signup({ email: 'a@b.c', password: 'x' } as any);

    expect(res.message).toBe('Signup successful');
    expect(client.getIsAuthenticated()).toBe(false);
    expect(client.getSession()).toBeNull();
  });

  it('still signs the person in when the answer carries tokens', async () => {
    const accessToken = makeValidJwt({ sub: 'u-9' });
    const client = newClient(adapterFrom((req) =>
      req.url.endsWith('/auth/signup') ? { status: 200, data: { accessToken, refreshToken: 'r-9' } } : { status: 404 }));
    await client.ready();

    await client.signup({ email: 'a@b.c', password: 'x' } as any);

    expect(client.getIsAuthenticated()).toBe(true);
    expect(client.getSession()?.userId).toBe('u-9');
  });
});
