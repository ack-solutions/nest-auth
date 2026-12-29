/**
 * Invite records (`invite.enabled`, GitHub #33).
 *
 * An invite is a row with a one-time key (only its hash stored), an expiry and
 * a limit on wrong keys. It can be listed, revoked and sent again, and is
 * accepted through /auth/invite/check + /auth/invite/accept, with or without a
 * password. NO MOCKS: a real app, a real database, keys read off the event.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { bootTestApp, type TestAppHandle } from '../helpers/boot-test-app';
import { attachEventCapture, type EventCapture } from '../helpers/event-capture';
import { InviteService, RoleService, UserService, NestAuthEvents } from '../../src';
import { NestAuthInvite } from '../../src/lib/auth/entities/invite.entity';
import { NestAuthUser } from '../../src/lib/user/entities/user.entity';
import { NestAuthIdentity } from '../../src/lib/user/entities/identity.entity';
import { NestAuthPasskey } from '../../src/lib/auth/entities/passkey.entity';
import { PermissionService } from '../../src/lib/permission/services/permission.service';

const PW = 'Invite!Pass1';
const tokenOf = (body: any): string | undefined => body?.accessToken ?? body?.tokens?.accessToken;
const post = (h: TestAppHandle, path: string, body: Record<string, unknown> = {}, token?: string) => {
    const r = request(h.httpServer).post(path);
    if (token) r.set('Authorization', `Bearer ${token}`);
    return r.send(body);
};
const invitesRepo = (h: TestAppHandle) => h.get(DataSource).getRepository(NestAuthInvite);
const usersRepo = (h: TestAppHandle) => h.get(DataSource).getRepository(NestAuthUser);
const invited = (events: EventCapture) => {
    const ev = events.last(NestAuthEvents.USER_INVITED) as any;
    return (ev?.payload?.payload ?? ev?.payload) as { key?: string; token: string; invite?: NestAuthInvite; resent?: boolean; user?: NestAuthUser };
};

// ---------------------------------------------------------------------------
describe('invite records — link token, accept with a password (defaults)', () => {
    let h: TestAppHandle;
    let events: EventCapture;
    let invites: InviteService;
    const audit: string[] = [];

    beforeAll(async () => {
        h = await bootTestApp({
            nestAuth: {
                invite: { enabled: true },
                audit: { enabled: true, onEvent: (e: any) => { audit.push(e.type); } },
            } as any,
        });
        events = attachEventCapture(h);
        invites = h.get(InviteService);
        for (const name of ['posts.write', 'posts.review', 'users.invite', 'users.invite.roles']) {
            await h.get(PermissionService).createPermission({ name });
        }
    }, 60_000);
    afterAll(async () => h?.close());

    it('the key is only on the event; the database holds a hash; nothing is returned', async () => {
        const result = await invites.inviteUser({ email: 'new@test.local', metadata: { name: 'New' } });
        expect(result.isNewUser).toBe(true);
        expect(JSON.stringify(result)).not.toContain(invited(events).key!);

        const ev = invited(events);
        expect(ev.key).toBeTruthy();
        expect(ev.key!.length).toBeGreaterThanOrEqual(40);
        expect(ev.token).toBe(''); // no set-password token that would bypass the record
        expect((ev.invite as any).keyHash).toBeUndefined();

        const row = await invitesRepo(h).findOne({ where: { id: ev.invite!.id }, select: ['id', 'keyHash'] });
        expect(row!.keyHash).toMatch(/^[0-9a-f]{64}$/);
        expect(row!.keyHash).not.toContain(ev.key!);
    });

    it('check + accept: password required, role granted, email verified, signed in; then spent', async () => {
        const role = await h.get(RoleService).createRole('editor', null, null, false, ['posts.write']);
        await invites.inviteUser({ email: 'member@test.local', roleIds: [role.id] });
        const key = invited(events).key!;

        const check = await post(h, '/auth/invite/check', { email: 'Member@Test.local', key });
        expect(check.status, JSON.stringify(check.body)).toBe(200);
        expect(check.body).toMatchObject({ acceptWith: 'password', requiresPassword: true, email: 'member@test.local' });
        expect(check.body.roles).toEqual([{ id: role.id, name: 'editor' }]);
        expect(JSON.stringify(check.body)).not.toContain(key);

        const noPassword = await post(h, '/auth/invite/accept', { acceptanceToken: check.body.acceptanceToken });
        expect(noPassword.status).toBe(400);

        const accept = await post(h, '/auth/invite/accept', { acceptanceToken: check.body.acceptanceToken, password: PW });
        expect(accept.status, JSON.stringify(accept.body)).toBe(200);
        const token = tokenOf(accept.body)!;
        expect(token).toBeTruthy();

        const me = await request(h.httpServer).get('/auth/me').set('Authorization', `Bearer ${token}`);
        expect(me.status).toBe(200);
        expect(me.body.email).toBe('member@test.local');
        expect(me.body.permissions).toContain('posts.write');

        const user = (await usersRepo(h).findOne({ where: { email: 'member@test.local' } }))!;
        expect(user.emailVerifiedAt).not.toBeNull();

        // Spent: the token and the key are both refused now.
        const replay = await post(h, '/auth/invite/accept', { acceptanceToken: check.body.acceptanceToken, password: PW });
        expect(replay.body.code).toBe('INVITE_USED');
        expect((await post(h, '/auth/invite/check', { email: 'member@test.local', key })).body.code).toBe('INVITE_USED');

        // The password set on acceptance signs in.
        const login = await post(h, '/auth/login', { providerName: 'email', credentials: { email: 'member@test.local', password: PW } });
        expect(tokenOf(login.body)).toBeTruthy();
    });

    it('a refused accept does not spend the invite', async () => {
        await invites.inviteUser({ email: 'retry@test.local' });
        const key = invited(events).key!;
        const check = await post(h, '/auth/invite/check', { email: 'retry@test.local', key });
        // Two accepts with the same token: the first fails after the claim is undone or before it.
        const first = await post(h, '/auth/invite/accept', { acceptanceToken: check.body.acceptanceToken });
        expect(first.status).toBe(400);
        const second = await post(h, '/auth/invite/accept', { acceptanceToken: check.body.acceptanceToken, password: PW });
        expect(second.status, JSON.stringify(second.body)).toBe(200);
    });

    it('two accepts at the same moment: exactly one wins', async () => {
        await invites.inviteUser({ email: 'race@test.local' });
        const check = await post(h, '/auth/invite/check', { email: 'race@test.local', key: invited(events).key! });
        const body = { acceptanceToken: check.body.acceptanceToken, password: PW };
        const results = await Promise.all([post(h, '/auth/invite/accept', body), post(h, '/auth/invite/accept', body), post(h, '/auth/invite/accept', body)]);
        expect(results.filter((r) => r.status === 200)).toHaveLength(1);
        expect(results.filter((r) => r.body.code === 'INVITE_USED')).toHaveLength(2);
    });

    it('a wrong key, an unknown address and a right key with another address all answer INVITE_INVALID', async () => {
        await invites.inviteUser({ email: 'a@test.local' });
        const keyA = invited(events).key!;
        await invites.inviteUser({ email: 'b@test.local' });

        const wrong = await post(h, '/auth/invite/check', { email: 'a@test.local', key: 'not-the-key' });
        const unknown = await post(h, '/auth/invite/check', { email: 'nobody@test.local', key: keyA });
        const crossed = await post(h, '/auth/invite/check', { email: 'b@test.local', key: keyA });
        for (const res of [wrong, unknown, crossed]) {
            expect(res.status).toBe(400);
            expect(res.body.code).toBe('INVITE_INVALID');
        }
        // The crossed try counted against b's invite.
        const b = await invitesRepo(h).findOne({ where: { email: 'b@test.local' } });
        expect(b!.attempts).toBe(1);
    });

    it('locks after maxAttempts wrong keys; the right key then answers INVITE_LOCKED; resend unlocks with a new key', async () => {
        await invites.inviteUser({ email: 'lock@test.local' });
        const first = invited(events);
        for (let i = 0; i < 5; i++) {
            expect((await post(h, '/auth/invite/check', { email: 'lock@test.local', key: `wrong-${i}` })).body.code).toBe('INVITE_INVALID');
        }
        expect(events.last(NestAuthEvents.INVITE_LOCKED)).toBeTruthy();

        const locked = await post(h, '/auth/invite/check', { email: 'lock@test.local', key: first.key! });
        expect(locked.status).toBe(403);
        expect(locked.body.code).toBe('INVITE_LOCKED');
        // A wrong key still learns nothing.
        expect((await post(h, '/auth/invite/check', { email: 'lock@test.local', key: 'wrong-again' })).body.code).toBe('INVITE_INVALID');

        const view = await invites.resendInvite(first.invite!.id);
        expect(view).toMatchObject({ status: 'pending', attempts: 0 });
        const second = invited(events);
        expect(second.resent).toBe(true);
        expect(second.key).not.toBe(first.key);
        expect((await post(h, '/auth/invite/check', { email: 'lock@test.local', key: first.key! })).body.code).toBe('INVITE_INVALID');
        expect((await post(h, '/auth/invite/check', { email: 'lock@test.local', key: second.key! })).status).toBe(200);
    });

    it('an acceptance token from before a resend or a revoke is refused', async () => {
        await invites.inviteUser({ email: 'stale@test.local' });
        const first = invited(events);
        const check1 = await post(h, '/auth/invite/check', { email: 'stale@test.local', key: first.key! });
        await invites.resendInvite(first.invite!.id);
        const afterResend = await post(h, '/auth/invite/accept', { acceptanceToken: check1.body.acceptanceToken, password: PW });
        expect(afterResend.body.code).toBe('INVITE_INVALID');

        const check2 = await post(h, '/auth/invite/check', { email: 'stale@test.local', key: invited(events).key! });
        await invites.revokeInvite(first.invite!.id);
        const afterRevoke = await post(h, '/auth/invite/accept', { acceptanceToken: check2.body.acceptanceToken, password: PW });
        expect(afterRevoke.body.code).toBe('INVITE_REVOKED');
        expect(events.last(NestAuthEvents.INVITE_REVOKED)).toBeTruthy();
    });

    it('revoked and expired invites answer their own code to the right key only', async () => {
        await invites.inviteUser({ email: 'revoked@test.local' });
        const revoked = invited(events);
        await invites.revokeInvite(revoked.invite!.id);
        expect((await post(h, '/auth/invite/check', { email: 'revoked@test.local', key: revoked.key! })).body.code).toBe('INVITE_REVOKED');
        expect((await post(h, '/auth/invite/check', { email: 'revoked@test.local', key: 'guess' })).body.code).toBe('INVITE_INVALID');
        // Revoked and accepted invites cannot be sent again.
        await expect(invites.resendInvite(revoked.invite!.id)).rejects.toMatchObject({ response: { code: 'INVITE_REVOKED' } });

        await invites.inviteUser({ email: 'expired@test.local' });
        const expired = invited(events);
        await invitesRepo(h).update({ id: expired.invite!.id }, { expiresAt: new Date(Date.now() - 1000) });
        expect((await post(h, '/auth/invite/check', { email: 'expired@test.local', key: expired.key! })).body.code).toBe('INVITE_EXPIRED');
        expect((await post(h, '/auth/invite/check', { email: 'expired@test.local', key: 'guess' })).body.code).toBe('INVITE_INVALID');
        // An expired invite can be sent again.
        expect((await invites.resendInvite(expired.invite!.id)).status).toBe('pending');
    });

    it('inviting the same address again revokes the earlier invite', async () => {
        await invites.inviteUser({ email: 'twice@test.local' });
        const first = invited(events);
        await invites.inviteUser({ email: 'twice@test.local' });
        const second = invited(events);
        expect(second.invite!.id).not.toBe(first.invite!.id);
        expect((await post(h, '/auth/invite/check', { email: 'twice@test.local', key: first.key! })).body.code).toBe('INVITE_REVOKED');
        expect((await post(h, '/auth/invite/check', { email: 'twice@test.local', key: second.key! })).status).toBe(200);
    });

    it('an account that already has a password keeps it; the invite only adds the role and signs in', async () => {
        await post(h, '/auth/signup', { email: 'existing@test.local', password: PW });
        await usersRepo(h).update({ email: 'existing@test.local' }, { emailVerifiedAt: new Date() }); // they own the address
        const role = await h.get(RoleService).createRole('reviewer', null, null, false, ['posts.review']);
        const result = await invites.inviteUser({ email: 'existing@test.local', roleIds: [role.id] });
        expect(result.isNewUser).toBe(false);
        const check = await post(h, '/auth/invite/check', { email: 'existing@test.local', key: invited(events).key! });
        expect(check.body.requiresPassword).toBe(false);
        const accept = await post(h, '/auth/invite/accept', { acceptanceToken: check.body.acceptanceToken, password: 'Another!Pass9' });
        expect(accept.status, JSON.stringify(accept.body)).toBe(200);
        // The old password still works; the one sent with the invite was ignored.
        expect(tokenOf((await post(h, '/auth/login', { providerName: 'email', credentials: { email: 'existing@test.local', password: PW } })).body)).toBeTruthy();
        expect((await post(h, '/auth/login', { providerName: 'email', credentials: { email: 'existing@test.local', password: 'Another!Pass9' } })).status).toBeGreaterThanOrEqual(400);
    });

    it('an account someone pre-registered with the invited email gets nothing until its owner verifies it', async () => {
        // A stranger signs up with the invitee's address and their own password.
        await post(h, '/auth/signup', { email: 'squat@test.local', password: 'Stranger!Pass1' });
        const role = await h.get(RoleService).createRole('squat-role', null, null, false, ['posts.write']);
        await invites.inviteUser({ email: 'squat@test.local', roleIds: [role.id] });
        const key = invited(events).key!;

        const check = await post(h, '/auth/invite/check', { email: 'squat@test.local', key });
        expect(check.status).toBe(400);
        expect(check.body.code).toBe('INVITE_ACCOUNT_UNVERIFIED');
        const user = (await usersRepo(h).findOne({ where: { email: 'squat@test.local' } }))!;
        expect(user.emailVerifiedAt ?? null).toBeNull();
        expect(await (await user.getUserAccess(null, true))!.getRoles(null)).toHaveLength(0);

        // Once the address is proven the same invite works.
        await usersRepo(h).update({ id: user.id }, { emailVerifiedAt: new Date() });
        expect((await post(h, '/auth/invite/check', { email: 'squat@test.local', key })).status).toBe(200);
    });

    it('a pre-registered account with a social login or a passkey (no password) is refused the same way', async () => {
        const ds = h.get(DataSource);
        // A stranger's account on the invitee's address, created by a social
        // provider that passed on an unverified email. No password.
        const social = await h.get(UserService).createUser({ email: 'social-squat@test.local', isActive: true } as any);
        await ds.getRepository(NestAuthIdentity).save(ds.getRepository(NestAuthIdentity).create({ provider: 'github', providerId: 'gh-stranger-1', user: { id: social.id } } as any));
        const role = await h.get(RoleService).createRole('social-squat-role', null, null, false, ['posts.write']);
        await invites.inviteUser({ email: 'social-squat@test.local', roleIds: [role.id] });
        const socialCheck = await post(h, '/auth/invite/check', { email: 'social-squat@test.local', key: invited(events).key! });
        expect(socialCheck.body.code).toBe('INVITE_ACCOUNT_UNVERIFIED');
        expect(await (await social.getUserAccess(null, true))!.getRoles(null)).toHaveLength(0);

        // The same with a passkey instead of a social account.
        const keyed = await h.get(UserService).createUser({ email: 'passkey-squat@test.local', isActive: true } as any);
        await ds.getRepository(NestAuthPasskey).save(ds.getRepository(NestAuthPasskey).create({ userId: keyed.id, credentialId: 'stranger-credential', publicKey: 'AA', counter: 0 } as any));
        await invites.inviteUser({ email: 'passkey-squat@test.local' });
        expect((await post(h, '/auth/invite/check', { email: 'passkey-squat@test.local', key: invited(events).key! })).body.code).toBe('INVITE_ACCOUNT_UNVERIFIED');

        // An account an invite itself created (no credential at all) is fine.
        await invites.inviteUser({ email: 'fresh-invitee@test.local' });
        expect((await post(h, '/auth/invite/check', { email: 'fresh-invitee@test.local', key: invited(events).key! })).status).toBe(200);
    });

    it('an invite is for one address: email and phone together are refused', async () => {
        await post(h, '/auth/signup', { phone: '+15550009999', email: 'victim@test.local', password: PW });
        await expect(invites.inviteUser({ email: 'attacker@test.local', phone: '+15550009999' }))
            .rejects.toMatchObject({ response: { code: 'INVALID_INPUT' } });
        expect(await invitesRepo(h).findOne({ where: { email: 'attacker@test.local' } })).toBeNull();
    });

    it('the account is the one that holds the invited address now, not one bound earlier', async () => {
        const { user } = await invites.inviteUser({ email: 'moved@test.local' });
        const key = invited(events).key!;
        await h.get(UserService).updateUser(user.id!, { email: 'moved-away@test.local' });
        const check = await post(h, '/auth/invite/check', { email: 'moved@test.local', key });
        const accept = await post(h, '/auth/invite/accept', { acceptanceToken: check.body.acceptanceToken, password: PW });
        expect(accept.status, JSON.stringify(accept.body)).toBe(200);
        const me = await request(h.httpServer).get('/auth/me').set('Authorization', `Bearer ${tokenOf(accept.body)}`);
        expect(me.body.email).toBe('moved@test.local');
        expect(me.body.id).not.toBe(user.id);
    });

    it('token types are not interchangeable', async () => {
        const signup = await post(h, '/auth/signup', { email: 'types@test.local', password: PW });
        const access = tokenOf(signup.body)!;
        expect((await post(h, '/auth/invite/accept', { acceptanceToken: access, password: PW })).body.code).toBe('INVITE_INVALID');

        await invites.inviteUser({ email: 'types2@test.local' });
        const check = await post(h, '/auth/invite/check', { email: 'types2@test.local', key: invited(events).key! });
        const asAccess = await request(h.httpServer).get('/auth/me').set('Authorization', `Bearer ${check.body.acceptanceToken}`);
        expect(asAccess.status).toBe(401);
    });

    it('a role of another tenant or an unknown role is refused', async () => {
        await expect(invites.inviteUser({ email: 'badrole@test.local', roleIds: ['00000000-0000-4000-8000-000000000000'] }))
            .rejects.toMatchObject({ response: { code: 'INVALID_INPUT' } });
    });

    it('HTTP: list / resend / revoke need users.invite; roleIds needs users.invite.roles', async () => {
        expect((await request(h.httpServer).get('/auth/invites')).status).toBe(401);

        const plain = tokenOf((await post(h, '/auth/signup', { email: 'plain@test.local', password: PW })).body)!;
        expect((await request(h.httpServer).get('/auth/invites').set('Authorization', `Bearer ${plain}`)).status).toBe(403);

        // An inviter without the roles permission.
        const roles = h.get(RoleService);
        const inviter = await roles.createRole('inviter', null, null, false, ['users.invite']);
        const admin = await roles.createRole('admin', null, null, false, ['users.invite', 'users.invite.roles']);
        const makeUser = async (email: string, roleId: string) => {
            await post(h, '/auth/signup', { email, password: PW });
            const user = (await usersRepo(h).findOne({ where: { email } }))!;
            await (await user.getUserAccess(null, true))!.assignRoles([roleId]);
            return tokenOf((await post(h, '/auth/login', { providerName: 'email', credentials: { email, password: PW } })).body)!;
        };
        const inviterToken = await makeUser('inviter@test.local', inviter.id);
        const adminToken = await makeUser('admin@test.local', admin.id);

        const escalate = await post(h, '/auth/invite', { email: 'esc@test.local', roleIds: [admin.id] }, inviterToken);
        expect(escalate.status).toBe(403);
        expect(await invitesRepo(h).findOne({ where: { email: 'esc@test.local' } })).toBeNull();

        // Roles only in the caller's own tenant: a body tenantId naming another is refused.
        const elsewhere = await post(h, '/auth/invite', { email: 'other-tenant@test.local', tenantId: '11111111-1111-4111-8111-111111111111', roleIds: [admin.id] }, adminToken);
        expect(elsewhere.status).toBe(403);
        expect(elsewhere.body.code).toBe('ACCESS_DENIED');

        // ...and so is inviting into another tenant without roles: it would still make a membership there.
        const noRoles = await post(h, '/auth/invite', { email: 'other-tenant-2@test.local', tenantId: '11111111-1111-4111-8111-111111111111' }, inviterToken);
        expect(noRoles.status).toBe(403);
        expect(noRoles.body.code).toBe('ACCESS_DENIED');
        expect(await invitesRepo(h).findOne({ where: { email: 'other-tenant-2@test.local' } })).toBeNull();

        const created = await post(h, '/auth/invite', { email: 'http@test.local', roleIds: [inviter.id] }, adminToken);
        expect(created.status, JSON.stringify(created.body)).toBe(201);
        expect(created.body.inviteId).toBeTruthy();
        expect(JSON.stringify(created.body)).not.toContain(invited(events).key!);

        const list = await request(h.httpServer).get('/auth/invites?status=pending').set('Authorization', `Bearer ${inviterToken}`);
        expect(list.status).toBe(200);
        const row = list.body.find((i: any) => i.id === created.body.inviteId);
        expect(row).toMatchObject({ email: 'http@test.local', status: 'pending', roleIds: [inviter.id] });
        expect(JSON.stringify(list.body)).not.toContain('keyHash');

        const resent = await post(h, `/auth/invites/${created.body.inviteId}/resend`, {}, inviterToken);
        expect(resent.status).toBe(200);
        const revoked = await post(h, `/auth/invites/${created.body.inviteId}/revoke`, {}, inviterToken);
        expect(revoked.body.status).toBe('revoked');
        expect((await post(h, `/auth/invites/00000000-0000-4000-8000-000000000000/revoke`, {}, inviterToken)).body.code).toBe('INVITE_NOT_FOUND');
    });

    it('every step is in the audit trail, never the key', async () => {
        for (const kind of ['invite_created', 'invite_resent', 'invite_revoked', 'invite_accepted', 'invite_locked']) {
            expect(audit, kind).toContain(kind);
        }
    });
});

// ---------------------------------------------------------------------------
describe('invite records — typed code, passwordless, account created on acceptance', () => {
    let h: TestAppHandle;
    let events: EventCapture;
    let invites: InviteService;

    beforeAll(async () => {
        h = await bootTestApp({
            nestAuth: {
                invite: { enabled: true, keyFormat: 'code', acceptWith: 'passwordless', createUserOnAccept: true, maxAttempts: 3, expiresIn: '1h' },
            } as any,
        });
        events = attachEventCapture(h);
        invites = h.get(InviteService);
    }, 60_000);
    afterAll(async () => h?.close());

    it('no account until accepted; the typed code ignores case and the dash; no password is set', async () => {
        const result = await invites.createInvite({ email: 'typed@test.local', metadata: { team: 'ops' } });
        expect(result.user).toBeNull();
        expect(await usersRepo(h).findOne({ where: { email: 'typed@test.local' } })).toBeNull();
        expect(Math.abs(new Date(result.invite.expiresAt).getTime() - (Date.now() + 3_600_000))).toBeLessThan(10_000);

        const key = invited(events).key!;
        expect(key).toMatch(/^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);

        const check = await post(h, '/auth/invite/check', { email: 'typed@test.local', key: key.toLowerCase().replace('-', ' ') });
        expect(check.status, JSON.stringify(check.body)).toBe(200);
        expect(check.body).toMatchObject({ acceptWith: 'passwordless', requiresPassword: false, metadata: { team: 'ops' } });

        const accept = await post(h, '/auth/invite/accept', { acceptanceToken: check.body.acceptanceToken });
        expect(accept.status, JSON.stringify(accept.body)).toBe(200);
        const me = await request(h.httpServer).get('/auth/me').set('Authorization', `Bearer ${tokenOf(accept.body)}`);
        expect(me.body.email).toBe('typed@test.local');

        const user = (await usersRepo(h).findOne({ where: { email: 'typed@test.local' }, select: ['id', 'email', 'emailVerifiedAt', 'passwordHash'] }))!;
        expect(user.emailVerifiedAt).not.toBeNull();
        expect(user.passwordHash ?? null).toBeNull();
        expect((events.last(NestAuthEvents.INVITE_ACCEPTED) as any)).toBeTruthy();
        expect((await invites.listInvites({ status: 'accepted' }))[0]).toMatchObject({ email: 'typed@test.local', userId: user.id });
    });

    it('maxAttempts is honoured (3), and a revoked invite leaves no account behind', async () => {
        const { invite } = await invites.createInvite({ email: 'short@test.local' });
        for (let i = 0; i < 3; i++) await post(h, '/auth/invite/check', { email: 'short@test.local', key: 'AAAA-AAAA' });
        expect((await invites.listInvites({ status: 'locked' })).some((i) => i.id === invite.id)).toBe(true);

        await invites.revokeInvite(invite.id);
        expect(await usersRepo(h).findOne({ where: { email: 'short@test.local' } })).toBeNull();
    });

    it('a phone invite works the same way and verifies the phone', async () => {
        await invites.createInvite({ phone: '+15550001234' });
        const key = invited(events).key!;
        const check = await post(h, '/auth/invite/check', { phone: '+15550001234', key });
        expect(check.status, JSON.stringify(check.body)).toBe(200);
        const accept = await post(h, '/auth/invite/accept', { acceptanceToken: check.body.acceptanceToken });
        expect(accept.status, JSON.stringify(accept.body)).toBe(200);
        const user = (await usersRepo(h).findOne({ where: { phone: '+15550001234' } }))!;
        expect(user.phoneVerifiedAt).not.toBeNull();
    });
});

// ---------------------------------------------------------------------------
describe('invite records off (default) — nothing changes', () => {
    let h: TestAppHandle;
    let events: EventCapture;
    beforeAll(async () => {
        h = await bootTestApp();
        events = attachEventCapture(h);
    }, 60_000);
    afterAll(async () => h?.close());

    it('inviteUser still emits the set-password token and writes no record; the new routes are refused', async () => {
        const result = await h.get(InviteService).inviteUser({ email: 'legacy@test.local' });
        expect(result.user.email).toBe('legacy@test.local');
        expect((result as any).invite).toBeUndefined();
        const ev = invited(events);
        expect(ev.token).toBeTruthy();
        expect(ev.key).toBeUndefined();
        expect(await invitesRepo(h).count()).toBe(0);

        expect((await post(h, '/auth/invite/check', { email: 'legacy@test.local', key: ev.token })).status).toBe(400);
        expect((await post(h, '/auth/invite/accept', { acceptanceToken: ev.token })).status).toBe(400);
        await expect(h.get(UserService).getUserByEmail('legacy@test.local')).resolves.toBeTruthy();
    });
});
