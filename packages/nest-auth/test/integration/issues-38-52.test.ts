/**
 * Regression tests for GitHub issues #38–#52 (backend).
 *
 * NO MOCKS: a real app and database for each group. #39 needs two database
 * connections to deadlock, so it runs on real Postgres (skipped without Docker).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Controller, Get, Post, Query } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { TenantModeEnum } from '@ackplus/nest-auth-contracts';
import { bootTestApp, type TestAppHandle } from '../helpers/boot-test-app';
import { attachEventCapture } from '../helpers/event-capture';
import { DOCKER_AVAILABLE, setupRealInfra } from '../helpers/real-infra';
import { Auth } from '../../src/lib/core/decorators/auth.decorator';
import { NestAuthPermissions } from '../../src/lib/core/decorators/permissions.decorator';
import { RateLimit } from '../../src/lib/core/decorators/rate-limit.decorator';
import { NestAuthUser } from '../../src/lib/user/entities/user.entity';
import { NestAuthSession } from '../../src/lib/session/entities/session.entity';
import { NestAuthEvents, TenantService, UserService } from '../../src';

const PW = 'Issue!Pass12';
const tokenOf = (body: any): string | undefined => body?.accessToken ?? body?.tokens?.accessToken;
const refreshOf = (body: any): string | undefined => body?.refreshToken ?? body?.tokens?.refreshToken;
const post = (h: TestAppHandle, path: string, body: Record<string, unknown> = {}, token?: string) => {
    const r = request(h.httpServer).post(path);
    if (token) r.set('Authorization', `Bearer ${token}`);
    return r.send(body);
};
const get = (h: TestAppHandle, path: string, token?: string) => {
    const r = request(h.httpServer).get(path);
    if (token) r.set('Authorization', `Bearer ${token}`);
    return r;
};
const users = (h: TestAppHandle) => h.get(DataSource).getRepository(NestAuthUser);
const signup = async (h: TestAppHandle, email: string, extra: Record<string, unknown> = {}) => {
    const res = await post(h, '/auth/signup', { email, password: PW, ...extra });
    if (res.status >= 300) throw new Error(JSON.stringify(res.body));
    return res;
};
const login = (h: TestAppHandle, email: string, password = PW, headers: Record<string, string> = {}) =>
    request(h.httpServer).post('/auth/login').set(headers).send({ providerName: 'email', credentials: { email, password } });

@Controller('probe')
class ProbeController {
    @Get('open')
    @Auth()
    open() { return { ok: true }; }

    @Get('needs')
    @Auth()
    @NestAuthPermissions(['invoice.approve'])
    needs() { return { ok: true }; }

}

@Controller('probe')
class RateController {
    @Get('lookup')
    @RateLimit('lookup', { key: (req) => req.query.code })
    lookup(@Query('code') code?: string) { return { code }; }

    @Post('count-me')
    @RateLimit('countMe')
    @Auth()
    countMe() { return { ok: true }; }
}

// ───────────────────────────── #38 ─────────────────────────────
describe('#38 ISOLATED: a platform login finds the platform account, whatever shares its email', () => {
    let h: TestAppHandle;
    const EMAIL = 'both@test.local';
    const PLATFORM_PW = 'Platform!Pass9';
    const PORTAL = { 'x-platform-portal': 'true' };
    let acmeId: string;

    beforeAll(async () => {
        h = await bootTestApp({
            nestAuth: {
                tenant: { enabled: true, mode: TenantModeEnum.ISOLATED },
                platformAccess: { enabled: true, validate: (req: any) => req?.headers?.['x-platform-portal'] === 'true' },
            } as any,
        });
        acmeId = (await h.get<TenantService>(TenantService).createTenant({ slug: 'acme', name: 'Acme' })).id!;
        // The tenant account exists FIRST, so a plain lookup by email returns it.
        await signup(h, EMAIL, { tenantId: acmeId });
        await h.get<UserService>(UserService).createPlatformUser({ email: EMAIL, isActive: true, password: PLATFORM_PW } as any);
    }, 60_000);
    afterAll(async () => h?.close());

    it('the platform user signs in with the platform password', async () => {
        const res = await login(h, EMAIL, PLATFORM_PW, PORTAL);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(tokenOf(res.body)).toBeTruthy();
    });

    it('each account is checked against its own password', async () => {
        // The tenant account's password is not the platform account's.
        expect((await login(h, EMAIL, PW, PORTAL)).status).toBeGreaterThanOrEqual(400);
        // The tenant login is untouched.
        const tenant = await request(h.httpServer).post('/auth/login').send({ providerName: 'email', credentials: { email: EMAIL, password: PW }, tenantId: acmeId });
        expect(tenant.status, JSON.stringify(tenant.body)).toBe(200);
        expect((await request(h.httpServer).post('/auth/login').send({ providerName: 'email', credentials: { email: EMAIL, password: PLATFORM_PW }, tenantId: acmeId })).status).toBeGreaterThanOrEqual(400);
    });
});

// ───────────────────────────── #39 ─────────────────────────────
const infra = setupRealInfra();
describe.skipIf(!DOCKER_AVAILABLE)('#39 deleteUser(id, manager) inside a caller transaction (Postgres, database sessions)', () => {
    let h: TestAppHandle;
    beforeAll(async () => {
        h = await infra.bootInstance({ session: { storageType: 'database' } } as any);
    }, 120_000);

    it('finishes when the user has a session, and removes user and sessions on commit', async () => {
        const res = await signup(h, 'del-commit@test.local');
        const user = (await users(h).findOne({ where: { email: 'del-commit@test.local' } }))!;
        const sessions = h.get(DataSource).getRepository(NestAuthSession);
        expect(await sessions.count({ where: { userId: user.id } })).toBeGreaterThan(0);

        const service = h.get<UserService>(UserService);
        const done = h.get(DataSource).transaction((manager) => service.deleteUser(user.id!, manager));
        const outcome = await Promise.race([done.then(() => 'finished'), new Promise((r) => setTimeout(() => r('hung'), 15_000))]);
        expect(outcome).toBe('finished');
        expect(await users(h).findOne({ where: { id: user.id } })).toBeNull();
        expect(await sessions.count({ where: { userId: user.id } })).toBe(0);
        expect((await get(h, '/auth/me', tokenOf(res.body))).status).toBe(401);
    }, 60_000);

    it('leaves the user and the sessions in place when the transaction is rolled back', async () => {
        const res = await signup(h, 'del-rollback@test.local');
        const user = (await users(h).findOne({ where: { email: 'del-rollback@test.local' } }))!;
        const service = h.get<UserService>(UserService);
        await expect(h.get(DataSource).transaction(async (manager) => {
            await service.deleteUser(user.id!, manager);
            throw new Error('roll back');
        })).rejects.toThrow('roll back');
        expect(await users(h).findOne({ where: { id: user.id } })).not.toBeNull();
        expect(await h.get(DataSource).getRepository(NestAuthSession).count({ where: { userId: user.id } })).toBeGreaterThan(0);
        expect((await get(h, '/auth/me', tokenOf(res.body))).status).toBe(200);
    }, 60_000);

    it('without a manager, sessions are still revoked as before', async () => {
        const res = await signup(h, 'del-plain@test.local');
        const user = (await users(h).findOne({ where: { email: 'del-plain@test.local' } }))!;
        await h.get<UserService>(UserService).deleteUser(user.id!);
        expect((await get(h, '/auth/me', tokenOf(res.body))).status).toBe(401);
    }, 60_000);
});

// ─────────────────── #40 #41 #42 #44 #46 #47 #50 ───────────────────
describe('#40–#50 single-tenant app', () => {
    let h: TestAppHandle;
    beforeAll(async () => {
        h = await bootTestApp({
            extraControllers: [ProbeController],
            nestAuth: {
                phoneAuth: { enabled: true },
                mfa: { enabled: true, allowUserToggle: true, methods: ['email'] },
                mustChangePassword: { enforce: true },
                authorization: { plainForbiddenMessage: true },
                session: { accessTokenValidity: '2s' },
            } as any,
        });
    }, 60_000);
    afterAll(async () => h?.close());

    it('#40 updatePhone(null) / updateEmail(null) clear the column and free the value', async () => {
        await signup(h, 'clear@test.local', { phone: '+15550004040' });
        const user = (await users(h).findOne({ where: { email: 'clear@test.local' } }))!;
        await user.updatePhone(null);
        expect((await users(h).findOne({ where: { id: user.id } }))!.phone ?? null).toBeNull();
        // The number is free for somebody else.
        expect((await post(h, '/auth/signup', { email: 'takes-phone@test.local', phone: '+15550004040', password: PW })).status).toBeLessThan(300);

        const other = (await users(h).findOne({ where: { email: 'takes-phone@test.local' } }))!;
        await other.updateEmail(null as any);
        expect((await users(h).findOne({ where: { id: other.id } }))!.email ?? null).toBeNull();
        expect((await post(h, '/auth/signup', { email: 'takes-phone@test.local', password: PW })).status).toBeLessThan(300);
    });

    it('#40 called on an entity read earlier, it changes nothing but its own fields', async () => {
        await signup(h, 'stale@test.local', { phone: '+15550004041' });
        const stale = (await users(h).findOne({ where: { email: 'stale@test.local' } }))!;
        // Something else changes the row after `stale` was read.
        await users(h).update({ id: stale.id }, { email: 'fresh@test.local', mustChangePassword: true } as any);
        await stale.updatePhone('+15550004042');
        const now = (await users(h).findOne({ where: { id: stale.id } }))!;
        expect(now.phone).toBe('+15550004042');
        expect(now.email).toBe('fresh@test.local');       // not written back to stale@
        expect(now.mustChangePassword).toBe(true);
        await users(h).update({ id: stale.id }, { mustChangePassword: false } as any);
    });

    it('#41 the session that turns MFA on keeps working after its token is renewed; a new sign-in is challenged', async () => {
        const res = await signup(h, 'mfa-on@test.local');
        await users(h).update({ email: 'mfa-on@test.local' }, { emailVerifiedAt: new Date() });
        const toggle = await post(h, '/auth/mfa/toggle', { enabled: true }, tokenOf(res.body));
        expect(toggle.status, JSON.stringify(toggle.body)).toBeLessThan(300);

        const renewed = await post(h, '/auth/refresh-token', { refreshToken: refreshOf(res.body) });
        expect(renewed.status, JSON.stringify(renewed.body)).toBeLessThan(300);
        const after = await get(h, '/probe/open', tokenOf(renewed.body));
        expect(after.status, JSON.stringify(after.body)).toBe(200);

        const fresh = await login(h, 'mfa-on@test.local');
        expect(fresh.body.isRequiresMfa).toBe(true);
        expect((await get(h, '/probe/open', tokenOf(fresh.body))).status).toBe(401);
    });

    it('#42 a refused request keeps its code but does not name the permission', async () => {
        const res = await signup(h, 'plain403@test.local');
        const refused = await get(h, '/probe/needs', tokenOf(res.body));
        expect(refused.status).toBe(403);
        expect(refused.body.code).toMatch(/MISSING_REQUIRED_PERMISSIONS|NO_ROLES_ASSIGNED/);
        expect(JSON.stringify(refused.body)).not.toContain('invoice.approve');
    });

    it('#44 with mustChangePassword.enforce, /auth/me still answers; other routes stay refused', async () => {
        const res = await signup(h, 'mustchange@test.local');
        await users(h).update({ email: 'mustchange@test.local' }, { mustChangePassword: true } as any);
        const token = tokenOf((await login(h, 'mustchange@test.local')).body)!;
        const me = await get(h, '/auth/me', token);
        expect(me.status, JSON.stringify(me.body)).toBe(200);
        expect(me.body.mustChangePassword).toBe(true);
        const other = await get(h, '/probe/open', token);
        expect(other.status).toBe(403);
        expect(other.body.code).toBe('MUST_CHANGE_PASSWORD');
        void res;
    });

    it('#46 a session stores the User-Agent as sent, and names Android / Edge / Opera correctly', async () => {
        const agents: Array<[string, string, string]> = [
            ['Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36', 'Chrome', 'Android'],
            ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0', 'Edge', 'Windows'],
            ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36 OPR/111.0.0.0', 'Opera', 'Mac'],
            ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1', 'Safari', 'iOS'],
            ['Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0', 'Firefox', 'Linux'],
        ];
        await signup(h, 'agents@test.local');
        const user = (await users(h).findOne({ where: { email: 'agents@test.local' } }))!;
        const sessions = h.get(DataSource).getRepository(NestAuthSession);
        for (const [ua, browser, os] of agents) {
            await login(h, 'agents@test.local', PW, { 'User-Agent': ua });
            const row = (await sessions.find({ where: { userId: user.id } })).find((s) => s.userAgent === ua);
            expect(row, `a session with the exact header for ${browser}/${os}`).toBeTruthy();
            expect(row!.deviceName).toBe(`${browser} - ${os}`);
        }
    });

    it('#46 a very long User-Agent does not break sign-in (stored up to the column length)', async () => {
        await signup(h, 'long-agent@test.local');
        const res = await login(h, 'long-agent@test.local', PW, { 'User-Agent': 'X'.repeat(900) });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        const user = (await users(h).findOne({ where: { email: 'long-agent@test.local' } }))!;
        const rows = await h.get(DataSource).getRepository(NestAuthSession).find({ where: { userId: user.id } });
        expect(Math.max(...rows.map((r) => (r.userAgent ?? '').length))).toBe(255);
    });

    it('#47 logout with an expired access token ends the session through the refresh token', async () => {
        const res = await signup(h, 'expired-logout@test.local');
        const access = tokenOf(res.body)!;
        const refresh = refreshOf(res.body)!;
        await new Promise((r) => setTimeout(r, 2_300)); // the 2s access token is now expired
        expect((await get(h, '/probe/open', access)).status).toBe(401);

        // No credential at all: nothing ended, and the answer says so.
        const nothing = await post(h, '/auth/logout', {});
        expect(nothing.status).toBe(200);
        expect(nothing.body.sessionEnded).toBe(false);
        expect((await post(h, '/auth/refresh-token', { refreshToken: refresh })).status).toBeLessThan(300);

        const again = await signup(h, 'expired-logout-2@test.local');
        await new Promise((r) => setTimeout(r, 2_300));
        const out = await post(h, '/auth/logout', { refreshToken: refreshOf(again.body) }, tokenOf(again.body));
        expect(out.status).toBe(200);
        expect(out.body.sessionEnded).toBe(true);
        // The session is gone on the server: its refresh token no longer renews.
        expect((await post(h, '/auth/refresh-token', { refreshToken: refreshOf(again.body) })).status).toBeGreaterThanOrEqual(400);

        // A forged or non-refresh token ends nothing.
        const live = await signup(h, 'expired-logout-3@test.local');
        expect((await post(h, '/auth/logout', { refreshToken: tokenOf(live.body) })).body.sessionEnded).toBe(false);
        expect((await post(h, '/auth/logout', { refreshToken: 'not.a.token' })).body.sessionEnded).toBe(false);
        expect((await get(h, '/auth/me', tokenOf(live.body))).status).toBe(200);
    }, 30_000);

    it('#50 passwordChangedAt is set by signup, change and reset, and by nothing else', async () => {
        const events = attachEventCapture(h);
        const res = await signup(h, 'pwdate@test.local');
        const at = async () => (await users(h).findOne({ where: { email: 'pwdate@test.local' } }))!.passwordChangedAt;
        const first = await at();
        expect(first).toBeTruthy();
        expect((await get(h, '/auth/me', tokenOf(res.body))).body.passwordChangedAt).toBeTruthy();

        // Another update does not move it.
        await new Promise((r) => setTimeout(r, 1_100));
        const user = (await users(h).findOne({ where: { email: 'pwdate@test.local' } }))!;
        await h.get<UserService>(UserService).updateUser(user.id!, { metadata: { a: 1 } } as any);
        expect(new Date((await at())!).getTime()).toBe(new Date(first!).getTime());

        // A change moves it.
        const fresh = tokenOf((await login(h, 'pwdate@test.local')).body)!;
        const changed = await post(h, '/auth/change-password', { currentPassword: PW, newPassword: 'Changed!Pass34' }, fresh);
        expect(changed.status, JSON.stringify(changed.body)).toBeLessThan(300);
        const second = await at();
        expect(new Date(second!).getTime()).toBeGreaterThan(new Date(first!).getTime());

        // A reset moves it.
        await new Promise((r) => setTimeout(r, 1_100));
        await post(h, '/auth/forgot-password', { email: 'pwdate@test.local' });
        const ev: any = events.last(NestAuthEvents.PASSWORD_RESET_REQUESTED);
        const code = (ev?.payload?.payload ?? ev?.payload)?.code ?? (ev?.payload?.payload ?? ev?.payload)?.otp;
        const verified = await post(h, '/auth/verify-forgot-password-otp', { email: 'pwdate@test.local', code });
        const reset = await post(h, '/auth/reset-password', { token: verified.body.resetToken ?? verified.body.token, newPassword: 'Reset!Pass5678' });
        expect(reset.status, JSON.stringify({ verified: verified.body, reset: reset.body })).toBeLessThan(300);
        expect(new Date((await at())!).getTime()).toBeGreaterThan(new Date(second!).getTime());
    }, 30_000);
});

// ───────────────────────────── #51 #52 ─────────────────────────────
describe('#51 #52 rate limiting', () => {
    let h: TestAppHandle;
    /** A store that is a class instance: its `increment` is on the prototype. */
    class CountingStore {
        readonly hits = new Map<string, { count: number; resetAt: number }>();
        increment(key: string, windowMs: number) {
            const hit = this.hits.get(key) ?? { count: 0, resetAt: Date.now() + windowMs };
            hit.count += 1;
            this.hits.set(key, hit);
            return hit;
        }
    }
    const store = new CountingStore();

    beforeAll(async () => {
        h = await bootTestApp({
            extraControllers: [RateController],
            nestAuth: {
                security: {
                    rateLimit: {
                        enabled: true,
                        keyBy: 'identifier',
                        store,
                        buckets: { lookup: { windowMs: 60_000, max: 2 }, countMe: { windowMs: 60_000, max: 2 }, signup: { windowMs: 60_000, max: 1000 }, login: { windowMs: 60_000, max: 1000 } },
                    },
                },
            } as any,
        });
    }, 60_000);
    afterAll(async () => h?.close());

    it('#51 a class instance works as the store', async () => {
        expect((await get(h, '/probe/lookup?code=first')).status).toBe(200);
        expect([...store.hits.keys()].some((k) => k.startsWith('lookup:'))).toBe(true);
    });

    it('#51 two signed-in users behind one address have separate counts', async () => {
        const a = tokenOf((await signup(h, 'rl-a@test.local')).body)!;
        const b = tokenOf((await signup(h, 'rl-b@test.local')).body)!;
        expect((await post(h, '/probe/count-me', {}, a)).status).toBe(201);
        expect((await post(h, '/probe/count-me', {}, a)).status).toBe(201);
        expect((await post(h, '/probe/count-me', {}, a)).status).toBe(429);   // a is over its limit
        expect((await post(h, '/probe/count-me', {}, b)).status).toBe(201);   // b is not
        // Adding a made-up email to the body does not escape the caller's own count.
        expect((await post(h, '/probe/count-me', { email: 'someone-else@test.local' }, a)).status).toBe(429);
        // A forged token does not get a counter of its own: it falls back to the IP.
        const forged = 'eyJhbGciOiJIUzI1NiJ9.' + Buffer.from(JSON.stringify({ sub: 'made-up' })).toString('base64url') + '.x';
        await post(h, '/probe/count-me', {}, forged);
        expect([...store.hits.keys()].some((k) => k.includes('made-up'))).toBe(false);
    });

    it('#52 a public GET is limited by the key its route names, and falls back to the IP without it', async () => {
        expect((await get(h, '/probe/lookup?code=abc')).status).toBe(200);
        expect((await get(h, '/probe/lookup?code=abc')).status).toBe(200);
        expect((await get(h, '/probe/lookup?code=abc')).status).toBe(429);
        expect((await get(h, '/probe/lookup?code=xyz')).status).toBe(200);    // another value, another count
        expect([...store.hits.keys()]).toContain('lookup:id:key:abc');

        // No value: counted by IP.
        const before = [...store.hits.keys()].filter((k) => k.startsWith('lookup:ip:')).length;
        await get(h, '/probe/lookup');
        expect([...store.hits.keys()].filter((k) => k.startsWith('lookup:ip:')).length).toBeGreaterThan(before - 1);
        expect([...store.hits.keys()].some((k) => k.startsWith('lookup:ip:'))).toBe(true);
    });
});
