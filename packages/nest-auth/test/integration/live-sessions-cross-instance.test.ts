/**
 * Issue #13, problems 2, 3 and 5 — live sessions that follow every account
 * change, on every instance, with no per-process state deciding anything.
 *
 * Two app instances (A and B) share ONE real Postgres and ONE real Redis. A
 * change is made through A (or straight through the ORM) and the very next
 * request through B must see it — no waiting for a TTL, no scheduler.
 *
 * The authz cache TTL is left at its Redis default (300s), so any test here
 * that passes did so because a version marker moved, not because an entry
 * expired.
 *
 * Skipped without Docker.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { Controller, Get, Req, UseGuards } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource, IsNull } from 'typeorm';
import { NestAuthUserAccessStatusEnum, TenantModeEnum } from '@ackplus/nest-auth-contracts';
import { DOCKER_AVAILABLE, setupRealInfra } from '../helpers/real-infra';
import { createQueryCounter, type TestAppHandle } from '../helpers/boot-test-app';
import {
    AccessKeyService,
    NestAuthAuthGuard,
    NestAuthCacheService,
    NestAuthEvents,
    RoleService,
    SkipEmailVerification,
    SkipMfa,
    TenantService,
    UserService,
} from '../../src';
import { NestAuthPermissions } from '../../src/lib/core/decorators/permissions.decorator';
import { PermissionService } from '../../src/lib/permission/services/permission.service';
import { NestAuthUserAccess } from '../../src/lib/user/entities/user-access.entity';
import { NestAuthAccessKey } from '../../src/lib/user/entities/access-key.entity';
import { SESSION_STORE, SessionManagerService } from '../../src/lib/session/services/session-manager.service';

const PASSWORD = 'LiveCross!1';

@Controller('probe')
class ProbeController {
    @Get('ping')
    @SkipEmailVerification()
    @SkipMfa()
    @UseGuards(NestAuthAuthGuard)
    ping() {
        return { ok: true };
    }

    /** What a route handler sees on `request.user`. */
    @Get('user-shape')
    @SkipEmailVerification()
    @SkipMfa()
    @UseGuards(NestAuthAuthGuard)
    userShape(@Req() req: any) {
        return {
            hasMethod: typeof req.user?.setPassword === 'function',
            createdAtIsDate: req.user?.createdAt instanceof Date,
        };
    }

    @Get('reports')
    @SkipEmailVerification()
    @SkipMfa()
    @UseGuards(NestAuthAuthGuard)
    @NestAuthPermissions(['reports.view'])
    reports() {
        return { ok: 'reports' };
    }
}

const infra = setupRealInfra();
const probe = { bootOptions: { extraControllers: [ProbeController] } };

const tokenOf = (body: any): string => body?.accessToken ?? body?.tokens?.accessToken;
const subOf = (token: string): string => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).sub;
const bearer = (h: TestAppHandle, path: string, token: string) =>
    request(h.httpServer).get(path).set('Authorization', `Bearer ${token}`);

async function signup(h: TestAppHandle, email: string, extra: Record<string, unknown> = {}) {
    const res = await request(h.httpServer).post('/auth/signup').send({ email, password: PASSWORD, ...extra });
    if (res.status >= 300) throw new Error(`signup failed: ${JSON.stringify(res.body)}`);
    const token = tokenOf(res.body);
    return { token, userId: subOf(token), refreshToken: res.body.refreshToken };
}

async function login(h: TestAppHandle, email: string, extra: Record<string, unknown> = {}) {
    const res = await request(h.httpServer)
        .post('/auth/login')
        .send({ providerName: 'email', credentials: { email, password: PASSWORD }, ...extra });
    if (res.status >= 300) throw new Error(`login failed: ${JSON.stringify(res.body)}`);
    return { token: tokenOf(res.body), refreshToken: res.body.refreshToken };
}

describe.skipIf(!DOCKER_AVAILABLE)('issue #13 p2 — role changes reach every instance on the next request', () => {
    let a: TestAppHandle;
    let b: TestAppHandle;

    beforeAll(async () => {
        a = await infra.bootInstance({}, probe);
        b = await infra.bootInstance({}, { ...probe, first: false });
        await a.get(PermissionService).createPermission({ name: 'reports.view' });
    }, 120_000);

    it('a role granted on A authorizes the next request on B (and revoking it denies it)', async () => {
        const { token, userId } = await signup(a, 'p2-grant@test.local');
        // Warm B's cached grants: without the marker, B would keep these for 300s.
        expect((await bearer(b, '/probe/reports', token)).status).toBe(403);

        const role = await a.get(RoleService).createRole('reporter', null, null, false, ['reports.view']);
        await a.get(UserService).setUserAccessRoles(userId, null as any, [role.id]);
        expect((await bearer(b, '/probe/reports', token)).status).toBe(200);

        await a.get(UserService).setUserAccessRoles(userId, null as any, []);
        expect((await bearer(b, '/probe/reports', token)).status).toBe(403);
    });

    it('a role assigned with a bare entity save (many-to-many only) still moves the marker', async () => {
        const { token, userId } = await signup(a, 'p2-m2m@test.local');
        expect((await bearer(b, '/probe/reports', token)).status).toBe(403);

        const role = await a.get(RoleService).createRole('reporter-m2m', null, null, false, ['reports.view']);
        const access = await NestAuthUserAccess.findOne({ where: { userId, tenantId: IsNull() }, relations: ['roles'] });
        access!.roles = [role as any];
        await access!.save();

        expect((await bearer(b, '/probe/reports', token)).status).toBe(200);
    });

    it("editing a role's permissions on A reaches every holder on B", async () => {
        const { token, userId } = await signup(a, 'p2-edit@test.local');
        const role = await a.get(RoleService).createRole('reporter-edit', null, null, false, ['reports.view']);
        await a.get(UserService).setUserAccessRoles(userId, null as any, [role.id]);
        expect((await bearer(b, '/probe/reports', token)).status).toBe(200);

        // Removing every permission is a bulk delete the entity subscriber
        // cannot see; the role-updated event moves the role-catalog marker.
        await a.get(RoleService).updateRolePermissions(role.id, []);
        expect((await bearer(b, '/probe/reports', token)).status).toBe(403);

        await a.get(RoleService).updateRolePermissions(role.id, ['reports.view']);
        expect((await bearer(b, '/probe/reports', token)).status).toBe(200);
    });

    it('a write the ORM cannot see stays cached until invalidateAuthz() is called', async () => {
        const { token, userId } = await signup(a, 'p2-raw@test.local');
        const role = await a.get(RoleService).createRole('reporter-raw', null, null, false, ['reports.view']);
        await a.get(UserService).setUserAccessRoles(userId, null as any, [role.id]);
        expect((await bearer(b, '/probe/reports', token)).status).toBe(200);

        const access = await NestAuthUserAccess.findOne({ where: { userId, tenantId: IsNull() } });
        await a.get(DataSource).query(
            'DELETE FROM nest_auth_user_access_roles WHERE "nestAuthUserAccessId" = $1',
            [access!.id],
        );
        // Documented limitation, asserted: still cached.
        expect((await bearer(b, '/probe/reports', token)).status).toBe(200);

        await a.get(NestAuthCacheService).invalidateAuthz(userId);
        expect((await bearer(b, '/probe/reports', token)).status).toBe(403);
    });

    it('emits AUTHZ_CHANGED when a user\'s grants change', async () => {
        const { userId } = await signup(a, 'p2-event@test.local');
        const seen: any[] = [];
        a.get(EventEmitter2).on(NestAuthEvents.AUTHZ_CHANGED, (p) => seen.push(p));
        const role = await a.get(RoleService).createRole('reporter-event', null, null, false, []);
        await a.get(UserService).setUserAccessRoles(userId, null as any, [role.id]);
        expect(seen.some((p) => p.scope === 'user' && p.userId === userId)).toBe(true);
    });

    it('a warm request still costs ZERO database queries with live roles on', async () => {
        const counter = createQueryCounter();
        const c = await infra.bootInstance({}, { first: false, bootOptions: { ...probe.bootOptions, queryCounter: counter } });
        const { token } = await signup(c, 'p2-zero@test.local');
        expect((await bearer(c, '/probe/ping', token)).status).toBe(200); // cold: fills the cache
        counter.reset();
        expect((await bearer(c, '/probe/ping', token)).status).toBe(200);
        expect(counter.count).toBe(0);
    });
});

describe.skipIf(!DOCKER_AVAILABLE)('issue #13 p5 — tenant membership loss revokes the pinned session', () => {
    let a: TestAppHandle;
    let b: TestAppHandle;
    let acmeId: string;

    beforeAll(async () => {
        const tenant = { tenant: { enabled: true, mode: TenantModeEnum.SHARED } } as any;
        a = await infra.bootInstance(tenant, { ...probe, first: false });
        b = await infra.bootInstance(tenant, { ...probe, first: false });
        acmeId = (await a.get(TenantService).createTenant({ slug: `acme-${Date.now()}`, name: 'Acme' })).id!;
    }, 120_000);

    it('membership set INACTIVE on A: the next request on B is 401 SESSION_REVOKED', async () => {
        await signup(a, 'p5-member@test.local', { tenantId: acmeId });
        const { token } = await login(a, 'p5-member@test.local', { tenantId: acmeId });
        expect((await bearer(b, '/probe/ping', token)).status).toBe(200);

        const access = await NestAuthUserAccess.findOne({ where: { userId: subOf(token), tenantId: acmeId } });
        access!.status = NestAuthUserAccessStatusEnum.INACTIVE;
        await access!.save();

        const after = await bearer(b, '/probe/ping', token);
        expect(after.status).toBe(401);
        expect(after.body.code).toBe('SESSION_REVOKED');
        // And it stays revoked (the session is gone, not just denied once).
        const again = await bearer(a, '/probe/ping', token);
        expect(again.status).toBe(401);
        expect(again.body.code).toBe('SESSION_REVOKED');
    });
});

describe.skipIf(!DOCKER_AVAILABLE)('issue #13 p3 — API keys: no database query when warm, throttled lastUsedAt', () => {
    let a: TestAppHandle;
    let b: TestAppHandle;
    let counter: ReturnType<typeof createQueryCounter>;

    beforeAll(async () => {
        counter = createQueryCounter();
        a = await infra.bootInstance({}, { ...probe, first: false });
        b = await infra.bootInstance({}, { first: false, bootOptions: { ...probe.bootOptions, queryCounter: counter } });
        if (!(await a.get(PermissionService).getPermissionByName?.('reports.view').catch(() => null))) {
            await a.get(PermissionService).createPermission({ name: 'reports.view' }).catch(() => undefined);
        }
    }, 120_000);

    const apiKey = (h: TestAppHandle, path: string, key: { publicKey: string; privateKey: string }) =>
        request(h.httpServer).get(path).set('Authorization', `ApiKey ${key.publicKey}.${key.privateKey}`);

    it('cold request reads the database once; warm requests make no query and no write', async () => {
        const { userId } = await signup(a, 'p3-warm@test.local');
        const key = await a.get(AccessKeyService).createAccessKey(userId, 'ci');

        counter.reset();
        expect((await apiKey(b, '/probe/ping', key)).status).toBe(200);
        const cold = counter.count;
        expect(cold).toBeGreaterThan(0);

        counter.reset();
        for (let i = 0; i < 3; i++) expect((await apiKey(b, '/probe/ping', key)).status).toBe(200);
        expect(counter.queries).toEqual([]);
    });

    it('a cached key gives route handlers the same entity request.user as an uncached one', async () => {
        const { userId } = await signup(a, 'p3-shape@test.local');
        const key = await a.get(AccessKeyService).createAccessKey(userId, 'ci');
        const cold = await apiKey(b, '/probe/user-shape', key);
        const warm = await apiKey(b, '/probe/user-shape', key);
        expect(cold.body).toEqual({ hasMethod: true, createdAtIsDate: true });
        expect(warm.body).toEqual(cold.body);
    });

    it('lastUsedAt is written once, not on every request', async () => {
        const { userId } = await signup(a, 'p3-lastused@test.local');
        const key = await a.get(AccessKeyService).createAccessKey(userId, 'ci');
        for (let i = 0; i < 3; i++) await apiKey(b, '/probe/ping', key);
        const row = await NestAuthAccessKey.findOne({ where: { publicKey: key.publicKey } });
        expect(row!.lastUsedAt).toBeTruthy();
        const first = new Date(row!.lastUsedAt!).getTime();
        await apiKey(b, '/probe/ping', key);
        const again = await NestAuthAccessKey.findOne({ where: { publicKey: key.publicKey } });
        expect(new Date(again!.lastUsedAt!).getTime()).toBe(first);
    });

    it('a key deactivated on A is refused on the next request on B', async () => {
        const { userId } = await signup(a, 'p3-revoke@test.local');
        const key = await a.get(AccessKeyService).createAccessKey(userId, 'ci');
        expect((await apiKey(b, '/probe/ping', key)).status).toBe(200);
        await a.get(AccessKeyService).deactivateAccessKey(key.publicKey);
        expect((await apiKey(b, '/probe/ping', key)).status).toBe(401);
    });

    it("a role change for the key's owner reaches the next API-key request", async () => {
        const { userId } = await signup(a, 'p3-role@test.local');
        const key = await a.get(AccessKeyService).createAccessKey(userId, 'ci');
        expect((await apiKey(b, '/probe/reports', key)).status).toBe(403);
        const role = await a.get(RoleService).createRole('key-reporter', null, null, false, ['reports.view']);
        await a.get(UserService).setUserAccessRoles(userId, null as any, [role.id]);
        expect((await apiKey(b, '/probe/reports', key)).status).toBe(200);
    });

    it("the key's owner deactivated on A is refused on B", async () => {
        const { userId } = await signup(a, 'p3-owner@test.local');
        const key = await a.get(AccessKeyService).createAccessKey(userId, 'ci');
        expect((await apiKey(b, '/probe/ping', key)).status).toBe(200);
        await a.get(UserService).updateUser(userId, { isActive: false } as any);
        expect((await apiKey(b, '/probe/ping', key)).status).toBe(401);
    });
});

describe.skipIf(!DOCKER_AVAILABLE)('issue #13 p5 — session lifecycle across instances', () => {
    let a: TestAppHandle;
    let b: TestAppHandle;

    beforeAll(async () => {
        a = await infra.bootInstance({}, { ...probe, first: false });
        b = await infra.bootInstance({}, { ...probe, first: false });
    }, 120_000);

    it('logout on A: the old token on B gets SESSION_REVOKED, with a SESSION_REVOKED event', async () => {
        const seen: any[] = [];
        a.get(EventEmitter2).on(NestAuthEvents.SESSION_REVOKED, (p) => seen.push(p));
        const { token } = await signup(a, 'p5-logout@test.local');
        expect((await bearer(b, '/probe/ping', token)).status).toBe(200);

        const out = await request(a.httpServer).post('/auth/logout').set('Authorization', `Bearer ${token}`).send({});
        expect(out.status).toBeLessThan(300);

        const after = await bearer(b, '/probe/ping', token);
        expect(after.status).toBe(401);
        expect(after.body.code).toBe('SESSION_REVOKED');
        expect(seen.some((p) => p.reason === 'logout' && p.userId === subOf(token))).toBe(true);
    });

    it('password change keeps the current session and signs out the others (default)', async () => {
        const first = await signup(a, 'p5-pw@test.local');
        const second = await login(a, 'p5-pw@test.local');

        const change = await request(a.httpServer)
            .post('/auth/change-password')
            .set('Authorization', `Bearer ${first.token}`)
            .send({ currentPassword: PASSWORD, newPassword: 'LiveCross!2' });
        expect(change.status, JSON.stringify(change.body)).toBeLessThan(300);

        expect((await bearer(b, '/probe/ping', first.token)).status).toBe(200);
        const other = await bearer(b, '/probe/ping', second.token);
        expect(other.status).toBe(401);
        expect(other.body.code).toBe('SESSION_REVOKED');
    });

    it('MFA turned off signs out the other sessions', async () => {
        const one = await signup(a, 'p5-mfa@test.local');
        const two = await login(a, 'p5-mfa@test.local');
        await a.get(EventEmitter2).emitAsync(NestAuthEvents.TWO_FACTOR_DISABLED, { payload: { user: { id: one.userId } } });
        expect((await bearer(b, '/probe/ping', one.token)).status).toBe(401);
        expect((await bearer(b, '/probe/ping', two.token)).status).toBe(401);
    });

    it('two sign-ins at once at the session limit leave exactly the limit', async () => {
        const limited = await infra.bootInstance({ session: { maxSessionsPerUser: 2 } } as any, { ...probe, first: false });
        const other = await infra.bootInstance({ session: { maxSessionsPerUser: 2 } } as any, { ...probe, first: false });
        const { userId } = await signup(limited, 'p5-limit@test.local');
        // Eight creates at once across two instances: every one passes the
        // pre-check before any has written, so only the post-create trim keeps
        // the account at its limit.
        const managers = [limited.get(SessionManagerService), other.get(SessionManagerService)];
        await Promise.all(
            Array.from({ length: 8 }, (_, i) => managers[i % 2].createSession({ userId, data: { roles: [], permissions: [] } as any })),
        );
        const store: any = limited.get(SESSION_STORE);
        expect(await store.countActiveByUserId(userId)).toBe(2);
    });

    it("the Redis user-session set expires with the user's newest session", async () => {
        const { userId } = await signup(a, 'p5-set@test.local');
        const store: any = a.get(SESSION_STORE);
        const client = store.getClient();
        const keys: string[] = await client.keys(`*${userId}*`);
        const setKey = keys.find((k) => !k.includes('cache'));
        expect(setKey).toBeTruthy();
        const ttls = await Promise.all(keys.map((k) => client.ttl(k)));
        expect(ttls.every((t: number) => t > 0)).toBe(true);
    });
});

describe.skipIf(!DOCKER_AVAILABLE)('issue #13 p5 — expiry codes', () => {
    it('an expired access token answers TOKEN_EXPIRED (refresh), not INVALID_TOKEN', async () => {
        const h = await infra.bootInstance({ session: { accessTokenValidity: 1 } } as any, { ...probe, first: false });
        const { token } = await signup(h, 'p5-exp@test.local');
        await new Promise((r) => setTimeout(r, 2100));
        const res = await bearer(h, '/probe/ping', token);
        expect(res.status).toBe(401);
        expect(res.body.code).toBe('TOKEN_EXPIRED');
    });

    it('session.absoluteLifetime ends an active session: SESSION_EXPIRED, and refresh is refused', async () => {
        const h = await infra.bootInstance(
            { session: { storageType: 'redis', redis: { url: infra.info().redisUrl }, absoluteLifetime: '2s' } } as any,
            { ...probe, first: false },
        );
        const seen: any[] = [];
        h.get(EventEmitter2).on(NestAuthEvents.SESSION_EXPIRED, (p) => seen.push(p));
        const { token, refreshToken } = await signup(h, 'p5-abs@test.local');
        expect((await bearer(h, '/probe/ping', token)).status).toBe(200);
        await new Promise((r) => setTimeout(r, 2300));

        const res = await bearer(h, '/probe/ping', token);
        expect(res.status).toBe(401);
        expect(res.body.code).toBe('SESSION_EXPIRED');
        expect(seen.some((p) => p.reason === 'absolute')).toBe(true);

        const refresh = await request(h.httpServer).post('/auth/refresh-token').send({ refreshToken });
        expect(refresh.status).toBe(401);
    });

    it('the database store reports the same SESSION_EXPIRED once the session lapses', async () => {
        const h = await infra.bootInstance(
            { session: { storageType: 'database', refreshTokenValidity: 2 } } as any,
            { ...probe, first: false },
        );
        const { token } = await signup(h, 'p5-db-exp@test.local');
        expect((await bearer(h, '/probe/ping', token)).status).toBe(200);
        await new Promise((r) => setTimeout(r, 2300));
        const first = await bearer(h, '/probe/ping', token);
        expect(first.status).toBe(401);
        expect(first.body.code).toBe('SESSION_EXPIRED');
        // The row is gone now; the remembered expiry keeps the answer stable.
        const second = await bearer(h, '/probe/ping', token);
        expect(second.body.code).toBe('SESSION_EXPIRED');
    });
});
