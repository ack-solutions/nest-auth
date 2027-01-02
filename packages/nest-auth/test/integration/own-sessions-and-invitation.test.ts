/**
 * A person's own sessions ("your devices"), and `registration.requireInvitation`.
 *
 * NO MOCKS: a real app and database. The social provider is a real
 * `SocialAuthProvider` subclass that reads its subject from the token.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { bootTestApp, type TestAppHandle } from '../helpers/boot-test-app';
import { attachEventCapture, type EventCapture } from '../helpers/event-capture';
import { SocialAuthProvider } from '../../src/lib/core/providers/social-auth.provider';
import type { AuthProviderUser } from '../../src/lib/core/providers/base-auth.provider';
import { NestAuthUser } from '../../src/lib/user/entities/user.entity';
import { AccessKeyService } from '../../src/lib/user/services/access-key.service';
import { InviteService, NestAuthEvents, TenantService } from '../../src';
import { NestAuthUserAccessStatusEnum, TenantModeEnum } from '@ackplus/nest-auth-contracts';
import { NestAuthUserAccess } from '../../src/lib/user/entities/user-access.entity';

const PW = 'Sessions!Pass12';
const tokenOf = (body: any): string | undefined => body?.accessToken ?? body?.tokens?.accessToken;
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
const del = (h: TestAppHandle, path: string, token?: string) => {
    const r = request(h.httpServer).delete(path);
    if (token) r.set('Authorization', `Bearer ${token}`);
    return r;
};
const users = (h: TestAppHandle) => h.get(DataSource).getRepository(NestAuthUser);
const login = (h: TestAppHandle, email: string, agent?: string) => {
    const r = request(h.httpServer).post('/auth/login');
    if (agent) r.set('User-Agent', agent);
    return r.send({ providerName: 'email', credentials: { email, password: PW } });
};

/** A social provider whose token is `"<subject>|<email>"`. */
class TestSsoProvider extends SocialAuthProvider {
    providerName = 'test-sso';
    skipMfa = false;
    getRequiredFields(): string[] {
        return ['token'];
    }
    async validate(credentials: { token?: string }): Promise<AuthProviderUser | null> {
        const [sub, email] = String(credentials?.token ?? '').split('|');
        if (!sub || !email) return null;
        return { userId: sub, email, emailVerified: true, metadata: { name: 'Test Person' } } as AuthProviderUser;
    }
}
const sso = (h: TestAppHandle, token: string) =>
    post(h, '/auth/login', { providerName: 'test-sso', credentials: { token }, createUserIfNotExists: true });

// ---------------------------------------------------------------------------
describe('a person lists and ends their own sessions', () => {
    let h: TestAppHandle;
    const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
    const PHONE = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';

    beforeAll(async () => {
        h = await bootTestApp({ nestAuth: { mfa: { enabled: true, allowUserToggle: true, methods: ['email'] } } as any });
    }, 60_000);
    afterAll(async () => h?.close());

    it('the list shows each device, marks this one, and holds no token', async () => {
        await post(h, '/auth/signup', { email: 'devices@test.local', password: PW });
        const laptop = tokenOf((await login(h, 'devices@test.local', CHROME)).body)!;
        const phone = tokenOf((await login(h, 'devices@test.local', PHONE)).body)!;

        const fromLaptop = await get(h, '/auth/sessions', laptop);
        expect(fromLaptop.status, JSON.stringify(fromLaptop.body)).toBe(200);
        expect(fromLaptop.body).toHaveLength(3); // signup, laptop, phone
        expect(fromLaptop.body.filter((s: any) => s.current)).toHaveLength(1);
        expect(fromLaptop.body[0]).toMatchObject({ current: true, deviceName: 'Chrome - Mac', userAgent: CHROME });
        expect(fromLaptop.body.map((s: any) => s.deviceName)).toContain('Chrome - Android');
        for (const key of ['refreshToken', 'data', 'accessToken', 'userId']) {
            expect(JSON.stringify(fromLaptop.body)).not.toContain(`"${key}"`);
        }
        // The phone sees the same devices, with itself as the current one.
        const fromPhone = await get(h, '/auth/sessions', phone);
        expect(fromPhone.body.find((s: any) => s.current).deviceName).toBe('Chrome - Android');
        expect((await get(h, '/auth/sessions')).status).toBe(401);
    });

    it('ending one session signs that device out and leaves the others', async () => {
        await post(h, '/auth/signup', { email: 'lost-phone@test.local', password: PW });
        const laptop = tokenOf((await login(h, 'lost-phone@test.local', CHROME)).body)!;
        const phone = tokenOf((await login(h, 'lost-phone@test.local', PHONE)).body)!;
        const phoneSession = (await get(h, '/auth/sessions', laptop)).body.find((s: any) => s.deviceName === 'Chrome - Android');

        const ended = await del(h, `/auth/sessions/${phoneSession.id}`, laptop);
        expect(ended.status, JSON.stringify(ended.body)).toBe(200);
        expect(ended.body.revoked).toBe(1);
        expect((await get(h, '/auth/me', phone)).status).toBe(401);
        expect((await get(h, '/auth/me', laptop)).status).toBe(200);
        expect((await get(h, '/auth/sessions', laptop)).body.some((s: any) => s.id === phoneSession.id)).toBe(false);
        // Ending it again, or an id that was never there, answers the same.
        expect((await del(h, `/auth/sessions/${phoneSession.id}`, laptop)).body.code).toBe('SESSION_NOT_FOUND');
        expect((await del(h, '/auth/sessions/not-a-session', laptop)).status).toBe(404);
    });

    it('nobody can see or end another person\'s sessions', async () => {
        const mine = tokenOf((await post(h, '/auth/signup', { email: 'mine@test.local', password: PW })).body)!;
        const theirs = tokenOf((await post(h, '/auth/signup', { email: 'theirs@test.local', password: PW })).body)!;
        const theirSession = (await get(h, '/auth/sessions', theirs)).body[0];
        const myList = (await get(h, '/auth/sessions', mine)).body;
        expect(myList.some((s: any) => s.id === theirSession.id)).toBe(false);

        const attempt = await del(h, `/auth/sessions/${theirSession.id}`, mine);
        expect(attempt.status).toBe(404);
        expect(attempt.body.code).toBe('SESSION_NOT_FOUND'); // the same answer as for an id that does not exist
        expect((await get(h, '/auth/me', theirs)).status).toBe(200);
    });

    it('"end all other sessions" keeps this one', async () => {
        await post(h, '/auth/signup', { email: 'others@test.local', password: PW });
        const a = tokenOf((await login(h, 'others@test.local', CHROME)).body)!;
        const b = tokenOf((await login(h, 'others@test.local', PHONE)).body)!;
        const res = await post(h, '/auth/sessions/revoke-others', {}, a);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body.revoked).toBe(2); // the signup session and b
        expect((await get(h, '/auth/me', b)).status).toBe(401);
        expect((await get(h, '/auth/me', a)).status).toBe(200);
        expect((await get(h, '/auth/sessions', a)).body).toHaveLength(1);
    });

    it('ending the current session signs this device out', async () => {
        const token = tokenOf((await post(h, '/auth/signup', { email: 'self@test.local', password: PW })).body)!;
        const current = (await get(h, '/auth/sessions', token)).body.find((s: any) => s.current);
        expect((await del(h, `/auth/sessions/${current.id}`, token)).status).toBe(200);
        expect((await get(h, '/auth/me', token)).status).toBe(401);
    });

    it('a session still waiting for its MFA code, and an API key, cannot manage sessions', async () => {
        const full = tokenOf((await post(h, '/auth/signup', { email: 'guarded@test.local', password: PW })).body)!;
        const user = (await users(h).findOne({ where: { email: 'guarded@test.local' } }))!;
        const key = await h.get(AccessKeyService).createAccessKey(user.id!, 'ci');
        const apiKey = `ApiKey ${key.publicKey}.${key.privateKey}`;
        expect((await request(h.httpServer).get('/auth/sessions').set('Authorization', apiKey)).status).toBe(403);
        expect((await request(h.httpServer).post('/auth/sessions/revoke-others').set('Authorization', apiKey).send({})).status).toBe(403);

        await users(h).update({ id: user.id }, { isMfaEnabled: true });
        const pending = await login(h, 'guarded@test.local');
        expect(pending.body.isRequiresMfa).toBe(true);
        const half = tokenOf(pending.body)!;
        expect((await get(h, '/auth/sessions', half)).status).toBe(401);
        expect((await post(h, '/auth/sessions/revoke-others', {}, half)).status).toBe(401);
        // Nothing was ended: the full session from signup is still listed for itself.
        await users(h).update({ id: user.id }, { isMfaEnabled: false });
        expect((await get(h, '/auth/me', full)).status).toBe(200);
    });
});

// ---------------------------------------------------------------------------
describe('registration.requireInvitation — an account is made only by accepting an invitation', () => {
    let h: TestAppHandle;
    let events: EventCapture;
    beforeAll(async () => {
        h = await bootTestApp({
            nestAuth: {
                registration: { requireInvitation: true },
                passwordless: { enabled: true, allowSignUp: true },
                invite: { enabled: true, acceptWith: 'password' },
                customAuthProviders: [new TestSsoProvider()],
            } as any,
        });
        events = attachEventCapture(h);
    }, 60_000);
    afterAll(async () => h?.close());

    it('every self-service way to make an account is refused with INVITATION_REQUIRED', async () => {
        const signup = await post(h, '/auth/signup', { email: 'walkin@test.local', password: PW });
        expect(signup.status).toBe(403);
        expect(signup.body.code).toBe('INVITATION_REQUIRED');

        // A one-time code for an address with no account: no account is made, and the
        // answer is the same as for an address that has one, so it tells nothing.
        const code = await post(h, '/auth/passwordless/send', { channel: 'email', identifier: 'walkin-otp@test.local' });
        expect(code.status).toBeLessThan(300);
        expect(events.last(NestAuthEvents.PASSWORDLESS_CODE_REQUESTED)).toBeFalsy();

        const social = await sso(h, 'sub-walkin|walkin-sso@test.local');
        expect(social.status).toBe(403);
        expect(social.body.code).toBe('INVITATION_REQUIRED');

        expect(await users(h).count()).toBe(0);
        expect((await get(h, '/auth/client-config')).body.registration.requireInvitation).toBe(true);
    });

    it('an invited person gets in, and can then sign in every way', async () => {
        await h.get(InviteService).createInvite({ email: 'invited@test.local' });
        const ev: any = events.last(NestAuthEvents.USER_INVITED);
        const key = (ev.payload.payload ?? ev.payload).key;
        const check = await post(h, '/auth/invite/check', { email: 'invited@test.local', key });
        const accept = await post(h, '/auth/invite/accept', { acceptanceToken: check.body.acceptanceToken, password: PW });
        expect(accept.status, JSON.stringify(accept.body)).toBe(200);

        // An existing account signs in as always: the rule is only about making accounts.
        expect(tokenOf((await login(h, 'invited@test.local')).body)).toBeTruthy();
        const known = await post(h, '/auth/passwordless/send', { channel: 'email', identifier: 'invited@test.local' });
        const unknown = await post(h, '/auth/passwordless/send', { channel: 'email', identifier: 'nobody@test.local' });
        expect(known.status).toBeLessThan(300);
        expect(unknown.status).toBe(known.status);
        expect(unknown.body).toEqual(known.body);
        expect(events.last(NestAuthEvents.PASSWORDLESS_CODE_REQUESTED)).toBeTruthy(); // the known address did get a code
        // A first social sign-in links to the invited account (the provider verified the email); it makes no new one.
        const linked = await sso(h, 'sub-invited|invited@test.local');
        expect(linked.status, JSON.stringify(linked.body)).toBe(200);
        expect(await users(h).count()).toBe(1);
    });
});

// ---------------------------------------------------------------------------
describe('registration.enabled: false also closes a first social sign-in', () => {
    let h: TestAppHandle;
    beforeAll(async () => {
        h = await bootTestApp({ nestAuth: { registration: { enabled: false }, customAuthProviders: [new TestSsoProvider()] } as any });
    }, 60_000);
    afterAll(async () => h?.close());

    it('a stranger with a provider account cannot make an account', async () => {
        const res = await sso(h, 'sub-stranger|stranger@test.local');
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('REGISTRATION_DISABLED');
        expect(await users(h).count()).toBe(0);
    });
});

// ---------------------------------------------------------------------------
describe('registration open (default) — a first social sign-in still makes an account', () => {
    let h: TestAppHandle;
    beforeAll(async () => {
        h = await bootTestApp({ nestAuth: { customAuthProviders: [new TestSsoProvider()] } as any });
    }, 60_000);
    afterAll(async () => h?.close());

    it('unchanged', async () => {
        const res = await sso(h, 'sub-new|new-sso@test.local');
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(tokenOf(res.body)).toBeTruthy();
        expect((await post(h, '/auth/signup', { email: 'open@test.local', password: PW })).status).toBeLessThan(300);
    });
});

// ---------------------------------------------------------------------------
describe('a suspended member cannot let themselves back in at sign-in', () => {
    let h: TestAppHandle;
    let tenantId: string;
    beforeAll(async () => {
        h = await bootTestApp({ nestAuth: { tenant: { enabled: true, mode: TenantModeEnum.SHARED } } as any });
        tenantId = (await h.get<TenantService>(TenantService).createTenant({ slug: 'acme', name: 'Acme' })).id!;
    }, 60_000);
    afterAll(async () => h?.close());

    it('createUserIfNotExists does not turn an inactive membership back on', async () => {
        await post(h, '/auth/signup', { email: 'suspended@test.local', password: PW, tenantId });
        const user = (await users(h).findOne({ where: { email: 'suspended@test.local' } }))!;
        const accesses = h.get(DataSource).getRepository(NestAuthUserAccess);
        await accesses.update({ userId: user.id, tenantId }, { status: NestAuthUserAccessStatusEnum.INACTIVE });

        const attempt = await post(h, '/auth/login', {
            providerName: 'email', credentials: { email: 'suspended@test.local', password: PW }, tenantId, createUserIfNotExists: true,
        });
        expect(attempt.status, JSON.stringify(attempt.body)).toBeGreaterThanOrEqual(400);
        expect(tokenOf(attempt.body)).toBeUndefined();
        const row = (await accesses.findOne({ where: { userId: user.id, tenantId } }))!;
        expect(row.status).toBe(NestAuthUserAccessStatusEnum.INACTIVE);

        // An active member still signs in.
        await accesses.update({ userId: user.id, tenantId }, { status: NestAuthUserAccessStatusEnum.ACTIVE });
        const ok = await post(h, '/auth/login', { providerName: 'email', credentials: { email: 'suspended@test.local', password: PW }, tenantId });
        expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    });
});
