/**
 * `tenant.discoverOnLogin` follow-ups (GitHub #18 – #24).
 *
 *   #18 reportInactive   — a proven sign-in into a switched-off account says so
 *   #19 resolveGuard     — the server decides the guard when the body names none
 *   #20 describeTenants  — app fields (logo, town) on each tenant option
 *   #21 maxTenants       — accounts left out by the cap are reported; a counter
 *   #22 trusted device   — honoured on a discovery login and on select-tenant
 *   #23 passwordReset    — forgot password without naming the tenant
 *   #24 matchSocialByEmail — first social sign-in finds the tenant by verified email
 *
 * NO MOCKS — real Nest app, real sqljs DB, real HTTP.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { NestAuthUserAccessStatusEnum, TenantModeEnum } from '@ackplus/nest-auth-contracts';
import { bootTestApp, type TestAppHandle } from '../helpers/boot-test-app';
import { attachEventCapture, type EventCapture } from '../helpers/event-capture';
import {
  LoginTenantDiscoveryService,
  MfaService,
  NestAuthEvents,
  NestAuthUser,
  RoleService,
  SocialAuthProvider,
  TenantService,
  UserService,
  type AuthProviderUser,
} from '../../src';
import { DataSource } from 'typeorm';
import { NestAuthUserAccess } from '../../src/lib/user/entities/user-access.entity';
import { NestAuthIdentity } from '../../src/lib/user/entities/identity.entity';
import { NestAuthTenant } from '../../src/lib/tenant/entities/tenant.entity';

// NOTE: AuthConfigService keeps the options of the LAST app booted, so every
// describe below boots exactly one app.
const repo = <T>(handle: TestAppHandle, entity: new () => T) => handle.get(DataSource).getRepository(entity as any);

const tokenOf = (body: any): string | undefined => body?.accessToken ?? body?.tokens?.accessToken;
const claimsOf = (accessToken: string): any =>
  JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url').toString('utf8'));

const PASS = 'Shared!Pass1';

/** SSO provider: token `sub|email|verified` (verified unless the third part is `no`). */
class MockSsoProvider extends SocialAuthProvider {
  providerName = 'mock-sso';
  skipMfa = true;
  getRequiredFields(): string[] {
    return ['token'];
  }
  async validate(credentials: { token?: string }): Promise<AuthProviderUser | null> {
    const [sub, email, verified] = String(credentials?.token ?? '').split('|');
    if (!sub) return null;
    return { userId: sub, email, emailVerified: verified !== 'no', metadata: { name: 'Mock User' } };
  }
}

async function signup(handle: TestAppHandle, email: string, password: string, tenantId: string): Promise<string> {
  const res = await request(handle.httpServer).post('/auth/signup').send({ email, password, tenantId });
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  return claimsOf(tokenOf(res.body)!).sub;
}

const login = (handle: TestAppHandle, credentials: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  request(handle.httpServer).post('/auth/login').send({ providerName: 'email', credentials, ...extra });

async function createTenants(handle: TestAppHandle, ...slugs: string[]): Promise<string[]> {
  const tenants = handle.get(TenantService);
  const ids: string[] = [];
  for (const slug of slugs) ids.push((await tenants.createTenant({ slug, name: slug.toUpperCase() })).id!);
  return ids;
}

// ---------------------------------------------------------------------------
async function seedInactive(handle: TestAppHandle) {
  const [acme, globex, solo] = await createTenants(handle, 'acme', 'globex', 'solo');
  const tenantOff = await signup(handle, 'tenant-off@test.local', PASS, solo);
  const memberOff = await signup(handle, 'member-off@test.local', PASS, acme);
  const userOff = await signup(handle, 'user-off@test.local', PASS, acme);
  await signup(handle, 'mixed@test.local', PASS, acme);
  await signup(handle, 'mixed@test.local', 'Other!Pass2', globex);
  void tenantOff;

  await repo(handle, NestAuthTenant).update({ id: solo }, { isActive: false });
  await repo(handle, NestAuthUserAccess).update({ userId: memberOff }, { status: NestAuthUserAccessStatusEnum.INACTIVE });
  await repo(handle, NestAuthUser).update({ id: userOff }, { isActive: false });
}

describe('#18 reportInactive off (default) — nothing changes', () => {
  let handle: TestAppHandle;
  beforeAll(async () => {
    handle = await bootTestApp({ nestAuth: { tenant: { enabled: true, mode: TenantModeEnum.ISOLATED, discoverOnLogin: true } as any } });
    await seedInactive(handle);
  }, 60_000);
  afterAll(async () => handle?.close());

  it('a right password into a switched-off account is still INVALID_CREDENTIALS', async () => {
    for (const email of ['tenant-off@test.local', 'member-off@test.local', 'user-off@test.local']) {
      const res = await login(handle, { email, password: PASS });
      expect(res.status, email).toBe(401);
      expect(res.body.code, email).toBe('INVALID_CREDENTIALS');
    }
  });
});

describe('#18 reportInactive — say the account is switched off once the password is proven', () => {
  let on: TestAppHandle;

  beforeAll(async () => {
    on = await bootTestApp({
      nestAuth: { tenant: { enabled: true, mode: TenantModeEnum.ISOLATED, discoverOnLogin: { reportInactive: true } } as any },
    });
    await seedInactive(on);
  }, 60_000);
  afterAll(async () => on?.close());

  it('tenant switched off → 403 TENANT_INACTIVE, naming the tenant', async () => {
    const res = await login(on, { email: 'tenant-off@test.local', password: PASS });
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.code).toBe('TENANT_INACTIVE');
    const tenants = res.body.tenants ?? res.body.details?.tenants;
    expect(tenants?.[0]).toMatchObject({ slug: 'solo', reason: 'tenant' });
  });

  it('membership switched off → 403 MEMBERSHIP_INACTIVE', async () => {
    const res = await login(on, { email: 'member-off@test.local', password: PASS });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MEMBERSHIP_INACTIVE');
  });

  it('account switched off → 401 ACCOUNT_INACTIVE', async () => {
    const res = await login(on, { email: 'user-off@test.local', password: PASS });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('ACCOUNT_INACTIVE');
  });

  it('a WRONG password reveals nothing — INVALID_CREDENTIALS', async () => {
    for (const email of ['tenant-off@test.local', 'member-off@test.local', 'user-off@test.local']) {
      const res = await login(on, { email, password: 'Wrong!Pass9' });
      expect(res.status, email).toBe(401);
      expect(res.body.code, email).toBe('INVALID_CREDENTIALS');
    }
  });

  it('an active match still signs in normally', async () => {
    const res = await login(on, { email: 'mixed@test.local', password: PASS });
    expect(res.status).toBeLessThan(300);
    expect(tokenOf(res.body)).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
describe('#19 resolveGuard — the server picks the guard when the body has none', () => {
  let handle: TestAppHandle;
  let shop: string;
  let portal: string;

  beforeAll(async () => {
    handle = await bootTestApp({
      nestAuth: {
        roleGuards: ['web', 'shop'],
        tenant: {
          enabled: true,
          mode: TenantModeEnum.ISOLATED,
          discoverOnLogin: { resolveGuard: (req: any) => req?.headers?.['x-app'] ?? null },
        } as any,
      } as any,
    });
    [shop, portal] = await createTenants(handle, 'shop', 'portal');
    const roles = handle.get(RoleService);
    const users = handle.get(UserService);
    const customer = await roles.createRole('customer', 'shop', shop);
    const staff = await roles.createRole('staff', 'web', portal);
    const a = await signup(handle, 'guard@test.local', PASS, shop);
    const b = await signup(handle, 'guard@test.local', PASS, portal);
    await users.setUserAccessRoles(a, shop, [customer.id]);
    await users.setUserAccessRoles(b, portal, [staff.id]);
  }, 60_000);
  afterAll(async () => handle?.close());

  it('no resolved guard and no body guard: both tenants are offered', async () => {
    const res = await login(handle, { email: 'guard@test.local', password: PASS });
    expect(res.body.requiresTenantSelection).toBe(true);
    expect(res.body.tenants).toHaveLength(2);
  });

  it('a resolved guard filters the tenants without the client sending one', async () => {
    const res = await login(handle, { email: 'guard@test.local', password: PASS }).set('x-app', 'web');
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    expect(res.body.requiresTenantSelection).toBeFalsy();
    expect(claimsOf(tokenOf(res.body)!).tenantId).toBe(portal);
  });

  it('a body guard that differs from the resolved one is refused with GUARD_MISMATCH', async () => {
    const res = await login(handle, { email: 'guard@test.local', password: PASS }, { guard: 'shop' }).set('x-app', 'web');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('GUARD_MISMATCH');
  });

  it('a matching body guard is accepted', async () => {
    const res = await login(handle, { email: 'guard@test.local', password: PASS }, { guard: 'web' }).set('x-app', 'web');
    expect(res.status).toBeLessThan(300);
  });
});

// ---------------------------------------------------------------------------
describe('#20 describeTenants — app fields on each tenant option', () => {
  let handle: TestAppHandle;
  let fail = false;
  let ids: string[];

  beforeAll(async () => {
    handle = await bootTestApp({
      nestAuth: {
        tenant: {
          enabled: true,
          mode: TenantModeEnum.ISOLATED,
          discoverOnLogin: {
            describeTenants: async (tenants: any[]) => {
              if (fail) throw new Error('lookup down');
              // An extra id that was not offered must be ignored.
              return [...tenants.map((t) => ({ id: t.id, metadata: { logoUrl: `https://cdn/${t.slug}.png`, city: 'Pune' } })), { id: 'not-offered', metadata: { x: 1 } }];
            },
          },
        } as any,
      },
    });
    ids = await createTenants(handle, 'alpha', 'beta');
    for (const id of ids) await signup(handle, 'describe@test.local', PASS, id);
  }, 60_000);
  afterAll(async () => handle?.close());

  it('adds metadata to the offered tenants only', async () => {
    const res = await login(handle, { email: 'describe@test.local', password: PASS });
    expect(res.body.requiresTenantSelection).toBe(true);
    expect(res.body.tenants.map((t: any) => t.id).sort()).toEqual([...ids].sort());
    for (const t of res.body.tenants) expect(t.metadata).toEqual({ logoUrl: `https://cdn/${t.slug}.png`, city: 'Pune' });
  });

  it('a failing hook still answers, without metadata', async () => {
    fail = true;
    const res = await login(handle, { email: 'describe@test.local', password: PASS });
    fail = false;
    expect(res.body.requiresTenantSelection).toBe(true);
    expect(res.body.tenants.every((t: any) => t.metadata === undefined)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
describe('#21 maxTenants — accounts left out are reported, and can be counted', () => {
  let handle: TestAppHandle;
  let events: EventCapture;
  let ids: string[];

  beforeAll(async () => {
    handle = await bootTestApp({
      nestAuth: { tenant: { enabled: true, mode: TenantModeEnum.ISOLATED, discoverOnLogin: { maxTenants: 2 } } as any },
    });
    events = attachEventCapture(handle);
    ids = await createTenants(handle, 't1', 't2', 't3');
    for (const id of ids) await signup(handle, 'capped@test.local', PASS, id);
  }, 60_000);
  afterAll(async () => handle?.close());

  it('emits TENANT_DISCOVERY_CAPPED naming the dropped tenant', async () => {
    const res = await login(handle, { email: 'capped@test.local', password: PASS });
    expect(res.body.tenants).toHaveLength(2);
    const ev = events.last(NestAuthEvents.TENANT_DISCOVERY_CAPPED);
    expect(ev, 'capped event').toBeTruthy();
    const payload: any = ev!.payload;
    expect(payload.found).toBe(3);
    expect(payload.maxTenants).toBe(2);
    // The dropped tenant is exactly the one not offered.
    const offered = res.body.tenants.map((t: any) => t.id);
    expect(payload.droppedTenantIds).toEqual(ids.filter((id) => !offered.includes(id)));
    expect(payload.droppedTenantIds).toHaveLength(1);
  });

  it('countLoginTenants counts every tenant the email can sign in to (uncapped)', async () => {
    const discovery = handle.get(LoginTenantDiscoveryService);
    expect(await discovery.countLoginTenants({ email: 'capped@test.local' })).toBe(3);
    expect(await discovery.countLoginTenants({ email: 'CAPPED@test.local' })).toBe(3);
    expect(await discovery.countLoginTenants({ email: 'nobody@test.local' })).toBe(0);
  });
});

// ---------------------------------------------------------------------------
describe('#22 trusted device on a discovery login and on select-tenant', () => {
  let handle: TestAppHandle;
  let ids: string[];
  let users: string[];

  beforeAll(async () => {
    handle = await bootTestApp({
      nestAuth: {
        mfa: { enabled: true, required: true, methods: ['email'], trustedDeviceSecret: 'test-trusted-device-secret-0123456789' },
        tenant: { enabled: true, mode: TenantModeEnum.ISOLATED, discoverOnLogin: true } as any,
      } as any,
    });
    ids = await createTenants(handle, 'trust-a', 'trust-b');
    users = [];
    for (const id of ids) users.push(await signup(handle, 'trust@test.local', PASS, id));
    await signup(handle, 'trust-solo@test.local', PASS, ids[0]);
  }, 60_000);
  afterAll(async () => handle?.close());

  it('a single match skips the second step when the device is trusted for that account', async () => {
    const solo = (await repo(handle, NestAuthUser).findOne({ where: { email: 'trust-solo@test.local' } })) as NestAuthUser;
    const before = await login(handle, { email: 'trust-solo@test.local', password: PASS });
    expect(before.body.isRequiresMfa).toBe(true);

    const trust = await handle.get(MfaService).createTrustedDevice(solo.id, 'jest', '127.0.0.1');
    const after = await login(handle, { email: 'trust-solo@test.local', password: PASS }).set('nest_auth_device_trust', trust);
    expect(after.status).toBeLessThan(300);
    expect(after.body.isRequiresMfa).toBe(false);
  });

  it('select-tenant honours the trust token of the picked account — and only that one', async () => {
    const trustB = await handle.get(MfaService).createTrustedDevice(users[1], 'jest', '127.0.0.1');

    const first = await login(handle, { email: 'trust@test.local', password: PASS });
    expect(first.body.requiresTenantSelection).toBe(true);
    const pickB = await request(handle.httpServer)
      .post('/auth/login/select-tenant')
      .set('nest_auth_device_trust', trustB)
      .send({ selectionToken: first.body.selectionToken, tenantId: ids[1] });
    expect(pickB.status, JSON.stringify(pickB.body)).toBeLessThan(300);
    expect(pickB.body.isRequiresMfa).toBe(false);

    // The same device token does not vouch for the account in tenant A.
    const second = await login(handle, { email: 'trust@test.local', password: PASS });
    const pickA = await request(handle.httpServer)
      .post('/auth/login/select-tenant')
      .set('nest_auth_device_trust', trustB)
      .send({ selectionToken: second.body.selectionToken, tenantId: ids[0] });
    expect(pickA.status).toBeLessThan(300);
    expect(pickA.body.isRequiresMfa).toBe(true);
  });
});

// ---------------------------------------------------------------------------
describe('#23 passwordReset — forgot password without naming the tenant', () => {
  let handle: TestAppHandle;
  let events: EventCapture;
  let ids: string[];

  const forgot = (body: Record<string, unknown>) => request(handle.httpServer).post('/auth/forgot-password').send(body);
  const verify = (body: Record<string, unknown>) => request(handle.httpServer).post('/auth/verify-forgot-password-otp').send(body);
  const reset = (token: string, newPassword: string) =>
    request(handle.httpServer).post('/auth/reset-password').send({ token, newPassword });

  beforeAll(async () => {
    handle = await bootTestApp({
      nestAuth: { tenant: { enabled: true, mode: TenantModeEnum.ISOLATED, discoverOnLogin: { passwordReset: true } } as any },
    });
    events = attachEventCapture(handle);
    ids = await createTenants(handle, 'r1', 'r2');
    for (const id of ids) await signup(handle, 'reset@test.local', PASS, id);
    await signup(handle, 'reset-solo@test.local', PASS, ids[0]);
  }, 60_000);
  afterAll(async () => handle?.close());

  it('one code for every account of the email, in ONE event', async () => {
    const before = events.all().filter((e) => e.name === NestAuthEvents.PASSWORD_RESET_REQUESTED).length;
    const res = await forgot({ email: 'reset@test.local' });
    expect(res.status).toBeLessThan(300);
    const sent = events.all().filter((e) => e.name === NestAuthEvents.PASSWORD_RESET_REQUESTED);
    expect(sent.length - before).toBe(1);
    const payload: any = (sent.at(-1)!.payload as any).payload ?? sent.at(-1)!.payload;
    expect(payload.users).toHaveLength(2);
    expect([...payload.tenantIds].sort()).toEqual([...ids].sort());
  });

  it('the proven code answers a reset token per tenant; resetting one leaves the other', async () => {
    await forgot({ email: 'reset@test.local' });
    const code = events.lastPasswordResetCode()!;
    const res = await verify({ email: 'reset@test.local', code });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    expect(res.body.requiresTenantSelection).toBe(true);
    expect(res.body.tenants).toHaveLength(2);
    const picked = res.body.tenants.find((t: any) => t.id === ids[1]);
    expect(picked.resetToken).toBeTruthy();

    expect((await reset(picked.resetToken, 'Brand!NewPass3')).status).toBeLessThan(300);
    expect((await login(handle, { email: 'reset@test.local', password: 'Brand!NewPass3' }, { tenantId: ids[1] })).status).toBeLessThan(300);
    expect((await login(handle, { email: 'reset@test.local', password: PASS }, { tenantId: ids[0] })).status).toBeLessThan(300);

    // The code was consumed.
    const again = await verify({ email: 'reset@test.local', code });
    expect(again.status).toBe(400);
  });

  it('a single account answers a reset token directly, as before', async () => {
    await forgot({ email: 'reset-solo@test.local' });
    const res = await verify({ email: 'reset-solo@test.local', code: events.lastPasswordResetCode()! });
    expect(res.body.resetToken).toBeTruthy();
    expect(res.body.requiresTenantSelection).toBeFalsy();
  });

  it('a wrong code and an unknown email reveal nothing', async () => {
    await forgot({ email: 'reset@test.local' });
    const wrong = await verify({ email: 'reset@test.local', code: '000000' });
    expect(wrong.status).toBe(400);
    expect(wrong.body.code).toBe('VERIFICATION_CODE_INVALID');

    const unknown = await forgot({ email: 'nobody@test.local' });
    expect(unknown.status).toBeLessThan(300);
    expect(unknown.body.message).toBe((await forgot({ email: 'reset@test.local' })).body.message);
  });

  it('naming the tenant still works as before', async () => {
    await forgot({ email: 'reset@test.local', tenantId: ids[0] });
    const res = await verify({ email: 'reset@test.local', code: events.lastPasswordResetCode()!, tenantId: ids[0] });
    expect(res.body.resetToken).toBeTruthy();
  });
});

describe('#23 passwordReset is off by default', () => {
  let handle: TestAppHandle;
  beforeAll(async () => {
    handle = await bootTestApp({ nestAuth: { tenant: { enabled: true, mode: TenantModeEnum.ISOLATED, discoverOnLogin: true } as any } });
  }, 60_000);
  afterAll(async () => handle?.close());

  it('forgot-password without a tenant still asks for one', async () => {
    const res = await request(handle.httpServer).post('/auth/forgot-password').send({ email: 'x@test.local' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('TENANT_ID_REQUIRED');
  });
});

// ---------------------------------------------------------------------------
const ssoBoot = (discoverOnLogin: unknown) =>
  bootTestApp({
    nestAuth: {
      tenant: { enabled: true, mode: TenantModeEnum.ISOLATED, discoverOnLogin } as any,
      customAuthProviders: [new MockSsoProvider()],
    } as any,
  });
const sso = (h: TestAppHandle, token: string) =>
  request(h.httpServer).post('/auth/login').send({ providerName: 'mock-sso', credentials: { token } });

describe('#24 matchSocialByEmail off (default)', () => {
  let off: TestAppHandle;
  beforeAll(async () => {
    off = await ssoBoot(true);
    const [t] = await createTenants(off, 's1');
    await signup(off, 'social@test.local', PASS, t);
  }, 60_000);
  afterAll(async () => off?.close());

  it('an unlinked provider account still asks for the tenant', async () => {
    const res = await sso(off, 'sub-off|social@test.local');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('TENANT_ID_REQUIRED');
  });
});

describe('#24 matchSocialByEmail — first social sign-in without naming the tenant', () => {
  let handle: TestAppHandle;
  let ids: string[];

  beforeAll(async () => {
    handle = await ssoBoot({ matchSocialByEmail: true });
    ids = await createTenants(handle, 's1', 's2');
    for (const id of ids) await signup(handle, 'social@test.local', PASS, id);
    await signup(handle, 'social-solo@test.local', PASS, ids[0]);
  }, 60_000);
  afterAll(async () => handle?.close());

  it('one account with the verified email signs in and gets the provider linked', async () => {
    const res = await sso(handle, 'sub-solo|social-solo@test.local');
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    expect(claimsOf(tokenOf(res.body)!).tenantId).toBe(ids[0]);
    const linked = await repo(handle, NestAuthIdentity).findOne({ where: { provider: 'mock-sso', providerId: 'sub-solo' } });
    expect(linked).toBeTruthy();

    // The second time it is found by the link.
    const again = await sso(handle, 'sub-solo|social-solo@test.local');
    expect(again.status).toBeLessThan(300);
  });

  it('several accounts answer a selection; only the picked one is linked', async () => {
    const first = await sso(handle, 'sub-multi|social@test.local');
    expect(first.body.requiresTenantSelection, JSON.stringify(first.body)).toBe(true);
    expect(first.body.tenants).toHaveLength(2);

    const pick = await request(handle.httpServer)
      .post('/auth/login/select-tenant')
      .send({ selectionToken: first.body.selectionToken, tenantId: ids[1] });
    expect(pick.status, JSON.stringify(pick.body)).toBeLessThan(300);
    expect(claimsOf(tokenOf(pick.body)!).tenantId).toBe(ids[1]);

    const identities = await repo(handle, NestAuthIdentity).find({ where: { provider: 'mock-sso', providerId: 'sub-multi' } });
    expect(identities).toHaveLength(1);

    // Next time: the linked tenant by subject, the other one still by email.
    const again = await sso(handle, 'sub-multi|social@test.local');
    expect(again.body.requiresTenantSelection).toBe(true);
    expect(again.body.tenants).toHaveLength(2);
  });

  it('an UNVERIFIED provider email never matches an account', async () => {
    const res = await sso(handle, 'sub-unverified|social@test.local|no');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('TENANT_ID_REQUIRED');
  });

  it('a different provider account never takes over an account that already has one linked', async () => {
    // social-solo has `sub-solo` linked now; another Google account with the same email must not match it.
    const res = await sso(handle, 'sub-other|social-solo@test.local');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('TENANT_ID_REQUIRED');
  });

  it('no account is ever created from a discovery sign-in', async () => {
    const before = await repo(handle, NestAuthUser).count();
    const res = await sso(handle, 'sub-new|brand-new@test.local');
    expect(res.status).toBe(400);
    expect(await repo(handle, NestAuthUser).count()).toBe(before);
  });
});
