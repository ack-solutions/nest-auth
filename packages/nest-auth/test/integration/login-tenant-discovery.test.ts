/**
 * `tenant.discoverOnLogin` — ISOLATED-mode login without naming the tenant.
 *
 * In ISOLATED mode the same email is a separate account, with its own password,
 * in every tenant. These tests prove that a login without `tenantId`:
 *   - signs straight in when exactly one tenant account matches;
 *   - returns ONLY the matched tenants plus a single-use selection token when
 *     several match, and that token signs in to the chosen tenant once;
 *   - answers a wrong password / unknown email with the usual 401;
 *   - checks at most `maxTenants` tenants (default 10, configurable);
 *   - works for social / external providers by the provider's account id;
 *   - is off by default.
 * Plus two fixes found while building it:
 *   - a social login to tenant B no longer resolves tenant A's account;
 *   - an unknown email still pays for a password hash (no timing enumeration).
 *
 * NO MOCKS — real Nest app, real sqljs DB, real HTTP.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { TenantModeEnum } from '@ackplus/nest-auth-contracts';
import { bootTestApp, type TestAppHandle } from '../helpers/boot-test-app';
import { attachEventCapture, type EventCapture } from '../helpers/event-capture';
import { SocialAuthProvider, TenantService, UserService, type AuthProviderUser } from '../../src';

const tokenOf = (body: any): string | undefined => body?.accessToken ?? body?.tokens?.accessToken;
const claimsOf = (accessToken: string): any =>
  JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url').toString('utf8'));

/** Tiny SSO provider: token `sub|email` (always "verified"). */
class MockSsoProvider extends SocialAuthProvider {
  providerName = 'mock-sso';
  skipMfa = true;
  getRequiredFields(): string[] {
    return ['token'];
  }
  async validate(credentials: { token?: string }): Promise<AuthProviderUser | null> {
    const [sub, email] = String(credentials?.token ?? '').split('|');
    if (!sub) return null;
    return { userId: sub, email, emailVerified: true, metadata: {} };
  }
}

const SHARED = 'Shared!Pass1';
const OTHER = 'Other!Pass2';

async function signup(handle: TestAppHandle, email: string, password: string, tenantId: string): Promise<string> {
  const res = await request(handle.httpServer).post('/auth/signup').send({ email, password, tenantId });
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  return claimsOf(tokenOf(res.body)!).sub;
}

describe('tenant.discoverOnLogin is off by default', () => {
  let handle: TestAppHandle;
  let acmeId: string;

  beforeAll(async () => {
    handle = await bootTestApp({ nestAuth: { tenant: { enabled: true, mode: TenantModeEnum.ISOLATED } as any } });
    acmeId = (await handle.get(TenantService).createTenant({ slug: 'acme', name: 'Acme' })).id!;
    await signup(handle, 'off@test.local', SHARED, acmeId);
  }, 60_000);
  afterAll(async () => handle?.close());

  it('still requires a tenant id, and client-config says discovery is off', async () => {
    const res = await request(handle.httpServer)
      .post('/auth/login')
      .send({ providerName: 'email', credentials: { email: 'off@test.local', password: SHARED } });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('TENANT_ID_REQUIRED');

    const cfg = await request(handle.httpServer).get('/auth/client-config');
    expect(cfg.body.tenants.discoverOnLogin).toBe(false);

    const sel = await request(handle.httpServer)
      .post('/auth/login/select-tenant')
      .send({ selectionToken: 'x.y', tenantId: acmeId });
    expect(sel.status).toBe(400);
    expect(sel.body.code).toBe('TENANT_SELECTION_INVALID');
  });
});

describe('tenant.discoverOnLogin — email and password', () => {
  let handle: TestAppHandle;
  let events: EventCapture;
  let acmeId: string;
  let globexId: string;
  let initechId: string;
  let acmeUser: string;
  let globexUser: string;
  let initechUser: string;
  let soloUser: string;

  const EMAIL = 'member@test.local';

  const login = (credentials: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    request(handle.httpServer).post('/auth/login').send({ providerName: 'email', credentials, ...extra });

  beforeAll(async () => {
    handle = await bootTestApp({
      nestAuth: {
        tenant: { enabled: true, mode: TenantModeEnum.ISOLATED, discoverOnLogin: true } as any,
      },
    });
    events = attachEventCapture(handle);
    const tenants = handle.get(TenantService);
    acmeId = (await tenants.createTenant({ slug: 'acme', name: 'Acme' })).id!;
    globexId = (await tenants.createTenant({ slug: 'globex', name: 'Globex' })).id!;
    initechId = (await tenants.createTenant({ slug: 'initech', name: 'Initech' })).id!;

    // Same email in three tenants: same password in two, a different one in the third.
    acmeUser = await signup(handle, EMAIL, SHARED, acmeId);
    globexUser = await signup(handle, EMAIL, SHARED, globexId);
    initechUser = await signup(handle, EMAIL, OTHER, initechId);
    soloUser = await signup(handle, 'solo@test.local', SHARED, globexId);
  }, 90_000);
  afterAll(async () => handle?.close());

  it('client-config advertises discovery', async () => {
    const cfg = await request(handle.httpServer).get('/auth/client-config');
    expect(cfg.body.tenants.discoverOnLogin).toBe(true);
  });

  it('one matching tenant signs straight in to that tenant', async () => {
    const res = await login({ email: 'solo@test.local', password: SHARED });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.requiresTenantSelection).toBeUndefined();
    const claims = claimsOf(tokenOf(res.body)!);
    expect(claims.sub).toBe(soloUser);
    expect(claims.tenantId).toBe(globexId);
  });

  it('a password used in only one of the tenants signs in to that one', async () => {
    const res = await login({ email: EMAIL, password: OTHER });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(claimsOf(tokenOf(res.body)!).sub).toBe(initechUser);
  });

  it('several matches return ONLY the matched tenants and no session', async () => {
    const res = await login({ email: EMAIL, password: SHARED });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.requiresTenantSelection).toBe(true);
    expect(tokenOf(res.body)).toBeUndefined();
    expect(res.body.refreshToken).toBeUndefined();
    expect(res.body.tenants.map((t: any) => t.id).sort()).toEqual([acmeId, globexId].sort());
    expect(res.body.tenants.find((t: any) => t.id === acmeId)).toMatchObject({ slug: 'acme', name: 'Acme' });
    expect(res.body.tenants.some((t: any) => t.id === initechId)).toBe(false);
    expect(typeof res.body.selectionToken).toBe('string');
    expect(new Date(res.body.expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  it('the selection token signs in to the chosen tenant, exactly once', async () => {
    const first = await login({ email: EMAIL, password: SHARED });
    const { selectionToken } = first.body;

    const ok = await request(handle.httpServer)
      .post('/auth/login/select-tenant')
      .send({ selectionToken, tenantId: globexId });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const claims = claimsOf(tokenOf(ok.body)!);
    expect(claims.sub).toBe(globexUser);
    expect(claims.tenantId).toBe(globexId);

    const again = await request(handle.httpServer)
      .post('/auth/login/select-tenant')
      .send({ selectionToken, tenantId: acmeId });
    expect(again.status).toBe(401);
    expect(again.body.code).toBe('TENANT_SELECTION_INVALID');
  });

  it('a tenant the token did not offer is refused (and burns the token)', async () => {
    const first = await login({ email: EMAIL, password: SHARED });
    const { selectionToken } = first.body;

    const bad = await request(handle.httpServer)
      .post('/auth/login/select-tenant')
      .send({ selectionToken, tenantId: initechId });
    expect(bad.status).toBe(401);
    expect(bad.body.code).toBe('TENANT_SELECTION_INVALID');

    const retry = await request(handle.httpServer)
      .post('/auth/login/select-tenant')
      .send({ selectionToken, tenantId: acmeId });
    expect(retry.status).toBe(401);
  });

  it('a forged or altered token is refused', async () => {
    const first = await login({ email: EMAIL, password: SHARED });
    const [header, secret] = String(first.body.selectionToken).split('.');
    const otherHeader = Buffer.from(JSON.stringify({ p: 'mock-sso' })).toString('base64url');
    for (const selectionToken of [`${otherHeader}.${secret}`, `${header}.AAAA`, 'garbage', '']) {
      const res = await request(handle.httpServer)
        .post('/auth/login/select-tenant')
        .send({ selectionToken, tenantId: acmeId });
      expect([400, 401]).toContain(res.status);
    }
  });

  it('a wrong password and an unknown email both get the usual 401', async () => {
    const wrong = await login({ email: EMAIL, password: 'Nope!Nope1' });
    expect(wrong.status).toBe(401);
    expect(wrong.body.code).toBe('INVALID_CREDENTIALS');
    expect(wrong.body.tenants).toBeUndefined();

    const unknown = await login({ email: 'nobody@test.local', password: SHARED });
    expect(unknown.status).toBe(401);
    expect(unknown.body.code).toBe('INVALID_CREDENTIALS');
  });

  it('a failed attempt is one LOGIN_FAILED event listing every tenant checked', async () => {
    events.clear();
    await login({ email: EMAIL, password: 'Nope!Nope1' });
    const failed = events.matching('login.failed').concat(events.matching('login_failed'));
    const all = events.all().filter((e) => /fail/i.test(e.name));
    expect(all.length).toBe(1);
    const payload = (failed[0] ?? all[0]).payload?.payload ?? (failed[0] ?? all[0]).payload;
    expect(payload.identifier).toBe(EMAIL);
    expect([...payload.checkedTenantIds].sort()).toEqual([acmeId, globexId, initechId].sort());
  });

  it('a deactivated membership is not offered', async () => {
    const users = handle.get(UserService);
    const access = (await (users as any).getUserAccessRepo().findOne({ where: { userId: acmeUser, tenant: { id: acmeId } } }));
    await (users as any).getUserAccessRepo().update({ id: access.id }, { status: 'inactive' });
    try {
      const res = await login({ email: EMAIL, password: SHARED });
      // Only globex is left with this password → direct sign-in.
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(claimsOf(tokenOf(res.body)!).sub).toBe(globexUser);
    } finally {
      await (users as any).getUserAccessRepo().update({ id: access.id }, { status: 'active' });
    }
  });

  it('naming the tenant still works as before', async () => {
    const res = await login({ email: EMAIL, password: SHARED }, { tenantId: acmeId });
    expect(res.status).toBe(200);
    expect(claimsOf(tokenOf(res.body)!).sub).toBe(acmeUser);
  });
});

describe('tenant.discoverOnLogin — maxTenants', () => {
  let handle: TestAppHandle;
  const ids: string[] = [];

  beforeAll(async () => {
    handle = await bootTestApp({
      nestAuth: {
        tenant: { enabled: true, mode: TenantModeEnum.ISOLATED, discoverOnLogin: { maxTenants: 2 } } as any,
      },
    });
    const tenants = handle.get(TenantService);
    for (const slug of ['t1', 't2', 't3']) {
      const id = (await tenants.createTenant({ slug, name: slug.toUpperCase() })).id!;
      ids.push(id);
      await signup(handle, 'many@test.local', SHARED, id);
    }
  }, 90_000);
  afterAll(async () => handle?.close());

  it('checks at most maxTenants tenants', async () => {
    const res = await request(handle.httpServer)
      .post('/auth/login')
      .send({ providerName: 'email', credentials: { email: 'many@test.local', password: SHARED } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.requiresTenantSelection).toBe(true);
    // Exactly maxTenants offered, all real (ties in createdAt make the pick
    // within one second arbitrary, so don't pin which two).
    expect(res.body.tenants).toHaveLength(2);
    for (const t of res.body.tenants) expect(ids).toContain(t.id);
  });

  it('the tenant beyond the limit can still sign in by naming it', async () => {
    const res = await request(handle.httpServer)
      .post('/auth/login')
      .send({ providerName: 'email', credentials: { email: 'many@test.local', password: SHARED }, tenantId: ids[2] });
    expect(res.status).toBe(200);
  });
});

describe('tenant.discoverOnLogin — social providers, by provider account id', () => {
  let handle: TestAppHandle;
  let acmeId: string;
  let globexId: string;
  let initechId: string;

  const sso = (token: string, extra: Record<string, unknown> = {}) =>
    request(handle.httpServer).post('/auth/login').send({ providerName: 'mock-sso', credentials: { token }, ...extra });

  beforeAll(async () => {
    handle = await bootTestApp({
      nestAuth: {
        tenant: { enabled: true, mode: TenantModeEnum.ISOLATED, discoverOnLogin: true } as any,
        customAuthProviders: [new MockSsoProvider()],
      } as any,
    });
    const tenants = handle.get(TenantService);
    acmeId = (await tenants.createTenant({ slug: 'acme', name: 'Acme' })).id!;
    globexId = (await tenants.createTenant({ slug: 'globex', name: 'Globex' })).id!;
    initechId = (await tenants.createTenant({ slug: 'initech', name: 'Initech' })).id!;
  }, 60_000);
  afterAll(async () => handle?.close());

  it('REGRESSION: a provider account linked in tenant A does not resolve to A in tenant B', async () => {
    const a = await sso('sub-x|x@test.local', { tenantId: acmeId, createUserIfNotExists: true });
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    const acmeUser = claimsOf(tokenOf(a.body)!).sub;

    const b = await sso('sub-x|x@test.local', { tenantId: globexId, createUserIfNotExists: true });
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    const globexUser = claimsOf(tokenOf(b.body)!).sub;

    // A separate account in globex — not acme's account added to globex.
    expect(globexUser).not.toBe(acmeUser);
    const users = handle.get(UserService);
    expect(await users.isUserInTenant(acmeUser, globexId)).toBe(false);

    // And a login-only call (no auto-create) to each tenant resolves that tenant's account.
    const againA = await sso('sub-x|x@test.local', { tenantId: acmeId });
    expect(claimsOf(tokenOf(againA.body)!).sub).toBe(acmeUser);
    const againB = await sso('sub-x|x@test.local', { tenantId: globexId });
    expect(claimsOf(tokenOf(againB.body)!).sub).toBe(globexUser);
  });

  it('no tenant: a provider account linked in two tenants asks which one', async () => {
    const res = await sso('sub-x|x@test.local');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.requiresTenantSelection).toBe(true);
    expect(res.body.tenants.map((t: any) => t.id).sort()).toEqual([acmeId, globexId].sort());

    const pick = await request(handle.httpServer)
      .post('/auth/login/select-tenant')
      .send({ selectionToken: res.body.selectionToken, tenantId: acmeId });
    expect(pick.status, JSON.stringify(pick.body)).toBe(200);
    expect(claimsOf(tokenOf(pick.body)!).tenantId).toBe(acmeId);
  });

  it('no tenant: linked in one tenant signs straight in', async () => {
    const link = await sso('sub-y|y@test.local', { tenantId: initechId, createUserIfNotExists: true });
    expect(link.status).toBe(200);
    const res = await sso('sub-y|y@test.local');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(claimsOf(tokenOf(res.body)!).tenantId).toBe(initechId);
  });

  it('no tenant: a provider account linked nowhere asks for the tenant (no account is created)', async () => {
    const res = await sso('sub-new|new@test.local', { createUserIfNotExists: true });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('TENANT_ID_REQUIRED');
    expect(await handle.get(UserService).getTenantsByEmail('new@test.local')).toEqual([]);
  });

  it('no tenant: an invalid provider token is a 401', async () => {
    const res = await sso('');
    expect([400, 401]).toContain(res.status);
  });
});

describe('unknown email costs a password hash (no timing enumeration)', () => {
  let handle: TestAppHandle;
  let verifies = 0;

  beforeAll(async () => {
    handle = await bootTestApp({
      nestAuth: {
        password: {
          hash: async (plain: string) => `h:${plain}`,
          verify: async (plain: string, stored: string) => {
            verifies++;
            return stored === `h:${plain}`;
          },
        },
      } as any,
    });
    const res = await request(handle.httpServer).post('/auth/signup').send({ email: 'real@test.local', password: SHARED });
    expect(res.status).toBeLessThan(300);
  }, 60_000);
  afterAll(async () => handle?.close());

  it('an unknown email runs the verify just like a wrong password', async () => {
    verifies = 0;
    const wrong = await request(handle.httpServer)
      .post('/auth/login')
      .send({ providerName: 'email', credentials: { email: 'real@test.local', password: 'Wrong!Pass1' } });
    expect(wrong.status).toBe(401);
    const forWrong = verifies;

    verifies = 0;
    const unknown = await request(handle.httpServer)
      .post('/auth/login')
      .send({ providerName: 'email', credentials: { email: 'ghost@test.local', password: 'Wrong!Pass1' } });
    expect(unknown.status).toBe(401);
    expect(forWrong).toBe(1);
    expect(verifies).toBe(1);
  });
});
