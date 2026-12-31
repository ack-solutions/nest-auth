import { Injectable, BadRequestException, NotFoundException, ForbiddenException, Inject, forwardRef } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Equal, In, IsNull, Repository } from 'typeorm';
import { randomBytes, randomInt } from 'crypto';
import ms from 'ms';
import type { IInvite, IInviteCheckResponse, InviteAcceptWith, InviteKeyFormat, InviteStatus } from '@ackplus/nest-auth-contracts';
import { UserService } from '../../user/services/user.service';
import { TenantService } from '../../tenant/services/tenant.service';
import { JwtService } from '../../core/services/jwt.service';
import { AuthConfigService } from '../../core/services/auth-config.service';
import { NestAuthUser } from '../../user/entities/user.entity';
import { NestAuthRole } from '../../role/entities/role.entity';
import { NestAuthInvite, inviteStatusOf } from '../entities/invite.entity';
import { NestAuthPasskey } from '../entities/passkey.entity';
import { NestAuthIdentity } from '../../user/entities/identity.entity';
import { NestAuthEvents, ERROR_CODES } from '../../auth.constants';
import { UserInvitedEvent } from '../events/user-invited.event';
import { InviteAcceptedEvent, InviteLockedEvent, InviteRevokedEvent } from '../events/invite.events';
import { normalizedEmail, normalizedPhone } from '../../utils';
import { hmacSha256Hex, timingSafeEqualHex } from '../../utils/has-token';
import { assertPasswordPolicy } from '../../utils/password-policy.util';
import { AuthService } from './auth.service';
import type { AuthResponseDto } from '../dto/responses/auth.response.dto';

export interface InviteUserInput {
    email?: string;
    phone?: string;
    /** Tenant to invite into (ISOLATED: the same email is a distinct account per tenant). */
    tenantId?: string;
    /** Arbitrary data stored on a newly-created user and echoed on the event for your email template. */
    metadata?: Record<string, any>;
    /** Optional id of the admin issuing the invite (echoed on the event). */
    invitedBy?: string;
    /**
     * `invite.enabled` only: roles added to the member's access in the tenant
     * when they accept. Calling this method is the authorisation: check that the
     * inviter may grant these roles before you pass them.
     */
    roleIds?: string[];
}

export interface CreateInviteResult {
    invite: NestAuthInvite;
    /** `null` with `invite.createUserOnAccept` until the invite is accepted. */
    user: NestAuthUser | null;
    isNewUser: boolean;
}

/** `type` of the token `checkInvite` returns, so no other token is accepted as one. */
const ACCEPTANCE_TOKEN_TYPE = 'invite-acceptance';
const ACCEPTANCE_TOKEN_TTL = '15m';
/** No look-alike characters (0/O, 1/I/L), so a typed code survives being read aloud. */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 8;

/**
 * Member invites.
 *
 * **Default (`invite.enabled` off):** `inviteUser` creates-or-links the user,
 * mints a tenant-scoped single-use set-password token, and emits
 * {@link UserInvitedEvent} with it; the member sets a password through
 * `POST /auth/reset-password { token, newPassword }`.
 *
 * **Invite records (`invite.enabled`):** every invite is a row with a one-time
 * key (only its HMAC is stored), an expiry and a limit on wrong keys. It can be
 * listed, revoked and sent again. The member proves the key with
 * {@link checkInvite} and finishes with {@link acceptInvite}, which signs them
 * in, with or without a password (`invite.acceptWith`).
 *
 * In both modes the key / token is **never** returned to the caller: it is only
 * on the event, for the message your listener sends.
 */
@Injectable()
export class InviteService {
    constructor(
        private readonly userService: UserService,
        private readonly tenantService: TenantService,
        private readonly jwtService: JwtService,
        private readonly eventEmitter: EventEmitter2,
        private readonly authConfig: AuthConfigService,
        @InjectRepository(NestAuthInvite)
        private readonly invites: Repository<NestAuthInvite>,
        @InjectRepository(NestAuthRole)
        private readonly roles: Repository<NestAuthRole>,
        @InjectRepository(NestAuthIdentity)
        private readonly identities: Repository<NestAuthIdentity>,
        @InjectRepository(NestAuthPasskey)
        private readonly passkeys: Repository<NestAuthPasskey>,
        @Inject(forwardRef(() => AuthService))
        private readonly authService: AuthService,
    ) { }

    // ── Options ──────────────────────────────────────────────────────────────

    private get options() {
        const o = this.authConfig.getConfig().invite ?? {};
        return {
            enabled: o.enabled === true,
            expiresIn: o.expiresIn ?? '48h',
            maxAttempts: Number.isInteger(o.maxAttempts) && (o.maxAttempts as number) > 0 ? (o.maxAttempts as number) : 5,
            keyFormat: (o.keyFormat === 'code' ? 'code' : 'token') as InviteKeyFormat,
            acceptWith: (o.acceptWith === 'passwordless' || o.acceptWith === 'passkey' ? o.acceptWith : 'password') as InviteAcceptWith,
            createUserOnAccept: o.createUserOnAccept === true,
        };
    }

    /** `true` when invites are records (`invite.enabled`). */
    get recordsEnabled(): boolean {
        return this.options.enabled;
    }

    private requireRecords(): void {
        if (!this.options.enabled) {
            throw new BadRequestException({
                message: 'Invite records are not enabled on this deployment.',
                code: ERROR_CODES.INVITE_INVALID,
            });
        }
    }

    // ── Issue ────────────────────────────────────────────────────────────────

    /**
     * Invite a member. Kept for existing callers: it returns the user. With
     * `invite.createUserOnAccept` there is no user yet (`user` is `undefined`);
     * use {@link createInvite} there.
     */
    async inviteUser(input: InviteUserInput): Promise<{ user: NestAuthUser; isNewUser: boolean; invite?: NestAuthInvite }> {
        if (this.options.enabled) {
            const { user, isNewUser, invite } = await this.createInvite(input);
            return { user: user as NestAuthUser, isNewUser, invite };
        }

        const { email, phone } = this.contactOf(input);
        const tenantId = (await this.tenantService.resolveTenantId(input.tenantId ?? null)) ?? undefined;
        const { user, isNewUser } = await this.findOrCreateUser(email, phone, tenantId, input.metadata);

        // Tenant-scoped, single-use set-password token. passwordHashPrefix is ''
        // because an invited user has no password yet — once they set one, the
        // token can't be replayed (the prefix no longer matches the new hash).
        const token = await this.jwtService.generatePasswordResetToken({
            userId: user.id!,
            passwordHashPrefix: '',
            type: 'password-reset',
            tenantId,
        });

        await this.eventEmitter.emitAsync(
            NestAuthEvents.USER_INVITED,
            new UserInvitedEvent({
                user,
                tenantId,
                token,
                isNewUser,
                invitedBy: input.invitedBy,
                metadata: input.metadata,
            }),
        );

        return { user, isNewUser };
    }

    /**
     * Issue an invite record (`invite.enabled`) and emit `USER_INVITED` with its
     * key. An open invite for the same email / phone in the tenant is revoked
     * first, so one address never holds two working keys.
     */
    async createInvite(input: InviteUserInput): Promise<CreateInviteResult> {
        this.requireRecords();
        const opts = this.options;
        const { email, phone } = this.contactOf(input);
        // One address per invite: the key is sent to it, and it alone decides
        // which account the invite is for. With both, the key could go to one
        // address while the account is found by the other.
        if (email && phone) {
            throw new BadRequestException({
                message: 'An invite is for an email or a phone, not both.',
                code: ERROR_CODES.INVALID_INPUT,
            });
        }
        const tenantId = (await this.tenantService.resolveTenantId(input.tenantId ?? null)) ?? undefined;
        const roleIds = await this.validRoleIds(input.roleIds, tenantId);

        let user: NestAuthUser | null = null;
        let isNewUser = false;
        if (opts.createUserOnAccept) {
            user = await this.findUser(email, phone, tenantId);
        } else {
            ({ user, isNewUser } = await this.findOrCreateUser(email, phone, tenantId, input.metadata));
        }

        // One working key per address: the previous open invite stops here.
        const open = (await this.invites.find({
            where: { ...this.contactWhere(email, phone), tenantId: tenantId ? Equal(tenantId) : IsNull(), usedAt: IsNull(), revokedAt: IsNull() },
        }));
        if (open.length) {
            await this.invites.update({ id: In(open.map((i) => i.id)) }, { revokedAt: new Date() });
        }

        const invite = await this.invites.save(this.invites.create({
            email: email ?? null,
            phone: phone ?? null,
            tenantId: tenantId ?? null,
            userId: user?.id ?? null,
            roleIds,
            invitedBy: input.invitedBy ?? null,
            keyHash: 'pending',
            keyFormat: opts.keyFormat,
            expiresAt: this.expiryFromNow(),
            metadata: input.metadata ?? null,
        }));
        const key = await this.issueKey(invite);

        await this.emitInvited(invite, user, key, isNewUser, false);
        return { invite, user, isNewUser };
    }

    // ── Admin: list, resend, revoke ──────────────────────────────────────────

    /** Invites of a tenant, newest first. Pass `status` to filter. */
    async listInvites(filter: { tenantId?: string | null; status?: InviteStatus } = {}): Promise<IInvite[]> {
        this.requireRecords();
        const rows = await this.invites.find({
            where: { tenantId: filter.tenantId ? Equal(filter.tenantId) : IsNull() },
            order: { createdAt: 'DESC' },
            take: 500,
        });
        const list = rows.map((r) => this.toView(r));
        return filter.status ? list.filter((i) => i.status === filter.status) : list;
    }

    /**
     * Send an invite again: a new key and a new expiry on the same record, wrong
     * tries reset. The old key stops working at once. Accepted and revoked
     * invites are refused.
     */
    async resendInvite(id: string, scope: { tenantId?: string | null } = {}): Promise<IInvite> {
        const invite = await this.findScoped(id, scope.tenantId);
        const status = inviteStatusOf(invite);
        if (status === 'accepted') this.refuse(ERROR_CODES.INVITE_USED);
        if (status === 'revoked') this.refuse(ERROR_CODES.INVITE_REVOKED);

        invite.expiresAt = this.expiryFromNow();
        invite.attempts = 0;
        invite.lockedAt = null;
        invite.keyFormat = this.options.keyFormat;
        await this.invites.update({ id: invite.id }, {
            expiresAt: invite.expiresAt, attempts: 0, lockedAt: null, keyFormat: invite.keyFormat,
        });
        const key = await this.issueKey(invite);

        const user = invite.userId ? await this.userService.getUserById(invite.userId) : null;
        await this.emitInvited(invite, user, key, false, true);
        return this.toView(invite);
    }

    /** Revoke an open invite: its key and any acceptance token stop working. */
    async revokeInvite(id: string, scope: { tenantId?: string | null; actorId?: string } = {}): Promise<IInvite> {
        const invite = await this.findScoped(id, scope.tenantId);
        if (invite.usedAt) this.refuse(ERROR_CODES.INVITE_USED);
        if (!invite.revokedAt) {
            invite.revokedAt = new Date();
            await this.invites.update({ id: invite.id }, { revokedAt: invite.revokedAt });
            await this.eventEmitter.emitAsync(
                NestAuthEvents.INVITE_REVOKED,
                new InviteRevokedEvent({ invite, tenantId: invite.tenantId ?? undefined, actorId: scope.actorId }),
            );
        }
        return this.toView(invite);
    }

    // ── Member: check, accept ────────────────────────────────────────────────

    /**
     * Prove an invite key. The address and the key must both match one invite.
     *
     * A wrong key (or a right key with another address) answers `INVITE_INVALID`
     * and counts as a wrong try on the open invites of that address; at
     * `invite.maxAttempts` they lock. Only a correct key learns more: expired,
     * used, revoked and locked invites each answer their own code.
     */
    async checkInvite(input: { email?: string; phone?: string; key: string; tenantId?: string }): Promise<IInviteCheckResponse> {
        this.requireRecords();
        const { email, phone } = this.contactOf(input);
        const key = typeof input.key === 'string' ? input.key : '';

        const candidates = await this.invites.find({
            where: {
                ...this.contactWhere(email, phone),
                ...(input.tenantId ? { tenantId: Equal(input.tenantId) } : {}),
            },
            select: ['id', 'email', 'phone', 'tenantId', 'userId', 'roleIds', 'invitedBy', 'keyHash', 'keyFormat', 'expiresAt', 'attempts', 'lockedAt', 'usedAt', 'revokedAt', 'metadata', 'createdAt'],
            order: { createdAt: 'DESC' },
            take: 20,
        });

        const match = key ? candidates.find((c) => timingSafeEqualHex(c.keyHash, this.hashKey(c, key))) : undefined;
        if (!match) {
            await this.countWrongTry(candidates.filter((c) => inviteStatusOf(c) === 'pending'));
            this.refuse(ERROR_CODES.INVITE_INVALID);
        }

        this.assertOpen(match!);
        const invite = match!;
        const acceptanceToken = await this.jwtService.generatePurposeToken(
            { type: ACCEPTANCE_TOKEN_TYPE, iid: invite.id, kh: invite.keyHash.slice(0, 32) },
            ACCEPTANCE_TOKEN_TTL,
        );
        const user = await this.accountOf(invite);
        await this.assertNotSquatted(invite, user);
        const roles = invite.roleIds?.length ? await this.roles.find({ where: { id: In(invite.roleIds) } }) : [];
        return {
            acceptanceToken,
            acceptWith: this.options.acceptWith,
            requiresPassword: await this.needsPassword(user),
            email: invite.email,
            phone: invite.phone,
            tenantId: invite.tenantId,
            invitedBy: invite.invitedBy,
            roles: roles.map((r) => ({ id: r.id, name: r.name })),
            expiresAt: invite.expiresAt,
            metadata: invite.metadata ?? null,
        };
    }

    /**
     * Finish an invite with the token from {@link checkInvite}: create the
     * account if it doesn't exist yet, mark the invited address verified (the key
     * was delivered there), set the password when one is needed, add the invite's
     * roles, and sign the member in. The invite can be accepted once.
     */
    async acceptInvite(input: { acceptanceToken: string; password?: string }): Promise<AuthResponseDto> {
        // Under `acceptWith: 'passkey'` the only way in is registering a passkey
        // (`POST /auth/passkey/register/verify` with the acceptance token).
        if (this.options.enabled && this.options.acceptWith === 'passkey') {
            throw new BadRequestException({
                message: 'This invitation is accepted by registering a passkey.',
                code: ERROR_CODES.INVALID_INPUT,
            });
        }
        const { user, invite } = await this.redeemAcceptance(input);
        return this.authService.signInAcceptedInvite(user, invite.tenantId ?? null);
    }

    /**
     * The open invite an acceptance token stands for, and the account it is for
     * (null when it doesn't exist yet). Throws like {@link acceptInvite} when the
     * token or the invite is no longer good. Spends nothing.
     */
    async resolveAcceptance(acceptanceToken: string): Promise<{ invite: NestAuthInvite; user: NestAuthUser | null }> {
        this.requireRecords();
        const claims = await this.jwtService.verifyPurposeToken<{ iid: string; kh: string }>(acceptanceToken, ACCEPTANCE_TOKEN_TYPE);
        const invite = claims?.iid
            ? await this.invites.findOne({
                where: { id: claims.iid },
                select: ['id', 'email', 'phone', 'tenantId', 'userId', 'roleIds', 'invitedBy', 'keyHash', 'keyFormat', 'expiresAt', 'attempts', 'lockedAt', 'usedAt', 'revokedAt', 'metadata', 'createdAt'],
            })
            : null;
        // A resend changes the key hash, so a token from before it is void.
        if (!invite || !claims || invite.keyHash.slice(0, 32) !== claims.kh) {
            this.refuse(ERROR_CODES.INVITE_INVALID);
        }
        this.assertOpen(invite!);
        const user = await this.accountOf(invite!);
        await this.assertNotSquatted(invite!, user);
        return { invite: invite!, user };
    }

    /**
     * Spend an invite and prepare its account (create, verify the address,
     * password, roles, membership) without signing in. {@link acceptInvite} and
     * the passkey registration that accepts an invite both end here.
     */
    async redeemAcceptance(input: { acceptanceToken: string; password?: string }): Promise<{ user: NestAuthUser; invite: NestAuthInvite; isNewUser: boolean }> {
        const { invite, user: existing } = await this.resolveAcceptance(input?.acceptanceToken);
        const needsPassword = await this.needsPassword(existing);
        const password = typeof input.password === 'string' && input.password ? input.password : undefined;
        if (needsPassword && !password) {
            throw new BadRequestException({
                message: 'A password is required to accept this invite.',
                code: ERROR_CODES.MISSING_REQUIRED_FIELD,
            });
        }
        // Check the password before the invite is spent, so a weak one can be retried.
        if (needsPassword) {
            await assertPasswordPolicy(password!, { email: invite!.email ?? undefined });
        }

        // Spend the invite: exactly one caller wins.
        const usedAt = new Date();
        const claimed = await this.invites.update(
            { id: invite!.id, usedAt: IsNull(), revokedAt: IsNull(), lockedAt: IsNull() },
            { usedAt },
        );
        if (!claimed.affected) this.refuse(ERROR_CODES.INVITE_USED);

        let user: NestAuthUser;
        let isNewUser = false;
        try {
            if (existing) {
                user = existing;
            } else {
                user = await this.userService.createUser(
                    { email: invite!.email ?? undefined, phone: invite!.phone ?? undefined, isActive: true } as Partial<NestAuthUser>,
                    invite!.tenantId ?? undefined,
                    invite!.metadata ?? undefined,
                );
                isNewUser = true;
            }

            // The key reached this address, so the address is proven.
            const patch: Partial<NestAuthUser> = {};
            if (invite!.email && user.email === invite!.email && !user.emailVerifiedAt) patch.emailVerifiedAt = new Date();
            if (invite!.phone && user.phone === invite!.phone && !user.phoneVerifiedAt) patch.phoneVerifiedAt = new Date();
            if (needsPassword) {
                await user.setPassword(password!);
                patch.passwordHash = user.passwordHash;
                patch.passwordChangedAt = user.passwordChangedAt;
            }
            if (Object.keys(patch).length) {
                user = await this.userService.updateUser(user.id!, patch);
            }

            // The invite is the membership: make sure it exists, roles or not.
            const access = await user.getUserAccess(invite!.tenantId ?? null, true);
            if (invite!.roleIds?.length) {
                const current = await access.getRoles(invite!.tenantId ?? null);
                const ids = Array.from(new Set([...current.map((r: NestAuthRole) => r.id), ...invite!.roleIds]));
                await access.assignRoles(ids);
            }
            if (invite!.userId !== user.id) {
                await this.invites.update({ id: invite!.id }, { userId: user.id });
            }
        } catch (error) {
            // Nothing was granted: give the invite back so it can be accepted again.
            await this.invites.update({ id: invite!.id, usedAt: Equal(usedAt) }, { usedAt: null });
            throw error;
        }
        invite!.usedAt = usedAt;
        invite!.userId = user.id!;

        await this.eventEmitter.emitAsync(
            NestAuthEvents.INVITE_ACCEPTED,
            new InviteAcceptedEvent({ invite: this.withoutKey(invite!), user, isNewUser, tenantId: invite!.tenantId ?? undefined }),
        );

        return { user, invite: invite!, isNewUser };
    }

    // ── Internals ────────────────────────────────────────────────────────────

    private contactOf(input: { email?: string; phone?: string }): { email?: string; phone?: string } {
        const email = input.email ? normalizedEmail(input.email) ?? undefined : undefined;
        const phone = input.phone ? normalizedPhone(input.phone) ?? undefined : undefined;
        if (!email && !phone) {
            throw new BadRequestException({
                message: 'Either email or phone is required',
                code: ERROR_CODES.EMAIL_OR_PHONE_REQUIRED,
            });
        }
        return { email, phone };
    }

    private contactWhere(email?: string, phone?: string): { email?: any; phone?: any } {
        return email ? { email: Equal(email) } : { phone: Equal(phone) };
    }

    private async findUser(email: string | undefined, phone: string | undefined, tenantId: string | undefined): Promise<NestAuthUser | null> {
        let user: NestAuthUser | null = email ? await this.userService.getUserByEmail(email, tenantId) : null;
        if (!user && phone) user = await this.userService.getUserByPhone(phone, tenantId);
        return user ?? null;
    }

    private async findOrCreateUser(
        email: string | undefined, phone: string | undefined, tenantId: string | undefined, metadata?: Record<string, any>,
    ): Promise<{ user: NestAuthUser; isNewUser: boolean }> {
        const found = await this.findUser(email, phone, tenantId);
        if (found) return { user: found, isNewUser: false };
        // createUser is transactional and also creates the email/phone identity
        // + default access, so the member can sign in once the invite is finished.
        const user = await this.userService.createUser({ email, phone, isActive: true } as Partial<NestAuthUser>, tenantId, metadata);
        return { user, isNewUser: true };
    }

    /** The account an invite is for, if it exists yet. */
    private async accountOf(invite: NestAuthInvite): Promise<NestAuthUser | null> {
        // Always by the address the key was sent to, never by a stored user id:
        // an account whose email / phone changed since is no longer this invite's.
        return invite.email
            ? this.findUser(invite.email, undefined, invite.tenantId ?? undefined)
            : this.findUser(undefined, invite.phone ?? undefined, invite.tenantId ?? undefined);
    }

    /**
     * An account that can already be signed in to but never verified the invited
     * address may have been registered by someone else (public signup with the
     * invitee's email). The invite must not hand it roles or a verified mark
     * while that person's password still works: the owner takes the account
     * back first (forgot password, then verify), and accepts after.
     */
    private async assertNotSquatted(invite: NestAuthInvite, user: NestAuthUser | null): Promise<void> {
        if (!user) return;
        const verified = invite.email ? !!user.emailVerifiedAt : !!user.phoneVerifiedAt;
        if (verified) return;
        // Any credential someone could already sign in with counts: a password,
        // a social account (a provider may hand over an unverified email), or
        // a passkey. An account with none of them was created by an invite.
        const row = await this.userService.getUserById(user.id!, { select: ['id', 'passwordHash'] });
        const identities = await this.identities.find({ where: { user: { id: user.id } } as any });
        const hasSocial = identities.some((i) => !['email', 'phone'].includes(i.provider));
        const hasPasskey = (await this.passkeys.count({ where: { userId: user.id! } })) > 0;
        if (row?.passwordHash || hasSocial || hasPasskey) {
            throw new BadRequestException({
                message: 'An account with this address already exists but the address was never verified. Its owner signs in and verifies the address first, then accepts the invitation.',
                code: ERROR_CODES.INVITE_ACCOUNT_UNVERIFIED,
            });
        }
    }

    /** A password is set on acceptance only under `acceptWith: 'password'`, and never over an existing one. */
    private async needsPassword(user: NestAuthUser | null): Promise<boolean> {
        if (this.options.acceptWith !== 'password') return false;
        if (!user) return true;
        // `passwordHash` is not selected by default: read it explicitly, or an
        // existing password would look absent and be overwritten.
        const row = await this.userService.getUserById(user.id!, { select: ['id', 'passwordHash'] });
        return !row?.passwordHash;
    }

    private async validRoleIds(roleIds: string[] | undefined, tenantId: string | undefined): Promise<string[]> {
        const ids = Array.from(new Set((roleIds ?? []).filter((id) => typeof id === 'string' && id)));
        if (!ids.length) return [];
        const found = await this.roles.find({ where: { id: In(ids) } });
        // A role of another tenant can never be granted through an invite.
        const usable = found.filter((r) => !r.tenantId || r.tenantId === (tenantId ?? null));
        if (usable.length !== ids.length) {
            throw new BadRequestException({
                message: 'One or more roles do not exist in this tenant.',
                code: ERROR_CODES.INVALID_INPUT,
            });
        }
        return ids;
    }

    private expiryFromNow(): Date {
        const raw = this.options.expiresIn;
        const millis = typeof raw === 'number' ? raw * 1000 : (ms(raw as any) as unknown as number);
        if (!Number.isFinite(millis) || millis <= 0) throw new Error(`Invalid invite.expiresIn: ${String(raw)}`);
        return new Date(Date.now() + millis);
    }

    private secret(): string {
        const opts = this.authConfig.getConfig();
        const secret = opts.otp?.secret || opts.session?.jwt?.secret;
        if (!secret) throw new Error('Invite key secret is not configured. Set otp.secret or session.jwt.secret.');
        return secret;
    }

    /** Typed codes ignore case, spaces and dashes; link tokens are exact. */
    private normalizeKey(format: InviteKeyFormat, key: string): string {
        return format === 'code' ? key.toUpperCase().replace(/[^A-Z0-9]/g, '') : key.trim();
    }

    /** Bound to the invite id, so a key never matches another invite. */
    private hashKey(invite: Pick<NestAuthInvite, 'id' | 'keyFormat'>, key: string): string {
        return hmacSha256Hex(this.secret(), `invite-key\u001f${invite.id}\u001f${this.normalizeKey(invite.keyFormat, key)}`);
    }

    /** Make a new key for the invite, store only its hash, and return the readable key. */
    private async issueKey(invite: NestAuthInvite): Promise<string> {
        let key: string;
        if (invite.keyFormat === 'code') {
            const chars = Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
            key = `${chars.slice(0, 4)}-${chars.slice(4)}`;
        } else {
            key = randomBytes(32).toString('base64url');
        }
        invite.keyHash = this.hashKey(invite, key);
        await this.invites.update({ id: invite.id }, { keyHash: invite.keyHash });
        return key;
    }

    private async countWrongTry(open: NestAuthInvite[]): Promise<void> {
        const max = this.options.maxAttempts;
        for (const invite of open) {
            await this.invites.increment({ id: invite.id }, 'attempts', 1);
            if (invite.attempts + 1 >= max) {
                const locked = await this.invites.update({ id: invite.id, lockedAt: IsNull() }, { lockedAt: new Date() });
                if (locked.affected) {
                    invite.attempts += 1;
                    invite.lockedAt = new Date();
                    await this.eventEmitter.emitAsync(
                        NestAuthEvents.INVITE_LOCKED,
                        new InviteLockedEvent({ invite: this.withoutKey(invite), tenantId: invite.tenantId ?? undefined }),
                    );
                }
            }
        }
    }

    private assertOpen(invite: NestAuthInvite): void {
        const status = inviteStatusOf(invite);
        if (status === 'accepted') this.refuse(ERROR_CODES.INVITE_USED);
        if (status === 'revoked') this.refuse(ERROR_CODES.INVITE_REVOKED);
        if (status === 'locked' || (invite.attempts ?? 0) >= this.options.maxAttempts) this.refuse(ERROR_CODES.INVITE_LOCKED);
        if (status === 'expired') this.refuse(ERROR_CODES.INVITE_EXPIRED);
    }

    private refuse(code: string): never {
        const messages: Record<string, string> = {
            [ERROR_CODES.INVITE_INVALID]: 'This invitation is not valid.',
            [ERROR_CODES.INVITE_EXPIRED]: 'This invitation has expired. Ask for a new one.',
            [ERROR_CODES.INVITE_USED]: 'This invitation was already accepted.',
            [ERROR_CODES.INVITE_REVOKED]: 'This invitation was withdrawn.',
            [ERROR_CODES.INVITE_LOCKED]: 'This invitation is locked after too many wrong tries. Ask for a new one.',
        };
        if (code === ERROR_CODES.INVITE_LOCKED) throw new ForbiddenException({ message: messages[code], code });
        throw new BadRequestException({ message: messages[code] ?? 'This invitation is not valid.', code });
    }

    private async findScoped(id: string, tenantId?: string | null): Promise<NestAuthInvite> {
        this.requireRecords();
        const invite = await this.invites.findOne({
            where: { id, tenantId: tenantId ? Equal(tenantId) : IsNull() },
        });
        if (!invite) {
            throw new NotFoundException({ message: 'Invite not found', code: ERROR_CODES.INVITE_NOT_FOUND });
        }
        return invite;
    }

    private withoutKey(invite: NestAuthInvite): NestAuthInvite {
        const { keyHash: _keyHash, ...rest } = invite as any;
        return rest as NestAuthInvite;
    }

    private toView(invite: NestAuthInvite): IInvite {
        return {
            id: invite.id,
            email: invite.email ?? null,
            phone: invite.phone ?? null,
            tenantId: invite.tenantId ?? null,
            userId: invite.userId ?? null,
            roleIds: invite.roleIds ?? [],
            invitedBy: invite.invitedBy ?? null,
            keyFormat: invite.keyFormat,
            status: inviteStatusOf(invite),
            expiresAt: invite.expiresAt,
            attempts: invite.attempts ?? 0,
            lockedAt: invite.lockedAt ?? null,
            usedAt: invite.usedAt ?? null,
            revokedAt: invite.revokedAt ?? null,
            metadata: invite.metadata ?? null,
            createdAt: invite.createdAt,
        };
    }

    private async emitInvited(invite: NestAuthInvite, user: NestAuthUser | null, key: string, isNewUser: boolean, resent: boolean): Promise<void> {
        await this.eventEmitter.emitAsync(
            NestAuthEvents.USER_INVITED,
            new UserInvitedEvent({
                user: user as NestAuthUser,
                tenantId: invite.tenantId ?? undefined,
                token: '',
                key,
                invite: this.withoutKey(invite),
                resent,
                isNewUser,
                invitedBy: invite.invitedBy ?? undefined,
                metadata: invite.metadata ?? undefined,
            }),
        );
    }
}
