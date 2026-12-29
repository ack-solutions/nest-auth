import { Injectable, BadRequestException, ForbiddenException, NotFoundException, UnauthorizedException, Inject, forwardRef, OnModuleInit, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Equal, LessThan, Not, Repository } from 'typeorm';
import ms from 'ms';
import type { IPasskey, IPasskeyOptionsResponse } from '@ackplus/nest-auth-contracts';
import { AuthConfigService } from '../../core/services/auth-config.service';
import { UserService } from '../../user/services/user.service';
import { SessionManagerService } from '../../session/services/session-manager.service';
import { NestAuthUser } from '../../user/entities/user.entity';
import { NestAuthIdentity } from '../../user/entities/identity.entity';
import { NestAuthUserAccess } from '../../user/entities/user-access.entity';
import { NestAuthPasskey, NestAuthPasskeyChallenge } from '../entities/passkey.entity';
import { NestAuthEvents, ERROR_CODES } from '../../auth.constants';
import { PasskeyRegisteredEvent, PasskeyRemovedEvent } from '../events/passkey.events';
import { AuthService } from './auth.service';
import { InviteService } from './invite.service';
import { MfaService } from './mfa.service';
import type { AuthResponseDto } from '../dto/responses/auth.response.dto';

type WebAuthnLib = typeof import('@simplewebauthn/server');

/**
 * Passkey (WebAuthn) sign-in (`passkey.enabled`).
 *
 * Two ceremonies, each in two steps: the server makes a one-time challenge
 * (`…Options`), the browser answers it with the authenticator, and the server
 * checks the answer (`…Verify`) against the challenge, the origin and the
 * relying-party id.
 *
 * - **Register** adds a passkey to the signed-in user, or to the member
 *   accepting an invite (`invite.acceptWith: 'passkey'`).
 * - **Sign in** needs no identifier: the passkey itself says who the user is
 *   (a discoverable credential), so the options are the same for everyone and
 *   reveal nothing about which accounts exist.
 *
 * Only public keys are stored. A challenge is a database row, deleted when
 * answered, so it can be used once.
 */
@Injectable()
export class PasskeyService implements OnModuleInit {
    private readonly logger = new Logger(PasskeyService.name);
    private lib?: WebAuthnLib;

    constructor(
        private readonly authConfig: AuthConfigService,
        private readonly userService: UserService,
        private readonly sessionManager: SessionManagerService,
        private readonly eventEmitter: EventEmitter2,
        @InjectRepository(NestAuthPasskey)
        private readonly passkeys: Repository<NestAuthPasskey>,
        @InjectRepository(NestAuthPasskeyChallenge)
        private readonly challenges: Repository<NestAuthPasskeyChallenge>,
        @InjectRepository(NestAuthIdentity)
        private readonly identities: Repository<NestAuthIdentity>,
        @InjectRepository(NestAuthUserAccess)
        private readonly accesses: Repository<NestAuthUserAccess>,
        @Inject(forwardRef(() => AuthService))
        private readonly authService: AuthService,
        @Inject(forwardRef(() => InviteService))
        private readonly inviteService: InviteService,
        private readonly mfaService: MfaService,
    ) { }

    /** Fail at startup, not at the first sign-in, when passkeys are on but can't work. */
    onModuleInit(): void {
        const config = this.authConfig.getConfig();
        if (config.passkey?.enabled !== true) {
            if (config.invite?.enabled && config.invite?.acceptWith === 'passkey') {
                throw new Error("invite.acceptWith: 'passkey' needs passkey.enabled: true");
            }
            return;
        }
        const { rpId, origins } = this.options;
        for (const problem of passkeyConfigProblems(rpId, origins)) {
            throw new Error(problem);
        }
        this.webauthn(); // throws a clear error when @simplewebauthn/server is missing
    }

    private get options() {
        const config = this.authConfig.getConfig();
        const o = config.passkey ?? {};
        const ttl = o.challengeTtl ?? '5m';
        const ttlMs = typeof ttl === 'number' ? ttl * 1000 : (ms(ttl as any) as unknown as number);
        return {
            enabled: o.enabled === true,
            rpId: (o.rpId ?? '').trim().toLowerCase(),
            rpName: o.rpName || config.appName || 'App',
            origins: (o.origins ?? []).map((x) => String(x).trim().replace(/\/+$/, '')).filter(Boolean),
            userVerification: (['preferred', 'discouraged'].includes(o.userVerification as string) ? o.userVerification : 'required') as 'required' | 'preferred' | 'discouraged',
            attestation: (o.attestation === 'direct' ? 'direct' : 'none') as 'none' | 'direct',
            challengeTtlMs: Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : 300_000,
            revokeSessionsOnRemove: o.revokeSessionsOnRemove !== false,
        };
    }

    get enabled(): boolean {
        return this.options.enabled;
    }

    private requireEnabled(): void {
        if (!this.options.enabled) {
            throw new BadRequestException({
                message: 'Passkey sign-in is not enabled on this deployment.',
                code: ERROR_CODES.PASSKEY_NOT_ENABLED,
            });
        }
    }

    private webauthn(): WebAuthnLib {
        if (!this.lib) {
            try {
                // eslint-disable-next-line @typescript-eslint/no-require-imports
                this.lib = require('@simplewebauthn/server');
            } catch {
                throw new Error('passkey.enabled needs the @simplewebauthn/server package (v13). Install it: npm i @simplewebauthn/server');
            }
        }
        return this.lib!;
    }

    // ── Register ─────────────────────────────────────────────────────────────

    /**
     * Start registering a passkey for the signed-in user (`userId`), or for the
     * member accepting an invite (`acceptanceToken`). Passkeys the account
     * already has are excluded, so the same authenticator isn't added twice.
     */
    async registrationOptions(subject: { userId?: string | null; acceptanceToken?: string }): Promise<IPasskeyOptionsResponse> {
        this.requireEnabled();
        const opts = this.options;
        const { user, inviteId, name, handle } = await this.registrationSubject(subject);

        const existing = user ? await this.passkeys.find({ where: { userId: user.id } }) : [];
        const options = await this.webauthn().generateRegistrationOptions({
            rpName: opts.rpName,
            rpID: opts.rpId,
            userName: name,
            userDisplayName: name,
            userID: new TextEncoder().encode(handle),
            attestationType: opts.attestation,
            excludeCredentials: existing.map((p) => ({ id: p.credentialId, transports: p.transports as any })),
            authenticatorSelection: {
                // Discoverable, so sign-in needs no identifier.
                residentKey: 'required',
                userVerification: opts.userVerification,
            },
            timeout: opts.challengeTtlMs,
        });

        const challengeId = await this.saveChallenge(options.challenge, 'register', { userId: inviteId ? undefined : user?.id, inviteId });
        return { challengeId, options: options as unknown as Record<string, any> };
    }

    /**
     * Finish registering. For a signed-in user this returns the new passkey.
     * With an `acceptanceToken` it also accepts the invite (creates the account
     * if needed, verifies the address, adds the roles) and signs the member in:
     * the result is then the same as a login response.
     */
    async verifyRegistration(input: {
        userId?: string | null;
        acceptanceToken?: string;
        challengeId: string;
        response: Record<string, any>;
        label?: string;
    }): Promise<IPasskey | AuthResponseDto> {
        this.requireEnabled();
        const opts = this.options;
        const viaInvite = !!input.acceptanceToken;
        const subject = await this.registrationSubject(input);
        const challenge = await this.consumeChallenge(input.challengeId, 'register', viaInvite ? { inviteId: subject.inviteId } : { userId: subject.user?.id });

        let info: any;
        try {
            const result = await this.webauthn().verifyRegistrationResponse({
                response: input.response as any,
                expectedChallenge: challenge,
                expectedOrigin: opts.origins,
                expectedRPID: opts.rpId,
                requireUserVerification: opts.userVerification === 'required',
            });
            if (!result.verified || !result.registrationInfo) throw new Error('not verified');
            info = result.registrationInfo;
        } catch (error) {
            this.logger.debug(`Passkey registration refused: ${(error as Error)?.message}`);
            throw new BadRequestException({
                message: 'This passkey could not be verified. Please try again.',
                code: ERROR_CODES.PASSKEY_VERIFICATION_FAILED,
            });
        }

        const credentialId: string = info.credential.id;
        if (await this.passkeys.findOne({ where: { credentialId } })) {
            // Already registered (to this or another account): never a second owner.
            throw new BadRequestException({
                message: 'This passkey is already registered.',
                code: ERROR_CODES.PASSKEY_VERIFICATION_FAILED,
            });
        }

        // Only now is the invite spent: a failed ceremony leaves it open.
        let user = subject.user;
        let inviteTenantId: string | null = null;
        if (viaInvite) {
            const redeemed = await this.inviteService.redeemAcceptance({ acceptanceToken: input.acceptanceToken! });
            user = redeemed.user;
            inviteTenantId = redeemed.invite.tenantId ?? null;
        }

        let passkey: NestAuthPasskey;
        try {
            passkey = await this.passkeys.save(this.passkeys.create({
                userId: user!.id!,
                credentialId,
                publicKey: Buffer.from(info.credential.publicKey).toString('base64url'),
                counter: Number(info.credential.counter) || 0,
                transports: Array.isArray(info.credential.transports) ? info.credential.transports : (input.response as any)?.response?.transports ?? [],
                deviceType: info.credentialDeviceType,
                backedUp: info.credentialBackedUp === true,
                label: this.cleanLabel(input.label),
            }));
        } catch {
            // The unique index on the credential id: two registrations raced.
            throw new BadRequestException({
                message: 'This passkey is already registered.',
                code: ERROR_CODES.PASSKEY_VERIFICATION_FAILED,
            });
        }

        await this.eventEmitter.emitAsync(
            NestAuthEvents.PASSKEY_REGISTERED,
            new PasskeyRegisteredEvent({ user: user!, passkeyId: passkey.id, label: passkey.label ?? null }),
        );

        if (viaInvite) {
            return this.authService.signInWithPasskey(user!, inviteTenantId, { userVerified: info.userVerified === true, passkeyId: passkey.id });
        }
        return this.toView(passkey);
    }

    // ── Sign in ──────────────────────────────────────────────────────────────

    /** Start a sign-in. The same for every caller: no identifier is taken and no account is looked up. */
    async authenticationOptions(): Promise<IPasskeyOptionsResponse> {
        this.requireEnabled();
        const opts = this.options;
        const options = await this.webauthn().generateAuthenticationOptions({
            rpID: opts.rpId,
            userVerification: opts.userVerification,
            allowCredentials: [],
            timeout: opts.challengeTtlMs,
        });
        const challengeId = await this.saveChallenge(options.challenge, 'login', {});
        return { challengeId, options: options as unknown as Record<string, any> };
    }

    /**
     * Finish a sign-in. An unknown passkey, a bad signature, a wrong origin or
     * relying party and a signature counter that went back all answer the same
     * `PASSKEY_VERIFICATION_FAILED`, and are recorded on `LOGIN_FAILED`.
     */
    async verifyAuthentication(input: { challengeId: string; response: Record<string, any>; tenantId?: string }): Promise<AuthResponseDto> {
        this.requireEnabled();
        const opts = this.options;
        const challenge = await this.consumeChallenge(input.challengeId, 'login', {});

        const fail = async (reason: string): Promise<never> => {
            const error = new UnauthorizedException({
                message: 'This passkey could not be verified.',
                code: ERROR_CODES.PASSKEY_VERIFICATION_FAILED,
            });
            this.logger.debug(`Passkey sign-in refused: ${reason}`);
            await this.authService.reportPasskeyLoginFailed(Object.assign(error, { reasonDetail: reason }), input.tenantId);
            throw error;
        };

        const credentialId = typeof input.response?.id === 'string' ? input.response.id : '';
        const passkey = credentialId ? await this.passkeys.findOne({ where: { credentialId } }) : null;
        if (!passkey) return fail('unknown credential');

        let info: any;
        try {
            const result = await this.webauthn().verifyAuthenticationResponse({
                response: input.response as any,
                expectedChallenge: challenge,
                expectedOrigin: opts.origins,
                expectedRPID: opts.rpId,
                credential: {
                    id: passkey.credentialId,
                    publicKey: new Uint8Array(Buffer.from(passkey.publicKey, 'base64url')),
                    counter: Number(passkey.counter) || 0,
                    transports: passkey.transports as any,
                },
                requireUserVerification: opts.userVerification === 'required',
            });
            if (!result.verified) throw new Error('not verified');
            info = result.authenticationInfo;
        } catch (error) {
            return fail((error as Error)?.message || 'verification failed');
        }

        // A counter that did not go up (when either side counts) means a copy of
        // the key is in use. The library refuses it too; this is the backstop.
        const stored = Number(passkey.counter) || 0;
        const next = Number(info.newCounter) || 0;
        if ((stored > 0 || next > 0) && next <= stored) return fail('signature counter went back');

        const user = await this.userService.getUserById(passkey.userId);
        if (!user) return fail('account not found');

        await this.passkeys.update({ id: passkey.id }, { counter: next, lastUsedAt: new Date(), backedUp: info.credentialBackedUp === true });

        // A named tenant must be one the account is an active member of.
        if (input.tenantId) {
            const member = (await this.accesses.find({ where: { userId: user.id!, tenantId: input.tenantId }, select: ['id', 'status'] }))
                .some((r) => !r.status || String(r.status).toLowerCase() === 'active');
            if (!member) return fail('not a member of the requested tenant');
        }
        const tenantId = input.tenantId ?? (await this.onlyTenantOf(user.id!));
        return this.authService.signInWithPasskey(user, tenantId, { userVerified: info.userVerified === true, passkeyId: passkey.id });
    }

    // ── Manage ───────────────────────────────────────────────────────────────

    async listPasskeys(userId: string): Promise<IPasskey[]> {
        this.requireEnabled();
        const rows = await this.passkeys.find({ where: { userId }, order: { createdAt: 'DESC' } });
        return rows.map((r) => this.toView(r));
    }

    async renamePasskey(userId: string, id: string, label: string): Promise<IPasskey> {
        const passkey = await this.findOwned(userId, id);
        passkey.label = this.cleanLabel(label);
        await this.passkeys.update({ id: passkey.id }, { label: passkey.label });
        return this.toView(passkey);
    }

    /**
     * Remove a passkey. Refused when it is the account's last way to sign in.
     * Sessions that were created with it are ended (`passkey.revokeSessionsOnRemove`).
     */
    async removePasskey(userId: string, id: string): Promise<{ message: string; revokedSessions: number }> {
        const passkey = await this.findOwned(userId, id);
        if (!(await this.hasAnotherSignInMethod(userId, passkey.id))) {
            throw new BadRequestException({
                message: 'This is the only way to sign in to this account. Add another passkey or sign-in method first.',
                code: ERROR_CODES.PASSKEY_LAST_SIGN_IN_METHOD,
            });
        }
        await this.passkeys.delete({ id: passkey.id });

        let revokedSessions = 0;
        if (this.options.revokeSessionsOnRemove) {
            const sessions = await this.sessionManager.getUserSessions(userId);
            for (const session of sessions) {
                if ((session.data as any)?.passkeyId === passkey.id && session.id) {
                    await this.sessionManager.revokeSession(session.id);
                    revokedSessions += 1;
                }
            }
        }

        const user = await this.userService.getUserById(userId);
        await this.eventEmitter.emitAsync(
            NestAuthEvents.PASSKEY_REMOVED,
            new PasskeyRemovedEvent({ user, passkeyId: passkey.id, label: passkey.label ?? null, revokedSessions }),
        );
        return { message: 'Passkey removed', revokedSessions };
    }

    // ── Internals ────────────────────────────────────────────────────────────

    /** Who a registration is for: the session user, or the account of an open invite. */
    private async registrationSubject(subject: { userId?: string | null; acceptanceToken?: string }): Promise<{
        user: NestAuthUser | null; inviteId?: string; name: string; handle: string;
    }> {
        if (subject.acceptanceToken) {
            // Only where invites are meant to be accepted this way.
            if (this.authConfig.getConfig().invite?.acceptWith !== 'passkey') {
                throw new BadRequestException({
                    message: 'This invitation is not accepted with a passkey.',
                    code: ERROR_CODES.INVALID_INPUT,
                });
            }
            const { invite, user } = await this.inviteService.resolveAcceptance(subject.acceptanceToken);
            // An existing account that has MFA must not get a new passkey from an
            // invite key alone: the passkey would sign in without the second
            // factor from then on. Its owner signs in and adds one from there.
            if (user && (await this.mfaService.isRequiresMfa(user.id!))) {
                throw new ForbiddenException({
                    message: 'This account uses multi-factor sign-in. Sign in, then add a passkey from your account.',
                    code: ERROR_CODES.MFA_REQUIRED,
                });
            }
            return {
                user,
                inviteId: invite.id,
                name: invite.email || invite.phone || 'member',
                // The account may not exist yet; the invite id is a stable handle
                // for the authenticator. Sign-in finds the account by credential id.
                handle: user?.id ?? invite.id,
            };
        }
        const user = subject.userId ? await this.userService.getUserById(subject.userId) : null;
        if (!user) {
            throw new UnauthorizedException({ message: 'Sign in to add a passkey.', code: ERROR_CODES.UNAUTHORIZED });
        }
        return { user, name: user.email || user.phone || user.id!, handle: user.id! };
    }

    private async saveChallenge(challenge: string, purpose: 'register' | 'login', owner: { userId?: string; inviteId?: string }): Promise<string> {
        // Old rows are only clutter (an expired challenge is never accepted): sweep them here.
        await this.challenges.delete({ expiresAt: LessThan(new Date()) }).catch(() => undefined);
        const row = await this.challenges.save(this.challenges.create({
            challenge,
            purpose,
            userId: owner.userId,
            inviteId: owner.inviteId,
            expiresAt: new Date(Date.now() + this.options.challengeTtlMs),
        }));
        return row.id;
    }

    /**
     * Take a challenge out of the table: it must exist, be for this ceremony and
     * this owner, and not be expired. The delete decides the winner, so two
     * answers to one challenge cannot both pass.
     */
    private async consumeChallenge(id: string, purpose: 'register' | 'login', owner: { userId?: string; inviteId?: string }): Promise<string> {
        const invalid = () => new BadRequestException({
            message: 'This request has expired. Please start again.',
            code: ERROR_CODES.PASSKEY_CHALLENGE_INVALID,
        });
        if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) throw invalid();
        const row = await this.challenges.findOne({ where: { id } });
        if (!row) throw invalid();
        const deleted = await this.challenges.delete({ id: row.id });
        if (!deleted.affected) throw invalid();
        if (row.purpose !== purpose) throw invalid();
        if (new Date(row.expiresAt).getTime() <= Date.now()) throw invalid();
        if ((row.userId ?? null) !== (owner.userId ?? null) || (row.inviteId ?? null) !== (owner.inviteId ?? null)) throw invalid();
        return row.challenge;
    }

    private async findOwned(userId: string, id: string): Promise<NestAuthPasskey> {
        this.requireEnabled();
        const passkey = typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id)
            ? await this.passkeys.findOne({ where: { id, userId } })
            : null;
        if (!passkey) {
            throw new NotFoundException({ message: 'Passkey not found', code: ERROR_CODES.PASSKEY_NOT_FOUND });
        }
        return passkey;
    }

    /** Another passkey, a password, a social account, or a one-time-code login the account can use. */
    private async hasAnotherSignInMethod(userId: string, exceptPasskeyId: string): Promise<boolean> {
        if (await this.passkeys.count({ where: { userId, id: Not(Equal(exceptPasskeyId)) } })) return true;
        const user = await this.userService.getUserById(userId, { select: ['id', 'email', 'phone', 'passwordHash'] });
        if (user?.passwordHash) return true;
        const config = this.authConfig.getConfig();
        if (config.passwordless?.enabled && (user?.email || user?.phone)) return true;
        const identities = await this.identities.find({ where: { user: { id: userId } } as any });
        return identities.some((i) => !['email', 'phone'].includes(i.provider));
    }

    /** The tenant to sign in to when the request names none: the account's only membership, if it has exactly one. */
    private async onlyTenantOf(userId: string): Promise<string | null> {
        const rows = await this.accesses.find({ where: { userId }, select: ['id', 'tenantId', 'status'] });
        const tenantIds = Array.from(new Set(rows.filter((r) => !r.status || String(r.status).toLowerCase() === 'active').map((r) => r.tenantId).filter(Boolean)));
        return tenantIds.length === 1 ? (tenantIds[0] as string) : null;
    }

    private cleanLabel(label: unknown): string | undefined {
        if (typeof label !== 'string') return undefined;
        const trimmed = label.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 120);
        return trimmed || undefined;
    }

    private toView(p: NestAuthPasskey): IPasskey {
        return {
            id: p.id,
            label: p.label ?? null,
            deviceType: p.deviceType ?? null,
            backedUp: p.backedUp === true,
            transports: p.transports ?? [],
            createdAt: p.createdAt,
            lastUsedAt: p.lastUsedAt ?? null,
        };
    }
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const isLocalHost = (host: string) => LOCAL_HOSTS.has(host) || host.endsWith('.localhost');

/**
 * What is wrong with a passkey configuration, as messages (empty when fine).
 * These are the rules browsers enforce anyway; checking them at startup turns
 * a sign-in that silently never works into an error the developer sees.
 *
 * - `rpId` is a bare domain: no scheme, port or path.
 * - Every web origin is a full origin without a path, and is **https** unless
 *   it is a local development host (WebAuthn only runs in a secure context).
 * - Every web origin's host is `rpId` or one of its subdomains: a browser
 *   refuses a passkey request whose relying-party id isn't a suffix of the page.
 * - Native Android origins (`android:apk-key-hash:…`) are accepted as they are.
 */
export function passkeyConfigProblems(rpId: string, origins: string[]): string[] {
    const problems: string[] = [];
    if (!rpId || /[/:\s]/.test(rpId) || rpId.startsWith('.')) {
        problems.push("passkey.rpId is required and must be a bare domain (e.g. 'example.com'), without scheme, port or path");
        return problems;
    }
    if (!origins.length) {
        problems.push("passkey.origins is required: every origin the app is served from, e.g. ['https://app.example.com']");
        return problems;
    }
    for (const origin of origins) {
        if (origin.startsWith('android:apk-key-hash:')) continue;
        let url: URL;
        try {
            url = new URL(origin);
        } catch {
            problems.push(`passkey.origins: '${origin}' is not an origin (expected e.g. 'https://app.example.com')`);
            continue;
        }
        if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin) {
            problems.push(`passkey.origins: '${origin}' must be a full origin without a path or trailing slash (e.g. '${url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : 'https://app.example.com'}')`);
            continue;
        }
        const host = url.hostname.toLowerCase();
        if (url.protocol === 'http:' && !isLocalHost(host)) {
            problems.push(`passkey.origins: '${origin}' must use https. Passkeys only work in a secure context; plain http is allowed for localhost only`);
        }
        if (host !== rpId && !host.endsWith(`.${rpId}`)) {
            problems.push(`passkey.origins: '${origin}' is not on passkey.rpId '${rpId}'. The origin's host must be the rpId or one of its subdomains`);
        }
    }
    return problems;
}
