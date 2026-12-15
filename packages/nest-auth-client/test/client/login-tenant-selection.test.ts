/**
 * AuthClient + AccountManager handling of `requiresTenantSelection`
 * (backend `tenant.discoverOnLogin`).
 *
 * NO MOCKS. A real Node HTTP server stands in for `/auth/login` and
 * `/auth/login/select-tenant`, records each request, and answers.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import { AuthClient } from '../../src/client/auth-client';
import { MemoryStorage } from '../../src/storage/memory.storage';
import { AccountManager, AccountTenantSelectionRequiredError } from '../../src';
import { makeValidJwt } from '../fixtures/jwt.fixtures';

let server: Server;
let baseUrl: string;
const seen: Array<{ url: string; body: any }> = [];

const selection = {
  message: 'Choose a tenant to continue',
  requiresTenantSelection: true,
  tenants: [
    { id: 't-acme', slug: 'acme', name: 'Acme' },
    { id: 't-globex', slug: 'globex', name: 'Globex' },
  ],
  selectionToken: 'hdr.secret',
  expiresAt: new Date(Date.now() + 300_000).toISOString(),
};

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      seen.push({ url: req.url ?? '', body });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/auth/login') {
        res.statusCode = 200;
        return res.end(JSON.stringify(selection));
      }
      if (req.url === '/auth/login/select-tenant') {
        res.statusCode = 200;
        return res.end(
          JSON.stringify({
            accessToken: makeValidJwt({ sub: 'u-globex', tenantId: body.tenantId }),
            refreshToken: makeValidJwt({ sub: 'u-globex', type: 'refresh' }),
            isRequiresMfa: false,
          }),
        );
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

beforeEach(() => {
  seen.length = 0;
});

const newClient = () =>
  new AuthClient({ baseUrl, accessTokenType: 'header', storage: new MemoryStorage(), autoRefresh: false });

describe('login → requiresTenantSelection', () => {
  it('returns the choice and stores nothing', async () => {
    const client = newClient();
    await client.ready();

    const res = await client.login({ providerName: 'email', credentials: { email: 'a@b.c', password: 'x' } } as any);
    expect(res.requiresTenantSelection).toBe(true);
    expect(res.tenants?.map((t) => t.id)).toEqual(['t-acme', 't-globex']);
    expect(await client.getAccessToken()).toBeNull();
    expect((client as any).isAuthenticated).toBe(false);
  });

  it('selectLoginTenant posts the token + tenant and signs in', async () => {
    const client = newClient();
    await client.ready();
    const res = await client.login({ providerName: 'email', credentials: { email: 'a@b.c', password: 'x' } } as any);

    const done = await client.selectLoginTenant({ selectionToken: res.selectionToken!, tenantId: 't-globex' });
    expect(done.accessToken).toBeTypeOf('string');
    expect(seen.at(-1)).toEqual({
      url: '/auth/login/select-tenant',
      body: { selectionToken: 'hdr.secret', tenantId: 't-globex' },
    });
    expect(await client.getAccessToken()).toBe(done.accessToken);
    expect(client.getTenantId()).toBe('t-globex');
  });
});

describe('AccountManager.addAccount → requiresTenantSelection', () => {
  it('throws AccountTenantSelectionRequiredError carrying the pending client', async () => {
    const stores = new Map<string, Map<string, string>>();
    const manager = new AccountManager({
      baseUrl,
      accessTokenType: 'header',
      autoRefresh: false,
      storageFactory: (ns) => {
        if (!stores.has(ns)) stores.set(ns, new Map());
        const m = stores.get(ns)!;
        return { get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, v), remove: (k) => void m.delete(k), clear: () => m.clear() };
      },
    } as any);
    await manager.ready();

    const err = await manager
      .addAccount({ providerName: 'email', credentials: { email: 'a@b.c', password: 'x' } } as any)
      .catch((e) => e);
    expect(err).toBeInstanceOf(AccountTenantSelectionRequiredError);
    expect(err.response.tenants).toHaveLength(2);
    expect(err.client).toBeInstanceOf(AuthClient);
    expect(manager.listAccounts()).toHaveLength(0);

    const done = await err.client.selectLoginTenant({ selectionToken: err.response.selectionToken, tenantId: 't-acme' });
    expect(done.accessToken).toBeTypeOf('string');
  });
});
