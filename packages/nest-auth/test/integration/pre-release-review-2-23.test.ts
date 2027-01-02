/**
 * Findings of the whole-package review before 2.23.0. Each test was written to
 * fail on 2.22.0 first.
 *
 * NO MOCKS — real NestJS app, real DB, real HTTP. One app per describe.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Controller, Get, Req } from '@nestjs/common';
import request from 'supertest';
import speakeasy from 'speakeasy';
import { DataSource, IsNull } from 'typeorm';
import { bootTestApp, type TestAppHandle } from '../helpers/boot-test-app';
import { attachEventCapture, type EventCapture } from '../helpers/event-capture';
import { Auth } from '../../src/lib/core/decorators/auth.decorator';
import { NestAuthRoles } from '../../src/lib/core/decorators/role.decorator';
import { NestAuthPermissions } from '../../src/lib/core/decorators/permissions.decorator';
import { RoleService } from '../../src';
import { PermissionService } from '../../src/lib/permission/services/permission.service';
import { NestAuthUserAccess } from '../../src/lib/user/entities/user-access.entity';
import { NestAuthOTP } from '../../src/lib/auth/entities/otp.entity';
import { NestAuthUser } from '../../src/lib/user/entities/user.entity';

const PW = 'ReviewPass!1word';

@Controller('review')
class ReviewController {
    @Get('protected')
    @Auth()
    protectedRoute() {
        return { ok: true };
    }

    @Get('optional')
    @Auth(true)
    optionalRoute(@Req() req: any) {
        return { userId: req.user?.id ?? null };
    }

    @Get('manager-only')
    @Auth()
    @NestAuthRoles(['manager'])
    managerOnly() {
        return { ok: true };
    }

    @Get('reports')
    @Auth()
    @NestAuthPermissions(['reports.view'])
    reports() {
        return { ok: true };
    }
}

const tokenOf = (body: any): string => body?.accessToken ?? body?.tokens?.accessToken;
const subOf = (token: string): string =>
    JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).sub;
const get = (handle: TestAppHandle, path: string, token: string) =>
    request(handle.httpServer).get(path).set('Authorization', `Bearer ${token}`);

describe('passwordless code: expires and has a wrong-try limit', () => {
    let handle: TestAppHandle;
    let events: EventCapture;

    beforeAll(async () => {
        handle = await bootTestApp({
            nestAuth: { passwordless: { enabled: true, allowSignUp: true } } as any,
        });
        events = attachEventCapture(handle);
    }, 60_000);
    afterAll(async () => { await handle?.close(); });

    const send = (identifier: string) =>
        request(handle.httpServer).post('/auth/passwordless/send').send({ identifier, channel: 'email' });
    const login = (identifier: string, code: string) =>
        request(handle.httpServer).post('/auth/login').send({
            providerName: 'passwordless',
            credentials: { identifier, channels: ['email'], code },
        });

    it('a right code after too many wrong tries is refused', async () => {
        const email = 'pl-tries@test.local';
        expect((await send(email)).status).toBeLessThan(300);
        const code = events.lastPasswordlessCode()!;
        const wrong = code === '000000' ? '111111' : '000000';

        for (let i = 0; i < 6; i++) {
            expect((await login(email, wrong)).status).toBeGreaterThanOrEqual(400);
        }
        const res = await login(email, code);
        expect(res.status, res.body?.message).toBeGreaterThanOrEqual(400);
        expect(tokenOf(res.body)).toBeUndefined();
    });

    it('an expired code is refused', async () => {
        const email = 'pl-expired@test.local';
        expect((await send(email)).status).toBeLessThan(300);
        const code = events.lastPasswordlessCode()!;

        const repo = handle.get(DataSource).getRepository(NestAuthOTP);
        const rows = await repo.find({ order: { createdAt: 'DESC' }, take: 1 });
        await repo.update({ id: rows[0].id }, { expiresAt: new Date(Date.now() - 60_000) });

        const res = await login(email, code);
        expect(res.status, res.body?.message).toBeGreaterThanOrEqual(400);
        expect(tokenOf(res.body)).toBeUndefined();
    });

    it('asking for a new code again and again does not give endless tries', async () => {
        const email = 'pl-resend@test.local';
        for (let round = 0; round < 4; round++) {
            expect((await send(email)).status).toBeLessThan(300);
            const code = events.lastPasswordlessCode()!;
            const wrong = code === '000000' ? '111111' : '000000';
            for (let i = 0; i < 4; i++) {
                expect((await login(email, wrong)).status).toBeGreaterThanOrEqual(400);
            }
        }
        expect((await send(email)).status).toBeLessThan(300);
        const res = await login(email, events.lastPasswordlessCode()!);
        expect(res.status, res.body?.message).toBeGreaterThanOrEqual(400);
        expect(tokenOf(res.body)).toBeUndefined();
    });

    it('a fresh right code still signs the person in', async () => {
        const email = 'pl-ok@test.local';
        expect((await send(email)).status).toBeLessThan(300);
        const res = await login(email, events.lastPasswordlessCode()!);
        expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
        expect(tokenOf(res.body)).toBeTypeOf('string');
    });
});

describe('mfa.required: the guard holds a session that has not passed the second step', () => {
    let handle: TestAppHandle;
    let events: EventCapture;

    beforeAll(async () => {
        handle = await bootTestApp({
            extraControllers: [ReviewController],
            nestAuth: { mfa: { enabled: true, required: true, methods: ['email'] } } as any,
        });
        events = attachEventCapture(handle);
    }, 60_000);
    afterAll(async () => { await handle?.close(); });

    it('password only: the token is refused on a guarded route, and is nobody on an optional one', async () => {
        const email = 'mfa-required@test.local';
        const signup = await request(handle.httpServer).post('/auth/signup').send({ email, password: PW });
        expect(signup.status, JSON.stringify(signup.body)).toBeLessThan(300);

        const login = await request(handle.httpServer).post('/auth/login').send({
            providerName: 'email',
            credentials: { email, password: PW },
        });
        expect(login.status, JSON.stringify(login.body)).toBeLessThan(300);
        expect(login.body.isRequiresMfa).toBe(true);
        const pending = tokenOf(login.body);

        const guarded = await get(handle, '/review/protected', pending);
        expect(guarded.status).toBe(401);
        expect(guarded.body.code).toBe('MFA_REQUIRED');

        const optional = await get(handle, '/review/optional', pending);
        expect(optional.status).toBe(200);
        expect(optional.body.userId).toBeNull();

        // Server-side checks (the Next.js helpers) are told the sign-in is not finished.
        const verify = await get(handle, '/auth/verify-session', pending);
        expect(verify.status).toBe(200);
        expect(verify.body.mfaPending).toBe(true);
    });

    it('after the code, the same person gets in', async () => {
        const email = 'mfa-required-ok@test.local';
        await request(handle.httpServer).post('/auth/signup').send({ email, password: PW });
        const login = await request(handle.httpServer).post('/auth/login').send({
            providerName: 'email',
            credentials: { email, password: PW },
        });
        const pending = tokenOf(login.body);

        const challenge = await request(handle.httpServer)
            .post('/auth/mfa/challenge')
            .set('Authorization', `Bearer ${pending}`)
            .send({ method: 'email' });
        expect(challenge.status, JSON.stringify(challenge.body)).toBeLessThan(300);
        const code = events.all().map((e: any) => e.payload?.code ?? e.payload?.payload?.code).filter(Boolean).pop();
        expect(code, events.all().map((e) => e.name).join(', ')).toBeTruthy();

        const verify = await request(handle.httpServer)
            .post('/auth/mfa/verify')
            .set('Authorization', `Bearer ${pending}`)
            .send({ method: 'email', otp: code });
        expect(verify.status, JSON.stringify(verify.body)).toBeLessThan(300);
        const full = tokenOf(verify.body);

        expect((await get(handle, '/review/protected', full)).status).toBe(200);

        // A renewed token keeps the passed second step.
        const refreshed = await request(handle.httpServer)
            .post('/auth/refresh-token')
            .send({ refreshToken: verify.body.refreshToken ?? verify.body.tokens?.refreshToken });
        expect(refreshed.status, JSON.stringify(refreshed.body)).toBeLessThan(300);
        expect((await get(handle, '/review/protected', tokenOf(refreshed.body))).status).toBe(200);
    });
});

describe('a switched-off role gives no permissions', () => {
    let handle: TestAppHandle;

    beforeAll(async () => {
        handle = await bootTestApp({
            extraControllers: [ReviewController],
            nestAuth: { authorization: { liveSessionRoles: { ttl: 0 } } } as any,
        });
    }, 60_000);
    afterAll(async () => { await handle?.close(); });

    it('role and permission both stop, for the open session and after a new sign-in', async () => {
        const email = 'inactive-role@test.local';
        const signup = await request(handle.httpServer).post('/auth/signup').send({ email, password: PW });
        const token = tokenOf(signup.body);
        const userId = subOf(token);

        await handle.get(PermissionService).createPermission({ name: 'reports.view' });
        const roles = handle.get(RoleService);
        const role = await roles.createRole('manager', null, null, false, ['reports.view']);
        const access = await NestAuthUserAccess.findOne({ where: { userId, tenantId: IsNull() } });
        await access!.assignRoles([role.id]);

        expect((await get(handle, '/review/manager-only', token)).status).toBe(200);
        expect((await get(handle, '/review/reports', token)).status).toBe(200);

        await roles.updateRole(role.id, { isActive: false } as any);

        expect((await get(handle, '/review/manager-only', token)).status).toBe(403);
        expect((await get(handle, '/review/reports', token)).status).toBe(403);

        const login = await request(handle.httpServer).post('/auth/login').send({
            providerName: 'email',
            credentials: { email, password: PW },
        });
        const fresh = tokenOf(login.body);
        expect((await get(handle, '/review/reports', fresh)).status).toBe(403);

        const me = await get(handle, '/auth/me', fresh);
        expect(me.status).toBe(200);
        expect(JSON.stringify(me.body.permissions ?? [])).not.toContain('reports.view');
    });
});

describe('a passwordless sign-in of someone with their own MFA on', () => {
    let handle: TestAppHandle;
    let events: EventCapture;

    beforeAll(async () => {
        handle = await bootTestApp({
            extraControllers: [ReviewController],
            nestAuth: { passwordless: { enabled: true }, mfa: { enabled: true, methods: ['email'] } } as any,
        });
        events = attachEventCapture(handle);
    }, 60_000);
    afterAll(async () => { await handle?.close(); });

    it('the answer asks for the second step (it said no, and every request was then refused)', async () => {
        const email = 'own-mfa@test.local';
        await request(handle.httpServer).post('/auth/signup').send({ email, password: PW });
        await handle.get(DataSource).getRepository(NestAuthUser).update({ email }, { isMfaEnabled: true });

        await request(handle.httpServer).post('/auth/passwordless/send').send({ identifier: email, channel: 'email' });
        const login = await request(handle.httpServer).post('/auth/login').send({
            providerName: 'passwordless',
            credentials: { identifier: email, channels: ['email'], code: events.lastPasswordlessCode() },
        });
        expect(login.status, login.body?.message).toBeLessThan(300);
        expect(login.body.isRequiresMfa).toBe(true);
        const guarded = await get(handle, '/review/protected', tokenOf(login.body));
        expect(guarded.status).toBe(401);
        expect(guarded.body.code).toBe('MFA_REQUIRED');
    });

    it('someone with MFA off is signed in at once', async () => {
        const email = 'no-mfa@test.local';
        await request(handle.httpServer).post('/auth/signup').send({ email, password: PW });
        await request(handle.httpServer).post('/auth/passwordless/send').send({ identifier: email, channel: 'email' });
        const login = await request(handle.httpServer).post('/auth/login').send({
            providerName: 'passwordless',
            credentials: { identifier: email, channels: ['email'], code: events.lastPasswordlessCode() },
        });
        expect(login.body.isRequiresMfa).toBe(false);
        expect((await get(handle, '/review/protected', tokenOf(login.body))).status).toBe(200);
    });
});

describe('someone holding only the password', () => {
    let handle: TestAppHandle;

    beforeAll(async () => {
        handle = await bootTestApp({
            extraControllers: [ReviewController],
            nestAuth: { mfa: { enabled: true, methods: ['totp'], allowUserToggle: true } } as any,
        });
    }, 60_000);
    afterAll(async () => { await handle?.close(); });

    const post = (path: string, token: string, body: any = {}) =>
        request(handle.httpServer).post(path).set('Authorization', `Bearer ${token}`).send(body);

    /** An account with an authenticator app, and a sign-in that stopped at the second step. */
    async function pendingSession(email: string): Promise<{ pending: string; secret: string }> {
        const signup = await request(handle.httpServer).post('/auth/signup').send({ email, password: PW });
        const token = tokenOf(signup.body);
        const setup = await post('/auth/mfa/setup-totp', token);
        const secret: string = setup.body.secret;
        const verified = await post('/auth/mfa/verify-totp-setup', token, {
            secret, otp: speakeasy.totp({ secret, encoding: 'base32' }),
        });
        expect(verified.status, verified.body?.message).toBeLessThan(300);
        await handle.get(DataSource).getRepository(NestAuthUser).update({ email }, { isMfaEnabled: true });

        const login = await request(handle.httpServer).post('/auth/login').send({
            providerName: 'email', credentials: { email, password: PW },
        });
        expect(login.body.isRequiresMfa).toBe(true);
        return { pending: tokenOf(login.body), secret };
    }

    it('cannot change the password before the second step', async () => {
        const { pending } = await pendingSession('pw-only-change@test.local');
        const res = await post('/auth/change-password', pending, { currentPassword: PW, newPassword: 'Another!Pass2word' });
        expect(res.status).toBe(401);
        expect(res.body.code).toBe('MFA_REQUIRED');

        const still = await request(handle.httpServer).post('/auth/login').send({
            providerName: 'email', credentials: { email: 'pw-only-change@test.local', password: PW },
        });
        expect(still.status).toBeLessThan(300);
    });

    it('cannot keep guessing the authenticator code: the tries run out, and then even the right code waits', async () => {
        const { pending, secret } = await pendingSession('pw-only-guess@test.local');
        const right = speakeasy.totp({ secret, encoding: 'base32' });
        const wrong = right === '000000' ? '111111' : '000000';

        for (let i = 0; i < 10; i++) {
            const res = await post('/auth/mfa/verify', pending, { method: 'totp', otp: wrong });
            expect(res.status).toBe(401);
        }
        const blocked = await post('/auth/mfa/verify', pending, { method: 'totp', otp: speakeasy.totp({ secret, encoding: 'base32' }) });
        expect(blocked.status).toBe(429);
        expect(blocked.body.code).toBe('RATE_LIMITED');
    });

    it('removing the last authenticator turns MFA off instead of locking the person out', async () => {
        const email = 'last-device@test.local';
        const { pending, secret } = await pendingSession(email);
        const full = tokenOf((await post('/auth/mfa/verify', pending, { method: 'totp', otp: speakeasy.totp({ secret, encoding: 'base32' }) })).body);

        const devices = await get(handle, '/auth/mfa/devices', full);
        const removed = await request(handle.httpServer)
            .delete(`/auth/mfa/devices/${devices.body[0].id}`)
            .set('Authorization', `Bearer ${full}`);
        expect(removed.status, removed.body?.message).toBeLessThan(300);

        const again = await request(handle.httpServer).post('/auth/login').send({
            providerName: 'email', credentials: { email, password: PW },
        });
        expect(again.body.isRequiresMfa).toBe(false);
        expect((await get(handle, '/review/protected', tokenOf(again.body))).status).toBe(200);
    });

    it('a few wrong codes do not get in the way of the right one', async () => {
        const { pending, secret } = await pendingSession('few-wrong@test.local');
        for (let i = 0; i < 3; i++) {
            expect((await post('/auth/mfa/verify', pending, { method: 'totp', otp: '000001' })).status).toBe(401);
        }
        const ok = await post('/auth/mfa/verify', pending, { method: 'totp', otp: speakeasy.totp({ secret, encoding: 'base32' }) });
        expect(ok.status, ok.body?.message).toBeLessThan(300);
        expect((await get(handle, '/review/protected', tokenOf(ok.body))).status).toBe(200);
    });
});

describe('mfa.required with no way to pass the second step yet', () => {
    let handle: TestAppHandle;

    beforeAll(async () => {
        handle = await bootTestApp({
            extraControllers: [ReviewController],
            nestAuth: { mfa: { enabled: true, required: true, methods: ['totp'] } } as any,
        });
    }, 60_000);
    afterAll(async () => { await handle?.close(); });

    it('the person is let in to set one up, and the answer does not send them to a code screen', async () => {
        const email = 'no-method@test.local';
        await request(handle.httpServer).post('/auth/signup').send({ email, password: PW });
        const login = await request(handle.httpServer).post('/auth/login').send({
            providerName: 'email', credentials: { email, password: PW },
        });
        expect(login.status, login.body?.message).toBeLessThan(300);
        expect(login.body.isRequiresMfa).toBe(false);
        const token = tokenOf(login.body);
        expect((await get(handle, '/review/protected', token)).status).toBe(200);
        const verify = await get(handle, '/auth/verify-session', token);
        expect(verify.body.mfaPending).toBeUndefined();
    });
});
