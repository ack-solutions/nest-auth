/**
 * Passkey (WebAuthn) sign-in (`passkey.enabled`, GitHub #32).
 *
 * NO MOCKS: a real app and database, the real @simplewebauthn/server
 * verification, and a software authenticator (test/helpers/virtual-authenticator)
 * that produces real ES256 attestations and signatures.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { bootTestApp, type TestAppHandle } from '../helpers/boot-test-app';
import { attachEventCapture, type EventCapture } from '../helpers/event-capture';
import { VirtualAuthenticator } from '../helpers/virtual-authenticator';
import { InviteService, RoleService, UserService, NestAuthEvents } from '../../src';
import { AccessKeyService } from '../../src/lib/user/services/access-key.service';
import { SessionManagerService } from '../../src/lib/session/services/session-manager.service';
import { PasskeyService, passkeyConfigProblems } from '../../src/lib/auth/services/passkey.service';
import { NestAuthPasskey, NestAuthPasskeyChallenge } from '../../src/lib/auth/entities/passkey.entity';
import { NestAuthUser } from '../../src/lib/user/entities/user.entity';
import { PermissionService } from '../../src/lib/permission/services/permission.service';

const PW = 'Passkey!Pass1';
const ORIGIN = 'https://app.test.local';
const RP = 'test.local';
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
const repo = <T>(h: TestAppHandle, entity: new () => T) => h.get(DataSource).getRepository(entity as any);
const device = (over: Partial<ConstructorParameters<typeof VirtualAuthenticator>[0]> = {}) =>
    new VirtualAuthenticator({ origin: ORIGIN, rpId: RP, ...over });

async function signup(h: TestAppHandle, email: string): Promise<string> {
    const res = await post(h, '/auth/signup', { email, password: PW });
    if (res.status >= 300) throw new Error(JSON.stringify(res.body));
    return tokenOf(res.body)!;
}
/** Register a passkey for a signed-in user; returns the passkey view. */
async function register(h: TestAppHandle, token: string, auth: VirtualAuthenticator, label?: string) {
    const options = await post(h, '/auth/passkey/register/options', {}, token);
    expect(options.status, JSON.stringify(options.body)).toBe(200);
    const verify = await post(h, '/auth/passkey/register/verify', {
        challengeId: options.body.challengeId, response: auth.create(options.body.options), label,
    }, token);
    expect(verify.status, JSON.stringify(verify.body)).toBe(200);
    return verify.body;
}
async function login(h: TestAppHandle, auth: VirtualAuthenticator, overrides: Parameters<VirtualAuthenticator['get']>[1] = {}) {
    const options = await post(h, '/auth/passkey/login/options');
    return post(h, '/auth/passkey/login/verify', { challengeId: options.body.challengeId, response: auth.get(options.body.options, overrides) });
}

// ---------------------------------------------------------------------------
describe('passkeys — register, sign in, manage', () => {
    let h: TestAppHandle;
    let events: EventCapture;
    const audit: string[] = [];

    beforeAll(async () => {
        h = await bootTestApp({
            nestAuth: {
                passkey: { enabled: true, rpId: RP, origins: [ORIGIN] },
                mfa: { enabled: true, allowUserToggle: true, methods: ['email'] },
                audit: { enabled: true, onEvent: (e: any) => { audit.push(e.type); } },
            } as any,
        });
        events = attachEventCapture(h);
    }, 60_000);
    afterAll(async () => h?.close());

    it('a signed-in user registers a passkey and signs in with it, with no identifier', async () => {
        const token = await signup(h, 'ana@test.local');
        const auth = device();
        const passkey = await register(h, token, auth, 'MacBook');
        expect(passkey).toMatchObject({ label: 'MacBook', backedUp: false });
        expect(JSON.stringify(passkey)).not.toContain('publicKey');

        const res = await login(h, auth);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body.isRequiresMfa).toBe(false);
        const me = await get(h, '/auth/me', tokenOf(res.body));
        expect(me.body.email).toBe('ana@test.local');

        const list = await get(h, '/auth/passkeys', token);
        expect(list.body).toHaveLength(1);
        expect(list.body[0].lastUsedAt).toBeTruthy();
        // Only public material is stored.
        const row = (await repo(h, NestAuthPasskey).findOne({ where: { id: passkey.id } })) as NestAuthPasskey;
        expect(row.credentialId).toBe(auth.credentials[0].id);
    });

    it('client-config tells the app passkeys are available', async () => {
        expect((await get(h, '/auth/client-config')).body.passkey).toEqual({ enabled: true });
    });

    it('login options are the same for everyone and name no credentials', async () => {
        const a = await post(h, '/auth/passkey/login/options');
        const b = await post(h, '/auth/passkey/login/options', { email: 'ana@test.local' } as any);
        expect(a.status).toBe(200);
        for (const res of [a, b]) {
            expect(res.body.options.rpId).toBe(RP);
            expect(res.body.options.userVerification).toBe('required');
            expect(res.body.options.allowCredentials ?? []).toEqual([]);
        }
        expect(a.body.options.challenge).not.toBe(b.body.options.challenge);
    });

    it('a challenge is single use, and expires', async () => {
        const auth = device();
        await register(h, await signup(h, 'replay@test.local'), auth);

        const options = await post(h, '/auth/passkey/login/options');
        const body = { challengeId: options.body.challengeId, response: auth.get(options.body.options) };
        expect((await post(h, '/auth/passkey/login/verify', body)).status).toBe(200);
        const replay = await post(h, '/auth/passkey/login/verify', body);
        expect(replay.status).toBe(400);
        expect(replay.body.code).toBe('PASSKEY_CHALLENGE_INVALID');

        const late = await post(h, '/auth/passkey/login/options');
        await repo(h, NestAuthPasskeyChallenge).update({ id: late.body.challengeId }, { expiresAt: new Date(Date.now() - 1000) });
        const expired = await post(h, '/auth/passkey/login/verify', { challengeId: late.body.challengeId, response: auth.get(late.body.options) });
        expect(expired.body.code).toBe('PASSKEY_CHALLENGE_INVALID');
    });

    it('a wrong origin, a wrong relying party, a bad signature and an unknown passkey are all refused alike', async () => {
        const auth = device();
        await register(h, await signup(h, 'strict@test.local'), auth);
        events.clear();

        const wrongOrigin = await login(h, auth, { origin: 'https://evil.example' });
        const otherRp = await login(h, new VirtualAuthenticator({ origin: ORIGIN, rpId: 'evil.example' }).adopt(auth));
        const tampered = await login(h, auth, { tamper: true });
        const stranger = device();
        stranger.create({ user: { id: 'x' }, challenge: 'x' });
        const unknown = await login(h, stranger);
        for (const res of [wrongOrigin, otherRp, tampered, unknown]) {
            expect(res.status).toBe(401);
            expect(res.body.code).toBe('PASSKEY_VERIFICATION_FAILED');
            expect(tokenOf(res.body)).toBeUndefined();
        }
        expect(events.all().filter((e) => e.name === NestAuthEvents.LOGIN_FAILED).length).toBe(4);

        // Registration is held to the same origin.
        const token = await signup(h, 'strict2@test.local');
        const options = await post(h, '/auth/passkey/register/options', {}, token);
        const bad = await post(h, '/auth/passkey/register/verify', {
            challengeId: options.body.challengeId, response: device().create(options.body.options, { origin: 'https://evil.example' }),
        }, token);
        expect(bad.body.code).toBe('PASSKEY_VERIFICATION_FAILED');
        expect((await get(h, '/auth/passkeys', token)).body).toHaveLength(0);
    });

    it('user verification is required: a device that did not check the user is refused', async () => {
        const auth = device();
        const token = await signup(h, 'uv-required@test.local');
        await register(h, token, auth);
        auth.opts.userVerified = false;
        const res = await login(h, auth);
        expect(res.status).toBe(401);
        expect(res.body.code).toBe('PASSKEY_VERIFICATION_FAILED');

        // The same at registration.
        const options = await post(h, '/auth/passkey/register/options', {}, token);
        const reg = await post(h, '/auth/passkey/register/verify', { challengeId: options.body.challengeId, response: device({ userVerified: false }).create(options.body.options) }, token);
        expect(reg.body.code).toBe('PASSKEY_VERIFICATION_FAILED');
    });

    it('a signature counter that goes back is refused (a cloned key)', async () => {
        const auth = device({ counting: true });
        await register(h, await signup(h, 'counter@test.local'), auth);
        expect((await login(h, auth)).status).toBe(200); // counter 2
        expect((await login(h, auth)).status).toBe(200); // counter 3
        const cloned = await login(h, auth, { counter: 2 });
        expect(cloned.status).toBe(401);
        expect(cloned.body.code).toBe('PASSKEY_VERIFICATION_FAILED');
        expect((await login(h, auth)).status).toBe(200); // the real key still works
    });

    it('a challenge only answers the ceremony and the user it was made for', async () => {
        const tokenA = await signup(h, 'owner-a@test.local');
        const tokenB = await signup(h, 'owner-b@test.local');
        const auth = device();
        await register(h, tokenA, auth);

        // A's registration challenge, answered by B.
        const forA = await post(h, '/auth/passkey/register/options', {}, tokenA);
        const byB = await post(h, '/auth/passkey/register/verify', { challengeId: forA.body.challengeId, response: device().create(forA.body.options) }, tokenB);
        expect(byB.body.code).toBe('PASSKEY_CHALLENGE_INVALID');

        // A registration challenge used to sign in, and a sign-in challenge used to register.
        const reg = await post(h, '/auth/passkey/register/options', {}, tokenA);
        const asLogin = await post(h, '/auth/passkey/login/verify', { challengeId: reg.body.challengeId, response: auth.get(reg.body.options) });
        expect(asLogin.body.code).toBe('PASSKEY_CHALLENGE_INVALID');
        const log = await post(h, '/auth/passkey/login/options');
        const asRegister = await post(h, '/auth/passkey/register/verify', {
            challengeId: log.body.challengeId, response: device().create({ ...log.body.options, user: { id: 'x' } }),
        }, tokenA);
        expect(asRegister.body.code).toBe('PASSKEY_CHALLENGE_INVALID');
    });

    it('registering needs a session; a passkey has one owner; existing ones are excluded', async () => {
        expect((await post(h, '/auth/passkey/register/options')).status).toBe(401);

        const tokenA = await signup(h, 'one-owner-a@test.local');
        const tokenB = await signup(h, 'one-owner-b@test.local');
        const auth = device();
        await register(h, tokenA, auth);
        const again = await post(h, '/auth/passkey/register/options', {}, tokenA);
        expect(again.body.options.excludeCredentials.map((c: any) => c.id)).toEqual([auth.credentials[0].id]);
        expect(again.body.options.authenticatorSelection.residentKey).toBe('required');

        // The same credential presented for another account.
        const forB = await post(h, '/auth/passkey/register/options', {}, tokenB);
        const forged = auth.create(forB.body.options, { reuse: auth.credentials[0] });
        const second = await post(h, '/auth/passkey/register/verify', { challengeId: forB.body.challengeId, response: forged }, tokenB);
        expect(second.status).toBe(400);
        expect((await get(h, '/auth/passkeys', tokenB)).body).toHaveLength(0);
    });

    it('rename and remove are for the owner; removing ends the sessions created with that passkey only', async () => {
        const passwordSession = await signup(h, 'manage@test.local');
        const stranger = await signup(h, 'stranger@test.local');
        const auth = device();
        const passkey = await register(h, passwordSession, auth, 'Old name');
        const passkeySession = tokenOf((await login(h, auth)).body)!;
        expect((await get(h, '/auth/me', passkeySession)).status).toBe(200);

        const renamed = await request(h.httpServer).patch(`/auth/passkeys/${passkey.id}`).set('Authorization', `Bearer ${passwordSession}`).send({ label: 'New name' });
        expect(renamed.body.label).toBe('New name');
        expect((await request(h.httpServer).patch(`/auth/passkeys/${passkey.id}`).set('Authorization', `Bearer ${stranger}`).send({ label: 'x' })).body.code).toBe('PASSKEY_NOT_FOUND');
        expect((await request(h.httpServer).delete(`/auth/passkeys/${passkey.id}`).set('Authorization', `Bearer ${stranger}`)).status).toBe(404);

        const removed = await request(h.httpServer).delete(`/auth/passkeys/${passkey.id}`).set('Authorization', `Bearer ${passwordSession}`);
        expect(removed.status, JSON.stringify(removed.body)).toBe(200);
        expect(removed.body.revokedSessions).toBe(1);
        expect((await get(h, '/auth/me', passkeySession)).status).toBe(401);
        expect((await get(h, '/auth/me', passwordSession)).status).toBe(200);
        expect((await login(h, auth)).body.code).toBe('PASSKEY_VERIFICATION_FAILED');
    });

    it('a passkey sign-in with user verification satisfies MFA', async () => {
        const token = await signup(h, 'mfa@test.local');
        const auth = device();
        await register(h, token, auth);
        await repo(h, NestAuthUser).update({ email: 'mfa@test.local' }, { isMfaEnabled: true });

        const byPassword = await post(h, '/auth/login', { providerName: 'email', credentials: { email: 'mfa@test.local', password: PW } });
        expect(byPassword.body.isRequiresMfa).toBe(true);
        const byPasskey = await login(h, auth);
        expect(byPasskey.body.isRequiresMfa).toBe(false);
        expect((await get(h, '/auth/me', tokenOf(byPasskey.body))).status).toBe(200);
        // ...and the session really is complete: a route that needs full sign-in accepts it.
        expect((await get(h, '/auth/passkeys', tokenOf(byPasskey.body))).status).toBe(200);
        // A tenant the account is not in is refused like any other bad sign-in, never a 500.
        const o = await post(h, '/auth/passkey/login/options');
        const elsewhere = await post(h, '/auth/passkey/login/verify', { challengeId: o.body.challengeId, response: auth.get(o.body.options), tenantId: '11111111-1111-4111-8111-111111111111' });
        expect(elsewhere.status).toBe(401);
    });

    it('a session that has not passed MFA cannot add a passkey (it would skip MFA from then on)', async () => {
        await signup(h, 'pending@test.local');
        await repo(h, NestAuthUser).update({ email: 'pending@test.local' }, { isMfaEnabled: true });
        const pending = await post(h, '/auth/login', { providerName: 'email', credentials: { email: 'pending@test.local', password: PW } });
        expect(pending.body.isRequiresMfa).toBe(true);
        const halfSignedIn = tokenOf(pending.body)!;

        const options = await post(h, '/auth/passkey/register/options', {}, halfSignedIn);
        expect(options.status).toBe(403);
        expect(options.body.code).toBe('MFA_REQUIRED');
        const verify = await post(h, '/auth/passkey/register/verify', { challengeId: '11111111-1111-4111-8111-111111111111', response: {} }, halfSignedIn);
        expect(verify.status).toBe(403);
        expect(await repo(h, NestAuthPasskey).count({ where: { user: { email: 'pending@test.local' } } as any })).toBe(0);
    });

    it('an API key cannot add or remove passkeys, and an invite token is refused where invites are not passkey-accepted', async () => {
        const token = await signup(h, 'keyed@test.local');
        const passkey = await register(h, token, device());
        const user = (await repo(h, NestAuthUser).findOne({ where: { email: 'keyed@test.local' } })) as NestAuthUser;
        const key = await h.get(AccessKeyService).createAccessKey(user.id!, 'ci');
        const apiKey = `ApiKey ${key.publicKey}.${key.privateKey}`;

        const add = await request(h.httpServer).post('/auth/passkey/register/options').set('Authorization', apiKey).send({});
        expect(add.status).toBe(403);
        expect(add.body.code).toBe('ACCESS_DENIED');
        expect((await request(h.httpServer).delete(`/auth/passkeys/${passkey.id}`).set('Authorization', apiKey)).status).toBe(403);
        expect((await get(h, '/auth/passkeys', token)).body).toHaveLength(1);

        const viaInvite = await post(h, '/auth/passkey/register/options', { acceptanceToken: token });
        expect(viaInvite.status).toBe(400);
    });

    it('token types and audit', async () => {
        const token = await signup(h, 'audit@test.local');
        // An access token is not a challenge id.
        expect((await post(h, '/auth/passkey/login/verify', { challengeId: token, response: {} })).status).toBe(400);
        for (const kind of ['passkey_registered', 'passkey_removed', 'login', 'login_failed']) {
            expect(audit, kind).toContain(kind);
        }
    });
});

// ---------------------------------------------------------------------------
describe('passkeys — a closed, passwordless panel (invite accepted with a passkey)', () => {
    let h: TestAppHandle;
    let events: EventCapture;
    let invites: InviteService;
    const key = () => {
        const ev = events.last(NestAuthEvents.USER_INVITED) as any;
        return (ev?.payload?.payload ?? ev?.payload).key as string;
    };

    beforeAll(async () => {
        h = await bootTestApp({
            nestAuth: {
                registration: { enabled: false },
                passkey: { enabled: true, rpId: RP, origins: [ORIGIN] },
                invite: { enabled: true, keyFormat: 'code', acceptWith: 'passkey', createUserOnAccept: true },
                mfa: { enabled: true, allowUserToggle: true, methods: ['email'] },
            } as any,
        });
        events = attachEventCapture(h);
        invites = h.get(InviteService);
        await h.get(PermissionService).createPermission({ name: 'panel.use' });
    }, 60_000);
    afterAll(async () => h?.close());

    it('the member accepts by registering a passkey: no password anywhere, signed in, role granted', async () => {
        const role = await h.get(RoleService).createRole('staff', null, null, false, ['panel.use']);
        await invites.createInvite({ email: 'staff@test.local', roleIds: [role.id] });
        const check = await post(h, '/auth/invite/check', { email: 'staff@test.local', key: key() });
        expect(check.body).toMatchObject({ acceptWith: 'passkey', requiresPassword: false });
        const acceptanceToken = check.body.acceptanceToken;

        // The plain accept route is closed: a passkey is the only way in.
        expect((await post(h, '/auth/invite/accept', { acceptanceToken })).status).toBe(400);
        expect((await post(h, '/auth/invite/accept', { acceptanceToken, password: PW })).status).toBe(400);
        expect(await repo(h, NestAuthUser).findOne({ where: { email: 'staff@test.local' } })).toBeNull();

        // A failed ceremony (wrong origin) leaves the invite open and creates nothing.
        const auth = device();
        const first = await post(h, '/auth/passkey/register/options', { acceptanceToken });
        expect(first.status, JSON.stringify(first.body)).toBe(200);
        const bad = await post(h, '/auth/passkey/register/verify', {
            acceptanceToken, challengeId: first.body.challengeId, response: device().create(first.body.options, { origin: 'https://evil.example' }),
        });
        expect(bad.body.code).toBe('PASSKEY_VERIFICATION_FAILED');
        expect(await repo(h, NestAuthUser).findOne({ where: { email: 'staff@test.local' } })).toBeNull();

        const options = await post(h, '/auth/passkey/register/options', { acceptanceToken });
        const accepted = await post(h, '/auth/passkey/register/verify', {
            acceptanceToken, challengeId: options.body.challengeId, response: auth.create(options.body.options), label: 'Work laptop',
        });
        expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
        const session = tokenOf(accepted.body)!;
        const me = await get(h, '/auth/me', session);
        expect(me.body.email).toBe('staff@test.local');
        expect(me.body.permissions).toContain('panel.use');

        const user = (await repo(h, NestAuthUser).findOne({ where: { email: 'staff@test.local' }, select: ['id', 'emailVerifiedAt', 'passwordHash'] as any })) as NestAuthUser;
        expect(user.emailVerifiedAt).not.toBeNull();
        expect(user.passwordHash ?? null).toBeNull();
        expect((await get(h, '/auth/passkeys', session)).body[0].label).toBe('Work laptop');

        // The invite is spent; the passkey signs in from now on.
        const replay = await post(h, '/auth/passkey/register/options', { acceptanceToken });
        expect(replay.body.code).toBe('INVITE_USED');
        const again = await login(h, auth);
        expect(again.status, JSON.stringify(again.body)).toBe(200);

        // It is the only way in, so it cannot be removed; and there is no password to change.
        const id = (await get(h, '/auth/passkeys', session)).body[0].id;
        const remove = await request(h.httpServer).delete(`/auth/passkeys/${id}`).set('Authorization', `Bearer ${session}`);
        expect(remove.status).toBe(400);
        expect(remove.body.code).toBe('PASSKEY_LAST_SIGN_IN_METHOD');
        const change = await post(h, '/auth/change-password', { currentPassword: 'anything', newPassword: 'Another!Pass9' }, session);
        expect(change.body.code).toBe('PASSWORD_NOT_SET');

        // With a second passkey, the first can go.
        await register(h, session, device(), 'Phone');
        expect((await request(h.httpServer).delete(`/auth/passkeys/${id}`).set('Authorization', `Bearer ${session}`)).status).toBe(200);
    });

    it('an existing account with MFA gets no passkey from an invite key alone', async () => {
        const users = repo(h, NestAuthUser);
        await h.get(UserService).createUser({ email: 'has-mfa@test.local', isActive: true, emailVerifiedAt: new Date(), isMfaEnabled: true } as any);
        await invites.createInvite({ email: 'has-mfa@test.local' });
        const check = await post(h, '/auth/invite/check', { email: 'has-mfa@test.local', key: key() });
        expect(check.status, JSON.stringify(check.body)).toBe(200);

        const options = await post(h, '/auth/passkey/register/options', { acceptanceToken: check.body.acceptanceToken });
        expect(options.status).toBe(403);
        expect(options.body.code).toBe('MFA_REQUIRED');
        const user = (await users.findOne({ where: { email: 'has-mfa@test.local' } })) as NestAuthUser;
        expect(await repo(h, NestAuthPasskey).count({ where: { userId: user.id } as any })).toBe(0);
    });

    it('recovery: an admin who lost every passkey registers a new one through a server-side invite — same account, same roles', async () => {
        // An existing passkey-only admin with a role.
        const role = await h.get(RoleService).createRole('owner', null, null, false, ['panel.use']);
        await invites.createInvite({ email: 'owner@test.local', roleIds: [role.id] });
        let check = await post(h, '/auth/invite/check', { email: 'owner@test.local', key: key() });
        const lostDevice = device();
        let options = await post(h, '/auth/passkey/register/options', { acceptanceToken: check.body.acceptanceToken });
        const first = await post(h, '/auth/passkey/register/verify', { acceptanceToken: check.body.acceptanceToken, challengeId: options.body.challengeId, response: lostDevice.create(options.body.options) });
        const oldSession = tokenOf(first.body)!;
        const users = repo(h, NestAuthUser);
        const before = (await users.findOne({ where: { email: 'owner@test.local' } })) as NestAuthUser;

        // ── The server-side recovery script (what the docs show) ──
        await repo(h, NestAuthPasskey).delete({ userId: before.id } as any);                  // the lost passkeys stop working
        await h.get(SessionManagerService).revokeAllUserSessions(before.id!);                 // and so do their sessions
        const recovery = await invites.createInvite({ email: 'owner@test.local' });           // no roleIds: roles are kept as they are
        expect(recovery.isNewUser).toBe(false);
        expect(recovery.user?.id).toBe(before.id);

        expect((await login(h, lostDevice)).body.code).toBe('PASSKEY_VERIFICATION_FAILED');
        expect((await get(h, '/auth/me', oldSession)).status).toBe(401);

        // ── The admin, on the new device ──
        check = await post(h, '/auth/invite/check', { email: 'owner@test.local', key: key() });
        expect(check.status, JSON.stringify(check.body)).toBe(200);
        const newDevice = device();
        options = await post(h, '/auth/passkey/register/options', { acceptanceToken: check.body.acceptanceToken });
        const again = await post(h, '/auth/passkey/register/verify', { acceptanceToken: check.body.acceptanceToken, challengeId: options.body.challengeId, response: newDevice.create(options.body.options), label: 'New laptop' });
        expect(again.status, JSON.stringify(again.body)).toBe(200);

        // Same account, no duplicate, roles and permissions intact, one passkey.
        expect(await users.count({ where: { email: 'owner@test.local' } })).toBe(1);
        const me = await get(h, '/auth/me', tokenOf(again.body));
        expect(me.body.id).toBe(before.id);
        expect(me.body.permissions).toContain('panel.use');
        expect((await get(h, '/auth/passkeys', tokenOf(again.body))).body.map((p: any) => p.label)).toEqual(['New laptop']);
        expect((await login(h, newDevice)).status).toBe(200);
    });

    it("an invite's registration challenge cannot be answered for another invite or by a signed-in user", async () => {
        await invites.createInvite({ email: 'inv-a@test.local' });
        const a = await post(h, '/auth/invite/check', { email: 'inv-a@test.local', key: key() });
        await invites.createInvite({ email: 'inv-b@test.local' });
        const b = await post(h, '/auth/invite/check', { email: 'inv-b@test.local', key: key() });

        const forA = await post(h, '/auth/passkey/register/options', { acceptanceToken: a.body.acceptanceToken });
        const crossed = await post(h, '/auth/passkey/register/verify', {
            acceptanceToken: b.body.acceptanceToken, challengeId: forA.body.challengeId, response: device().create(forA.body.options),
        });
        expect(crossed.body.code).toBe('PASSKEY_CHALLENGE_INVALID');
        expect(await repo(h, NestAuthUser).findOne({ where: { email: 'inv-b@test.local' } })).toBeNull();
    });
});

// ---------------------------------------------------------------------------
describe('passkeys — userVerification: preferred keeps MFA', () => {
    let h: TestAppHandle;
    beforeAll(async () => {
        h = await bootTestApp({
            nestAuth: {
                passkey: { enabled: true, rpId: RP, origins: [ORIGIN], userVerification: 'preferred' },
                mfa: { enabled: true, allowUserToggle: true, methods: ['email'] },
            } as any,
        });
    }, 60_000);
    afterAll(async () => h?.close());

    it('a sign-in where the device did not check the user still gets the MFA challenge', async () => {
        const token = await signup(h, 'uv@test.local');
        const auth = device({ userVerified: false });
        await register(h, token, auth);
        await repo(h, NestAuthUser).update({ email: 'uv@test.local' }, { isMfaEnabled: true });

        const unverified = await login(h, auth);
        expect(unverified.status, JSON.stringify(unverified.body)).toBe(200);
        expect(unverified.body.isRequiresMfa).toBe(true);

        auth.opts.userVerified = true;
        expect((await login(h, auth)).body.isRequiresMfa).toBe(false);
    });
});

// ---------------------------------------------------------------------------
describe('passkeys — off by default, and misconfiguration fails at startup', () => {
    it('every route answers PASSKEY_NOT_ENABLED', async () => {
        const h = await bootTestApp();
        try {
            const token = await signup(h, 'off@test.local');
            expect((await post(h, '/auth/passkey/login/options')).body.code).toBe('PASSKEY_NOT_ENABLED');
            expect((await post(h, '/auth/passkey/register/options', {}, token)).body.code).toBe('PASSKEY_NOT_ENABLED');
            expect((await get(h, '/auth/passkeys', token)).body.code).toBe('PASSKEY_NOT_ENABLED');

            // Existing sign-in is untouched, and no session carries passkey data.
            const login = await post(h, '/auth/login', { providerName: 'email', credentials: { email: 'off@test.local', password: PW } });
            expect(tokenOf(login.body)).toBeTruthy();
            expect((await get(h, '/auth/me', tokenOf(login.body))).status).toBe(200);
            // The public client config does not advertise passkeys.
            const config = await get(h, '/auth/client-config');
            expect(JSON.stringify(config.body)).not.toMatch(/passkey/i);
        } finally {
            await h.close();
        }
    }, 60_000);

    it('the WebAuthn package is only loaded when passkeys are on (it stays an optional dependency)', () => {
        const make = (config: Record<string, unknown>) => new (PasskeyService as any)({ getConfig: () => ({ appName: 'x', ...config }) });
        const off = make({});
        off.onModuleInit();
        expect(off.lib, 'nothing is required while passkeys are off').toBeUndefined();

        const on = make({ passkey: { enabled: true, rpId: 'localhost', origins: ['http://localhost:3000'] } });
        on.onModuleInit();
        expect(typeof on.lib?.verifyAuthenticationResponse).toBe('function');
    });

    it('configuration rules: https outside localhost, origins on the rpId, native origins allowed', () => {
        const ok = (rp: string, origins: string[]) => expect(passkeyConfigProblems(rp, origins), `${rp} ${origins}`).toEqual([]);
        const bad = (rp: string, origins: string[], pattern: RegExp) => expect(passkeyConfigProblems(rp, origins).join(' | '), `${rp} ${origins}`).toMatch(pattern);

        ok('example.com', ['https://example.com', 'https://app.example.com', 'https://admin.eu.example.com:8443']);
        ok('localhost', ['http://localhost:4200', 'http://localhost']);
        ok('example.com', ['https://app.example.com', 'android:apk-key-hash:abc123']);

        bad('example.com', ['http://app.example.com'], /must use https/);                 // plain http in production
        bad('example.com', ['https://example.com.evil.net'], /is not on passkey\.rpId/);  // look-alike host
        bad('example.com', ['https://notexample.com'], /is not on passkey\.rpId/);        // suffix without a dot
        bad('app.example.com', ['https://example.com'], /is not on passkey\.rpId/);       // parent of the rpId
        bad('example.com', ['https://app.example.com/login'], /without a path/);
        bad('example.com', ['https://app.example.com/'], /without a path/);
        bad('example.com', ['app.example.com'], /is not an origin|full origin/);
        bad('https://example.com', ['https://example.com'], /bare domain/);
        bad('example.com:443', ['https://example.com'], /bare domain/);
        bad('', ['https://example.com'], /rpId is required/);
        bad('example.com', [], /origins is required/);
        bad('localhost', ['http://192.168.1.20:4200'], /must use https/);                 // a LAN address is not a secure context
    });

    it('a missing or malformed rpId / origins, and acceptWith passkey without passkeys, refuse to boot', async () => {
        await expect(bootTestApp({ nestAuth: { passkey: { enabled: true, origins: [ORIGIN] } } as any })).rejects.toThrow(/rpId/);
        await expect(bootTestApp({ nestAuth: { passkey: { enabled: true, rpId: 'https://test.local', origins: [ORIGIN] } } as any })).rejects.toThrow(/rpId/);
        await expect(bootTestApp({ nestAuth: { passkey: { enabled: true, rpId: RP, origins: ['app.test.local'] } } as any })).rejects.toThrow(/origins/);
        await expect(bootTestApp({ nestAuth: { passkey: { enabled: true, rpId: RP, origins: ['http://app.test.local'] } } as any })).rejects.toThrow(/https/);
        await expect(bootTestApp({ nestAuth: { passkey: { enabled: true, rpId: RP, origins: ['https://other.example'] } } as any })).rejects.toThrow(/not on passkey\.rpId/);
        await expect(bootTestApp({ nestAuth: { invite: { enabled: true, acceptWith: 'passkey' } } as any })).rejects.toThrow(/passkey\.enabled/);
    }, 60_000);
});
