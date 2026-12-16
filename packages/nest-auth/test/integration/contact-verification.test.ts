/**
 * Contact verification (GitHub #26–#30).
 *
 *   #26 verify without a session (verificationToken, server-side methods)
 *   #27 policy: none / email / phone / any / all, appliesFrom
 *   #28 one verification state in login, signup, /me, 403, client-config
 *   #29 sendOnSignup
 *   #30 MFA on verified contacts only, without locking anyone out
 *
 * Plus the security properties around them: codes bound to the contact,
 * contact change voids codes / tokens / the verified flag, attempt cap,
 * replay, token type confusion, tenant isolation.
 *
 * NO MOCKS — real Nest app, real sqljs DB, real HTTP. One app per describe
 * (AuthConfigService keeps the last booted app's options).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Controller, Get } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { NestAuthMFAMethodEnum, TenantModeEnum } from '@ackplus/nest-auth-contracts';
import { bootTestApp, type TestAppHandle } from '../helpers/boot-test-app';
import { attachEventCapture, type EventCapture } from '../helpers/event-capture';
import { Auth } from '../../src/lib/core/decorators/auth.decorator';
import { NestAuthUser } from '../../src/lib/user/entities/user.entity';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AccessKeyService } from '../../src/lib/user/services/access-key.service';
import {
    NestAuthEvents,
    TenantService,
    UserService,
    VerificationService,
    evaluateVerification,
    resolveVerificationPolicy,
} from '../../src';

@Controller('protected-ping')
class ProtectedPingController {
    @Get()
    @Auth()
    ping() {
        return { ok: true };
    }
}

const PW = 'Verify!Pass1';
const tokenOf = (body: any): string | undefined => body?.accessToken ?? body?.tokens?.accessToken;
const users = (h: TestAppHandle) => h.get(DataSource).getRepository(NestAuthUser);
const ping = (h: TestAppHandle, token: string) => request(h.httpServer).get('/protected-ping').set('Authorization', `Bearer ${token}`);
const post = (h: TestAppHandle, path: string, body: Record<string, unknown>, token?: string) => {
    const r = request(h.httpServer).post(path);
    if (token) r.set('Authorization', `Bearer ${token}`);
    return r.send(body);
};

function boot(nestAuth: Record<string, unknown>): Promise<TestAppHandle> {
    return bootTestApp({ nestAuth: nestAuth as any, extraControllers: [ProtectedPingController] });
}

// ---------------------------------------------------------------------------
describe('#27 policy evaluation (pure)', () => {
    const p = (require: any, appliesFrom?: string) => resolveVerificationPolicy({ registration: { verification: { require, appliesFrom } } } as any);
    const u = (o: Partial<{ email: string; phone: string; ev: boolean; pv: boolean; createdAt: string }>) => ({
        email: o.email ?? null, phone: o.phone ?? null, emailVerified: !!o.ev, phoneVerified: !!o.pv, createdAt: o.createdAt,
    });

    it('none never requires anything', () => {
        expect(evaluateVerification(p('none'), u({ email: 'a@b.c' })).required).toBe(false);
    });

    it('email: a verified phone does NOT satisfy it', () => {
        const s = evaluateVerification(p('email'), u({ email: 'a@b.c', phone: '+1', pv: true }));
        expect(s).toMatchObject({ required: true, pending: ['email'], missing: [] });
    });

    it('phone: an email-only user is told the phone is missing', () => {
        expect(evaluateVerification(p('phone'), u({ email: 'a@b.c', ev: true }))).toMatchObject({ required: true, pending: [], missing: ['phone'] });
    });

    it('any: either verified contact is enough; unverified ones are pending, never asked to add a new one', () => {
        expect(evaluateVerification(p('any'), u({ phone: '+1', pv: true })).required).toBe(false);
        expect(evaluateVerification(p('any'), u({ email: 'a@b.c' }))).toMatchObject({ required: true, pending: ['email'], missing: [] });
    });

    it('all: both are needed', () => {
        expect(evaluateVerification(p('all'), u({ email: 'a@b.c', ev: true, phone: '+1' }))).toMatchObject({ required: true, pending: ['phone'] });
        expect(evaluateVerification(p('all'), u({ email: 'a@b.c', ev: true, phone: '+1', pv: true })).required).toBe(false);
    });

    it('appliesFrom: older accounts are exempt, newer ones are not, and nobody is marked verified', () => {
        const pol = p('email', '2026-06-01T00:00:00Z');
        const old = evaluateVerification(pol, u({ email: 'a@b.c', createdAt: '2026-01-01T00:00:00Z' }));
        expect(old).toMatchObject({ required: false, pending: ['email'] });
        expect(evaluateVerification(pol, u({ email: 'a@b.c', createdAt: '2026-07-01T00:00:00Z' })).required).toBe(true);
    });

    it('requireVerifiedEmail: true keeps meaning email, and cannot be weakened by phone / any / none', () => {
        expect(resolveVerificationPolicy({ registration: { requireVerifiedEmail: true } } as any).policy).toBe('email');
        expect(resolveVerificationPolicy({ registration: { requireVerifiedEmail: true, verification: { require: 'all' } } } as any).policy).toBe('all');
        for (const require of ['phone', 'any', 'none']) {
            expect(() => resolveVerificationPolicy({ registration: { requireVerifiedEmail: true, verification: { require } } } as any), require).toThrow(/requireVerifiedEmail/);
        }
        expect(() => resolveVerificationPolicy({ registration: { verification: { require: 'sometimes' } } } as any)).toThrow();
        expect(() => resolveVerificationPolicy({ registration: { verification: { require: 'email', appliesFrom: 'not a date' } } } as any)).toThrow();
    });
});

describe('#27 a conflicting policy fails at startup', () => {
    it('refuses requireVerifiedEmail: true with require: phone', async () => {
        await expect(boot({ registration: { requireVerifiedEmail: true, verification: { require: 'phone' } } })).rejects.toThrow(/requireVerifiedEmail/);
    });
});

// ---------------------------------------------------------------------------
describe('#27 #28 email policy (requireVerifiedEmail: true) — unchanged behaviour, plus the state', () => {
    let h: TestAppHandle;
    let events: EventCapture;
    beforeAll(async () => {
        h = await boot({ registration: { requireVerifiedEmail: true } });
        events = attachEventCapture(h);
    }, 60_000);
    afterAll(async () => h?.close());

    it('signup and login carry the state; the guard still answers EMAIL_NOT_VERIFIED with the state', async () => {
        const signup = await post(h, '/auth/signup', { email: 'gate@test.local', password: PW });
        expect(signup.body.verification).toEqual({ required: true, policy: 'email', pending: ['email'], missing: [] });

        const login = await post(h, '/auth/login', { providerName: 'email', credentials: { email: 'gate@test.local', password: PW } });
        expect(login.body.verification?.required).toBe(true);

        const blocked = await ping(h, tokenOf(login.body)!);
        expect(blocked.status).toBe(403);
        expect(blocked.body.code).toBe('EMAIL_NOT_VERIFIED');
        expect(blocked.body.verification ?? blocked.body.details?.verification).toMatchObject({ required: true, pending: ['email'] });

        const me = await request(h.httpServer).get('/auth/me').set('Authorization', `Bearer ${tokenOf(login.body)}`);
        expect(me.body.verification).toMatchObject({ required: true, policy: 'email' });
    });

    it('an API key acts as its owner: blocked while the owner is unverified, as before', async () => {
        const signup = await post(h, '/auth/signup', { email: 'key-owner@test.local', password: PW });
        const user = (await users(h).findOne({ where: { email: 'key-owner@test.local' } }))!;
        const key = await h.get(AccessKeyService).createAccessKey(user.id, 'ci');
        const byKey = () => request(h.httpServer).get('/protected-ping').set('Authorization', `ApiKey ${key.publicKey}.${key.privateKey}`);
        const blocked = await byKey();
        expect(blocked.status).toBe(403);
        expect(blocked.body.code).toBe('EMAIL_NOT_VERIFIED');

        const token = tokenOf(signup.body)!;
        await post(h, '/auth/send-email-verification', {}, token);
        await post(h, '/auth/verify-email', { code: events.lastEmailVerificationCode() }, token);
        expect((await byKey()).status).toBe(200);
    });

    it('a case-only email change keeps the email verified (same mailbox, same code binding)', async () => {
        await post(h, '/auth/signup', { email: 'case@test.local', password: PW });
        const user = (await users(h).findOne({ where: { email: 'case@test.local' } }))!;
        await users(h).update({ id: user.id }, { emailVerifiedAt: new Date() });
        await h.get(UserService).updateUser(user.id, { email: 'Case@Test.local' });
        expect((await users(h).findOne({ where: { id: user.id } }))!.emailVerifiedAt).not.toBeNull();
    });

    it('the signed-in flow verifies and unblocks', async () => {
        const signup = await post(h, '/auth/signup', { email: 'flow@test.local', password: PW });
        const token = tokenOf(signup.body)!;
        expect((await post(h, '/auth/send-email-verification', {}, token)).status).toBeLessThan(300);
        const verify = await post(h, '/auth/verify-email', { code: events.lastEmailVerificationCode() }, token);
        expect(verify.status, JSON.stringify(verify.body)).toBeLessThan(300);
        expect((await ping(h, token)).status).toBe(200);
        const me = await request(h.httpServer).get('/auth/me').set('Authorization', `Bearer ${token}`);
        expect(me.body.verification).toEqual({ required: false, policy: 'email', pending: [], missing: [] });
    });

    it('client-config exposes the policy', async () => {
        const cfg = await request(h.httpServer).get('/auth/client-config');
        expect(cfg.body.registration.verification).toEqual({ policy: 'email', sendOnSignup: false });
    });

    it('a code is single use, and capped by attempts', async () => {
        const signup = await post(h, '/auth/signup', { email: 'cap@test.local', password: PW });
        const token = tokenOf(signup.body)!;
        await post(h, '/auth/send-email-verification', {}, token);
        const code = events.lastEmailVerificationCode()!;
        for (let i = 0; i < 5; i++) {
            const wrong = await post(h, '/auth/verify-email', { code: code === '000000' ? '111111' : '000000' }, token);
            expect(wrong.status).toBe(400);
        }
        // The cap deleted the code: even the right one is refused now.
        const late = await post(h, '/auth/verify-email', { code }, token);
        expect(late.status).toBe(400);
        expect(late.body.code).toBe('VERIFICATION_CODE_INVALID');

        await post(h, '/auth/send-email-verification', {}, token);
        const fresh = events.lastEmailVerificationCode()!;
        expect((await post(h, '/auth/verify-email', { code: fresh }, token)).status).toBeLessThan(300);
        const replay = await post(h, '/auth/verify-email', { code: fresh }, token);
        expect(replay.status).toBe(400);
        expect(replay.body.code).toBe('EMAIL_ALREADY_VERIFIED');
    });

    it('changing the email voids the old code and resets the verified flag', async () => {
        const signup = await post(h, '/auth/signup', { email: 'change@test.local', password: PW });
        const token = tokenOf(signup.body)!;
        const id = (await users(h).findOne({ where: { email: 'change@test.local' } }))!.id;

        await post(h, '/auth/send-email-verification', {}, token);
        const oldCode = events.lastEmailVerificationCode()!;
        await h.get(UserService).updateUser(id, { email: 'changed@test.local' });
        const voided = await post(h, '/auth/verify-email', { code: oldCode }, token);
        expect(voided.status).toBe(400);
        expect(voided.body.code).toBe('VERIFICATION_CODE_INVALID');

        // Verified, then changed again: the new address is not verified.
        await post(h, '/auth/send-email-verification', {}, token);
        expect((await post(h, '/auth/verify-email', { code: events.lastEmailVerificationCode() }, token)).status).toBeLessThan(300);
        await h.get(UserService).updateUser(id, { email: 'changed-again@test.local' });
        expect((await users(h).findOne({ where: { id } }))!.emailVerifiedAt).toBeNull();
        expect((await ping(h, token)).status).toBe(403);

        // An explicit verified date in the update is kept.
        await h.get(UserService).updateUser(id, { email: 'admin-set@test.local', emailVerifiedAt: new Date() });
        expect((await users(h).findOne({ where: { id } }))!.emailVerifiedAt).not.toBeNull();
    });

    it('a phone-only signup is refused (it could never meet the policy), not created blocked for good', async () => {
        // phoneAuth is off here, so the refusal comes from the provider check or the policy; either way no account.
        const before = await users(h).count();
        const res = await post(h, '/auth/signup', { phone: '+15550001111', password: PW });
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(await users(h).count()).toBe(before);
    });
});

// ---------------------------------------------------------------------------
describe('#27 phone policy — a verified email does not count', () => {
    let h: TestAppHandle;
    let events: EventCapture;
    beforeAll(async () => {
        h = await boot({ phoneAuth: { enabled: true }, registration: { verification: { require: 'phone' } } });
        events = attachEventCapture(h);
    }, 60_000);
    afterAll(async () => h?.close());

    it('VERIFICATION_REQUIRED until the phone is verified', async () => {
        const signup = await post(h, '/auth/signup', { email: 'p1@test.local', phone: '+15550002222', password: PW });
        const token = tokenOf(signup.body)!;
        expect(signup.body.verification).toMatchObject({ required: true, policy: 'phone', pending: ['phone'] });

        await post(h, '/auth/send-email-verification', {}, token);
        await post(h, '/auth/verify-email', { code: events.lastEmailVerificationCode() }, token);
        const still = await ping(h, token);
        expect(still.status).toBe(403);
        expect(still.body.code).toBe('VERIFICATION_REQUIRED');

        await post(h, '/auth/send-phone-verification', {}, token);
        expect((await post(h, '/auth/verify-phone', { code: events.lastPhoneVerificationCode() }, token)).status).toBeLessThan(300);
        expect((await ping(h, token)).status).toBe(200);
    });

    it('an email-only signup is refused with CONTACT_REQUIRED and creates nothing', async () => {
        const before = await users(h).count();
        const res = await post(h, '/auth/signup', { email: 'no-phone@test.local', password: PW });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('CONTACT_REQUIRED');
        expect(await users(h).count()).toBe(before);
    });

    it('an email code can never verify the phone', async () => {
        const signup = await post(h, '/auth/signup', { email: 'p2@test.local', phone: '+15550003333', password: PW });
        const token = tokenOf(signup.body)!;
        await post(h, '/auth/send-email-verification', {}, token);
        const res = await post(h, '/auth/verify-phone', { code: events.lastEmailVerificationCode() }, token);
        expect(res.status).toBe(400);
    });
});

describe('#27 any / all policies', () => {
    let h: TestAppHandle;
    let events: EventCapture;
    beforeAll(async () => {
        h = await boot({ phoneAuth: { enabled: true }, registration: { verification: { require: 'all' } } });
        events = attachEventCapture(h);
    }, 60_000);
    afterAll(async () => h?.close());

    it('all: blocked until both are verified', async () => {
        const signup = await post(h, '/auth/signup', { email: 'all@test.local', phone: '+15550004444', password: PW });
        const token = tokenOf(signup.body)!;
        await post(h, '/auth/send-email-verification', {}, token);
        await post(h, '/auth/verify-email', { code: events.lastEmailVerificationCode() }, token);
        expect((await ping(h, token)).status).toBe(403);
        await post(h, '/auth/send-phone-verification', {}, token);
        await post(h, '/auth/verify-phone', { code: events.lastPhoneVerificationCode() }, token);
        expect((await ping(h, token)).status).toBe(200);
    });

    it('all: a signup without a phone is refused', async () => {
        const res = await post(h, '/auth/signup', { email: 'all-no-phone@test.local', password: PW });
        expect(res.body.code).toBe('CONTACT_REQUIRED');
        expect(res.body.missing ?? res.body.details?.missing).toEqual(['phone']);
    });
});

describe('#27 any policy', () => {
    let h: TestAppHandle;
    let events: EventCapture;
    beforeAll(async () => {
        h = await boot({ phoneAuth: { enabled: true }, registration: { verification: { require: 'any' } } });
        events = attachEventCapture(h);
    }, 60_000);
    afterAll(async () => h?.close());

    it('either verified contact unblocks; a phone-only user is not locked out', async () => {
        const signup = await post(h, '/auth/signup', { phone: '+15550005555', password: PW });
        expect(signup.status, JSON.stringify(signup.body)).toBeLessThan(300);
        const token = tokenOf(signup.body)!;
        expect(signup.body.verification).toMatchObject({ required: true, policy: 'any', pending: ['phone'], missing: [] });
        await post(h, '/auth/send-phone-verification', {}, token);
        await post(h, '/auth/verify-phone', { code: events.lastPhoneVerificationCode() }, token);
        expect((await ping(h, token)).status).toBe(200);
    });
});

// ---------------------------------------------------------------------------
describe('#27 appliesFrom — existing users are not blocked', () => {
    let h: TestAppHandle;
    beforeAll(async () => {
        h = await boot({ registration: { verification: { require: 'email', appliesFrom: '2026-06-01T00:00:00Z' } } });
    }, 60_000);
    afterAll(async () => h?.close());

    it('an account created before the date passes; one created after is blocked', async () => {
        const oldSignup = await post(h, '/auth/signup', { email: 'old@test.local', password: PW });
        await users(h).update({ email: 'old@test.local' }, { createdAt: new Date('2026-01-01T00:00:00Z') } as any);
        const oldLogin = await post(h, '/auth/login', { providerName: 'email', credentials: { email: 'old@test.local', password: PW } });
        expect(oldLogin.body.verification).toMatchObject({ required: false, pending: ['email'] });
        expect((await ping(h, tokenOf(oldLogin.body)!)).status).toBe(200);
        // Not marked verified.
        expect((await users(h).findOne({ where: { email: 'old@test.local' } }))!.emailVerifiedAt).toBeNull();
        void oldSignup;

        const newSignup = await post(h, '/auth/signup', { email: 'new@test.local', password: PW });
        expect((await ping(h, tokenOf(newSignup.body)!)).status).toBe(403);
    });
});

// ---------------------------------------------------------------------------
describe('#26 verify without a session (signup without auto-login)', () => {
    let h: TestAppHandle;
    let events: EventCapture;
    beforeAll(async () => {
        h = await boot({
            phoneAuth: { enabled: true },
            registration: { autoLoginAfterSignup: false, verification: { require: 'email' } },
        });
        events = attachEventCapture(h);
    }, 60_000);
    afterAll(async () => h?.close());

    it('signup hands out a verificationToken; send + verify work with it and no session', async () => {
        const signup = await post(h, '/auth/signup', { email: 'nosession@test.local', password: PW });
        expect(tokenOf(signup.body)).toBeFalsy();
        const vt = signup.body.verification?.verificationToken;
        expect(vt, JSON.stringify(signup.body)).toBeTruthy();

        const send = await post(h, '/auth/send-email-verification', { verificationToken: vt });
        expect(send.status, JSON.stringify(send.body)).toBeLessThan(300);
        const verify = await post(h, '/auth/verify-email', { verificationToken: vt, code: events.lastEmailVerificationCode() });
        expect(verify.status, JSON.stringify(verify.body)).toBeLessThan(300);
        const user = await users(h).findOne({ where: { email: 'nosession@test.local' } });
        expect(user!.emailVerifiedAt).not.toBeNull();
        expect(events.last(NestAuthEvents.EMAIL_VERIFIED)).toBeTruthy();

        const login = await post(h, '/auth/login', { providerName: 'email', credentials: { email: 'nosession@test.local', password: PW } });
        expect((await ping(h, tokenOf(login.body)!)).status).toBe(200);
    });

    it('no session and no token → 401; a forged or tampered token → VERIFICATION_TOKEN_INVALID', async () => {
        expect((await post(h, '/auth/send-email-verification', {})).status).toBe(401);
        const bad = await post(h, '/auth/send-email-verification', { verificationToken: 'not-a-token' });
        expect(bad.status).toBe(401);
        expect(bad.body.code).toBe('VERIFICATION_TOKEN_INVALID');

        const signup = await post(h, '/auth/signup', { email: 'tamper@test.local', password: PW });
        const vt: string = signup.body.verification.verificationToken;
        const [hd, body, sig] = vt.split('.');
        const claims = JSON.parse(Buffer.from(body, 'base64url').toString());
        const forged = `${hd}.${Buffer.from(JSON.stringify({ ...claims, sub: '00000000-0000-0000-0000-000000000000' })).toString('base64url')}.${sig}`;
        expect((await post(h, '/auth/send-email-verification', { verificationToken: forged })).body.code).toBe('VERIFICATION_TOKEN_INVALID');
    });

    it('the token is not an access token, and an access token is not a verification token', async () => {
        const signup = await post(h, '/auth/signup', { email: 'confuse@test.local', password: PW });
        const vt: string = signup.body.verification.verificationToken;
        expect((await ping(h, vt)).status).toBe(401);

        await users(h).update({ email: 'confuse@test.local' }, { emailVerifiedAt: new Date() });
        const login = await post(h, '/auth/login', { providerName: 'email', credentials: { email: 'confuse@test.local', password: PW } });
        const asTicket = await post(h, '/auth/send-email-verification', { verificationToken: tokenOf(login.body) });
        expect(asTicket.body.code).toBe('VERIFICATION_TOKEN_INVALID');
    });

    it('a token for one user is refused while signed in as another', async () => {
        const a = await post(h, '/auth/signup', { email: 'tok-a@test.local', password: PW });
        await post(h, '/auth/signup', { email: 'tok-b@test.local', password: PW });
        await users(h).update({ email: 'tok-b@test.local' }, { emailVerifiedAt: new Date() });
        const loginB = await post(h, '/auth/login', { providerName: 'email', credentials: { email: 'tok-b@test.local', password: PW } });
        const res = await post(h, '/auth/send-email-verification', { verificationToken: a.body.verification.verificationToken }, tokenOf(loginB.body));
        expect(res.body.code).toBe('VERIFICATION_TOKEN_INVALID');
    });

    it('changing the email voids the token', async () => {
        const signup = await post(h, '/auth/signup', { email: 'tok-change@test.local', password: PW });
        const vt = signup.body.verification.verificationToken;
        const id = (await users(h).findOne({ where: { email: 'tok-change@test.local' } }))!.id;
        await h.get(UserService).updateUser(id, { email: 'tok-changed@test.local' });
        const res = await post(h, '/auth/send-email-verification', { verificationToken: vt });
        expect(res.body.code).toBe('VERIFICATION_TOKEN_INVALID');
    });

    it('server-side: issueVerificationToken / sendVerificationCode / confirmVerificationCode', async () => {
        const vs = h.get(VerificationService);
        await post(h, '/auth/signup', { email: 'server@test.local', phone: '+15550006666', password: PW });
        const id = (await users(h).findOne({ where: { email: 'server@test.local' } }))!.id;

        await vs.sendVerificationCode(id, 'phone');
        await expect(vs.confirmVerificationCode(id, 'phone', '000000')).rejects.toMatchObject({ response: { code: 'VERIFICATION_CODE_INVALID' } });
        await vs.confirmVerificationCode(id, 'phone', events.lastPhoneVerificationCode()!);
        expect((await users(h).findOne({ where: { id } }))!.phoneVerifiedAt).not.toBeNull();

        const vt = await vs.issueVerificationToken(id);
        expect((await post(h, '/auth/send-email-verification', { verificationToken: vt })).status).toBeLessThan(300);
    });
});

describe('#26 tenant isolation (ISOLATED, same email in two tenants)', () => {
    let h: TestAppHandle;
    let events: EventCapture;
    let a: string;
    let b: string;
    beforeAll(async () => {
        h = await boot({
            tenant: { enabled: true, mode: TenantModeEnum.ISOLATED },
            registration: { autoLoginAfterSignup: false, verification: { require: 'email' } },
        });
        events = attachEventCapture(h);
        const tenants = h.get(TenantService);
        a = (await tenants.createTenant({ slug: 'ta', name: 'A' })).id!;
        b = (await tenants.createTenant({ slug: 'tb', name: 'B' })).id!;
    }, 60_000);
    afterAll(async () => h?.close());

    it("verifying tenant A's account leaves tenant B's account unverified", async () => {
        const inA = await post(h, '/auth/signup', { email: 'iso@test.local', password: PW, tenantId: a });
        await post(h, '/auth/signup', { email: 'iso@test.local', password: PW, tenantId: b });
        const vt = inA.body.verification.verificationToken;
        await post(h, '/auth/send-email-verification', { verificationToken: vt });
        const ok = await post(h, '/auth/verify-email', { verificationToken: vt, code: events.lastEmailVerificationCode() });
        expect(ok.status, JSON.stringify(ok.body)).toBeLessThan(300);

        const all = await users(h).find({ where: { email: 'iso@test.local' } });
        expect(all.filter((x) => x.emailVerifiedAt).length).toBe(1);
    });
});

// ---------------------------------------------------------------------------
describe('#29 sendOnSignup', () => {
    let h: TestAppHandle;
    let events: EventCapture;
    let failNext = false;
    beforeAll(async () => {
        h = await boot({ registration: { verification: { require: 'email', sendOnSignup: true } } });
        events = attachEventCapture(h);
        h.get(EventEmitter2).on(NestAuthEvents.EMAIL_VERIFICATION_REQUESTED, () => {
            if (failNext) {
                failNext = false;
                throw new Error('mail server down');
            }
        });
    }, 60_000);
    afterAll(async () => h?.close());

    it('sends one code and says so', async () => {
        const before = events.matching(NestAuthEvents.EMAIL_VERIFICATION_REQUESTED).length;
        const res = await post(h, '/auth/signup', { email: 'auto@test.local', password: PW });
        expect(res.body.verification).toMatchObject({ required: true, sent: ['email'] });
        expect(events.matching(NestAuthEvents.EMAIL_VERIFICATION_REQUESTED).length - before).toBe(1);
        const token = tokenOf(res.body)!;
        expect((await post(h, '/auth/verify-email', { code: events.lastEmailVerificationCode() }, token)).status).toBeLessThan(300);
    });

    it('a failed delivery keeps the account, sends nothing twice, and the user can resend', async () => {
        failNext = true;
        const res = await post(h, '/auth/signup', { email: 'auto-fail@test.local', password: PW });
        expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
        expect(res.body.verification.sent).toBeUndefined();
        expect(await users(h).count({ where: { email: 'auto-fail@test.local' } })).toBe(1);

        const token = tokenOf(res.body)!;
        expect((await post(h, '/auth/send-email-verification', {}, token)).status).toBeLessThan(300);
        expect((await post(h, '/auth/verify-email', { code: events.lastEmailVerificationCode() }, token)).status).toBeLessThan(300);
    });

    it('a repeated signup is still refused as a duplicate', async () => {
        const res = await post(h, '/auth/signup', { email: 'auto@test.local', password: PW });
        expect(res.body.code).toBe('EMAIL_ALREADY_EXISTS');
    });
});

// ---------------------------------------------------------------------------
describe('#30 MFA on verified contacts only', () => {
    let h: TestAppHandle;
    let events: EventCapture;
    beforeAll(async () => {
        h = await boot({
            mfa: { enabled: true, allowUserToggle: true, methods: ['email', 'sms'], requireVerifiedContactForEnrollment: true },
            phoneAuth: { enabled: true },
        });
        events = attachEventCapture(h);
    }, 60_000);
    afterAll(async () => h?.close());

    const mfaCode = () => {
        const ev = events.last(NestAuthEvents.TWO_FACTOR_CODE_SENT) as any;
        return ev?.payload?.code ?? ev?.payload?.payload?.code;
    };

    it('turning MFA on with an unverified email is refused; after verifying it works', async () => {
        const signup = await post(h, '/auth/signup', { email: 'mfa-new@test.local', password: PW });
        const token = tokenOf(signup.body)!;
        const refused = await post(h, '/auth/mfa/toggle', { enabled: true }, token);
        expect(refused.status).toBe(403);
        expect(refused.body.code).toBe('MFA_CANNOT_ENABLE_WITHOUT_METHOD');

        await post(h, '/auth/send-email-verification', {}, token);
        await post(h, '/auth/verify-email', { code: events.lastEmailVerificationCode() }, token);
        expect((await post(h, '/auth/mfa/toggle', { enabled: true }, token)).status).toBeLessThan(300);
    });

    it('a user who already has MFA on with an unverified email keeps the challenge and can sign in', async () => {
        await post(h, '/auth/signup', { email: 'mfa-old@test.local', password: PW });
        await users(h).update({ email: 'mfa-old@test.local' }, { isMfaEnabled: true });

        const login = await post(h, '/auth/login', { providerName: 'email', credentials: { email: 'mfa-old@test.local', password: PW } });
        expect(login.body.isRequiresMfa).toBe(true);
        expect(login.body.mfaMethods).toEqual([NestAuthMFAMethodEnum.EMAIL]); // no phone → no SMS offered
        const pending = tokenOf(login.body)!;
        await post(h, '/auth/mfa/challenge', { method: NestAuthMFAMethodEnum.EMAIL }, pending);
        const verified = await post(h, '/auth/mfa/verify', { method: NestAuthMFAMethodEnum.EMAIL, otp: mfaCode() }, pending);
        expect(verified.status, JSON.stringify(verified.body)).toBeLessThan(300);
        // The correct code proved the address.
        expect((await users(h).findOne({ where: { email: 'mfa-old@test.local' } }))!.emailVerifiedAt).not.toBeNull();
    });

    it('an email MFA code entered as an SMS code is refused and does not verify the phone', async () => {
        await post(h, '/auth/signup', { email: 'mfa-cross@test.local', phone: '+15550007777', password: PW });
        await users(h).update({ email: 'mfa-cross@test.local' }, { isMfaEnabled: true });
        const login = await post(h, '/auth/login', { providerName: 'email', credentials: { email: 'mfa-cross@test.local', password: PW } });
        const pending = tokenOf(login.body)!;
        await post(h, '/auth/mfa/challenge', { method: NestAuthMFAMethodEnum.EMAIL }, pending);
        const crossed = await post(h, '/auth/mfa/verify', { method: NestAuthMFAMethodEnum.SMS, otp: mfaCode() }, pending);
        expect(crossed.status).toBeGreaterThanOrEqual(400);
        expect((await users(h).findOne({ where: { email: 'mfa-cross@test.local' } }))!.phoneVerifiedAt).toBeNull();
    });

    it('an MFA code sent before an email change cannot verify the new address', async () => {
        await post(h, '/auth/signup', { email: 'mfa-move@test.local', password: PW });
        const user = (await users(h).findOne({ where: { email: 'mfa-move@test.local' } }))!;
        await users(h).update({ id: user.id }, { isMfaEnabled: true });
        const login = await post(h, '/auth/login', { providerName: 'email', credentials: { email: 'mfa-move@test.local', password: PW } });
        const pending = tokenOf(login.body)!;
        await post(h, '/auth/mfa/challenge', { method: NestAuthMFAMethodEnum.EMAIL }, pending);
        const code = mfaCode();
        await h.get(UserService).updateUser(user.id, { email: 'mfa-moved@test.local' });
        const res = await post(h, '/auth/mfa/verify', { method: NestAuthMFAMethodEnum.EMAIL, otp: code }, pending);
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect((await users(h).findOne({ where: { id: user.id } }))!.emailVerifiedAt).toBeNull();
    });
});

describe('#30 a correct MFA email code lifts the verification block at once', () => {
    let h: TestAppHandle;
    let events: EventCapture;
    beforeAll(async () => {
        h = await boot({
            registration: { requireVerifiedEmail: true },
            mfa: { enabled: true, allowUserToggle: true, methods: ['email'] },
        });
        events = attachEventCapture(h);
    }, 60_000);
    afterAll(async () => h?.close());

    it('no stale cached "unverified" state after the MFA code proves the email', async () => {
        await post(h, '/auth/signup', { email: 'mfa-lift@test.local', password: PW });
        await users(h).update({ email: 'mfa-lift@test.local' }, { isMfaEnabled: true });
        const login = await post(h, '/auth/login', { providerName: 'email', credentials: { email: 'mfa-lift@test.local', password: PW } });
        const pending = tokenOf(login.body)!;
        await post(h, '/auth/mfa/challenge', { method: NestAuthMFAMethodEnum.EMAIL }, pending); // caches the unverified state
        const ev = events.last(NestAuthEvents.TWO_FACTOR_CODE_SENT) as any;
        const verified = await post(h, '/auth/mfa/verify', { method: NestAuthMFAMethodEnum.EMAIL, otp: ev?.payload?.code ?? ev?.payload?.payload?.code }, pending);
        expect(verified.status, JSON.stringify(verified.body)).toBeLessThan(300);
        expect(verified.body.verification?.required).toBe(false);
        expect((await ping(h, tokenOf(verified.body)!)).status).toBe(200);
    });
});

describe('#30 mfa.required users get a method list', () => {
    let h: TestAppHandle;
    beforeAll(async () => {
        h = await boot({ mfa: { enabled: true, required: true, methods: ['email'] } });
    }, 60_000);
    afterAll(async () => h?.close());

    it('mfaMethods is not empty for a required user who never turned MFA on', async () => {
        await post(h, '/auth/signup', { email: 'req@test.local', password: PW });
        const login = await post(h, '/auth/login', { providerName: 'email', credentials: { email: 'req@test.local', password: PW } });
        expect(login.body.isRequiresMfa).toBe(true);
        expect(login.body.mfaMethods).toEqual([NestAuthMFAMethodEnum.EMAIL]);
    });
});

describe('#30 option off — nothing changes', () => {
    let h: TestAppHandle;
    beforeAll(async () => {
        h = await boot({ mfa: { enabled: true, allowUserToggle: true, methods: ['email'] } });
    }, 60_000);
    afterAll(async () => h?.close());

    it('MFA can still be turned on with an unverified email', async () => {
        const signup = await post(h, '/auth/signup', { email: 'lenient@test.local', password: PW });
        expect((await post(h, '/auth/mfa/toggle', { enabled: true }, tokenOf(signup.body)!)).status).toBeLessThan(300);
    });
});

describe('no policy — responses unchanged', () => {
    let h: TestAppHandle;
    beforeAll(async () => {
        h = await boot({});
    }, 60_000);
    afterAll(async () => h?.close());

    it('no verification field anywhere, no block', async () => {
        const signup = await post(h, '/auth/signup', { email: 'plain@test.local', password: PW });
        expect(signup.body.verification).toBeUndefined();
        expect((await ping(h, tokenOf(signup.body)!)).status).toBe(200);
        const me = await request(h.httpServer).get('/auth/me').set('Authorization', `Bearer ${tokenOf(signup.body)}`);
        expect(me.body.verification).toBeUndefined();
        const cfg = await request(h.httpServer).get('/auth/client-config');
        expect(cfg.body.registration.verification).toBeUndefined();
    });
});
