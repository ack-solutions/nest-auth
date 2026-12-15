import { BadRequestException, ForbiddenException, Injectable, Logger, Optional, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { In, LessThan, Repository } from 'typeorm';
import { randomBytes } from 'crypto';
import {
    ILoginTenantOption,
    INestAuthTenantDiscoveryOptions,
    NestAuthOTPTypeEnum,
    NestAuthUserAccessStatusEnum,
    TenantModeEnum,
} from '@ackplus/nest-auth-contracts';
import { AuthConfigService } from '../../core/services/auth-config.service';
import { BaseAuthProvider, type AuthProviderUser } from '../../core/providers/base-auth.provider';
import { NestAuthIdentity } from '../../user/entities/identity.entity';
import { NestAuthUser } from '../../user/entities/user.entity';
import { NestAuthUserAccess } from '../../user/entities/user-access.entity';
import { NestAuthOTP } from '../entities/otp.entity';
import { NestAuthTenant } from '../../tenant/entities/tenant.entity';
import { DateUtil } from '../../utils/date.util';
import { burnPasswordCheck } from '../../utils/password-timing.util';
import { ERROR_CODES, NestAuthEvents } from '../../auth.constants';
import { RequestContext } from '../../request-context/request-context';

export const DEFAULT_DISCOVERY_MAX_TENANTS = 10;
export const DEFAULT_DISCOVERY_SELECTION_TTL = '5m';

/** One tenant account a sign-in matched. */
export interface TenantDiscoveryMatch {
    user: NestAuthUser;
    tenant: NestAuthTenant;
    /**
     * How the account was found: `'link'` — the sign-in's own identity
     * (password, or a provider account already linked); `'email'` — the
     * provider's verified email (`matchSocialByEmail`), not linked yet.
     */
    via?: 'link' | 'email';
}

/** Why a matching account cannot sign in. */
export type TenantDiscoveryInactiveReason = 'account' | 'tenant' | 'membership';

export interface TenantDiscoveryInactiveMatch {
    user: NestAuthUser;
    tenant: NestAuthTenant;
    reason: TenantDiscoveryInactiveReason;
}

export interface TenantDiscoveryResult {
    matches: TenantDiscoveryMatch[];
    /** Every tenant whose account was checked (for the audit trail). */
    checkedTenantIds: string[];
    /**
     * With `reportInactive`: switched-off accounts the sign-in was PROVEN for.
     * Only filled when `matches` is empty.
     */
    inactive: TenantDiscoveryInactiveMatch[];
}

/** What the selection token carries in the clear (it is tamper-proof: the whole token is hashed). */
interface SelectionTokenHeader {
    /** Provider the login used. */
    p: string;
    /** `guard` the login was filtered by, if any. */
    g?: string;
    /** Provider subject, so an account matched by verified email can be linked once picked. */
    s?: string;
    /** Provider profile metadata stored with that link. */
    m?: Record<string, unknown>;
}

export interface RedeemedSelection {
    providerName: string;
    guard?: string;
    user: NestAuthUser;
    tenantId: string;
    /** Provider subject to link to `user` if it isn't linked yet. */
    subject?: string;
    subjectMetadata?: Record<string, unknown>;
}

export interface ResolvedDiscoveryOptions {
    maxTenants: number;
    selectionTtlMs: number;
    reportInactive: boolean;
    matchSocialByEmail: boolean;
    passwordReset: boolean;
    resolveGuard?: INestAuthTenantDiscoveryOptions['resolveGuard'];
    describeTenants?: INestAuthTenantDiscoveryOptions['describeTenants'];
}

interface CandidateSet {
    active: TenantDiscoveryMatch[];
    inactive: TenantDiscoveryInactiveMatch[];
}

/** Error answer per inactive reason. */
const INACTIVE_ERRORS: Record<TenantDiscoveryInactiveReason, { code: string; message: string; status: 401 | 403 }> = {
    account: { code: ERROR_CODES.ACCOUNT_INACTIVE, message: 'Your account is suspended, please contact support', status: 401 },
    tenant: { code: ERROR_CODES.TENANT_INACTIVE, message: 'This organization is switched off. Please contact its administrator.', status: 403 },
    membership: { code: ERROR_CODES.MEMBERSHIP_INACTIVE, message: 'Your access to this organization is switched off. Please contact its administrator.', status: 403 },
};

/**
 * `tenant.discoverOnLogin` — an ISOLATED-mode login that does not name its
 * tenant.
 *
 * In ISOLATED mode the same email is a separate account (and password) in each
 * tenant. This service finds the accounts a sign-in can belong to, proves the
 * sign-in against each one inside ONE login attempt, and hands out a single-use
 * token when the member has to pick between several.
 *
 * Security properties:
 * - At most `maxTenants` tenants are checked, one password hash at a time, so
 *   one request has a fixed upper cost. Accounts left out are reported
 *   (`TENANT_DISCOVERY_CAPPED` + a warning log), never silently lost.
 * - A miss still pays for one password hash, so "no account" and "wrong
 *   password" take about the same time.
 * - Only tenants whose account the sign-in proved are ever returned, and a
 *   switched-off account is only reported once the sign-in is proven.
 * - The selection token is 32 random bytes, stored only as an HMAC (one OTP row
 *   per matched account), expires quickly and is deleted when used.
 */
@Injectable()
export class LoginTenantDiscoveryService {
    private static readonly logger = new Logger('LoginTenantDiscovery');

    constructor(
        @InjectRepository(NestAuthIdentity)
        private readonly identityRepository: Repository<NestAuthIdentity>,
        @InjectRepository(NestAuthUser)
        private readonly userRepository: Repository<NestAuthUser>,
        @InjectRepository(NestAuthUserAccess)
        private readonly userAccessRepository: Repository<NestAuthUserAccess>,
        @InjectRepository(NestAuthOTP)
        private readonly otpRepository: Repository<NestAuthOTP>,
        private readonly authConfigService: AuthConfigService,
        @Optional() private readonly eventEmitter?: EventEmitter2,
    ) { }

    /** Resolved options, or `null` when discovery is off for this deployment. */
    options(): ResolvedDiscoveryOptions | null {
        const tenant = this.authConfigService.getConfig().tenant;
        if (!tenant?.enabled) return null;
        if ((tenant.mode ?? TenantModeEnum.ISOLATED) !== TenantModeEnum.ISOLATED) return null;

        const raw = tenant.discoverOnLogin;
        if (!raw) return null;
        const opts: INestAuthTenantDiscoveryOptions = raw === true ? {} : raw;
        if (opts.enabled === false) return null;

        const max = Number(opts.maxTenants ?? DEFAULT_DISCOVERY_MAX_TENANTS);
        const ttl = DateUtil.parseDuration(opts.selectionTokenTtl ?? DEFAULT_DISCOVERY_SELECTION_TTL);
        return {
            maxTenants: Number.isFinite(max) && max >= 1 ? Math.floor(max) : DEFAULT_DISCOVERY_MAX_TENANTS,
            selectionTtlMs: Number.isFinite(ttl) && ttl > 0 ? ttl : DateUtil.parseDuration(DEFAULT_DISCOVERY_SELECTION_TTL),
            reportInactive: opts.reportInactive === true,
            matchSocialByEmail: opts.matchSocialByEmail === true,
            passwordReset: opts.passwordReset === true,
            resolveGuard: typeof opts.resolveGuard === 'function' ? opts.resolveGuard : undefined,
            describeTenants: typeof opts.describeTenants === 'function' ? opts.describeTenants : undefined,
        };
    }

    /**
     * The guard a discovery request is filtered by: the body's, or
     * `resolveGuard(request)` when the body has none. A body guard that differs
     * from the resolved one is refused (`GUARD_MISMATCH`), so a client cannot
     * point the search at another application's tenants.
     */
    async resolveGuard(bodyGuard?: string | null): Promise<string | undefined> {
        const opts = this.requireOptions();
        const fromBody = typeof bodyGuard === 'string' && bodyGuard ? bodyGuard : undefined;
        if (!opts.resolveGuard) return fromBody;

        const resolved = await opts.resolveGuard(RequestContext.currentRequest());
        const fromServer = typeof resolved === 'string' && resolved ? resolved : undefined;
        if (fromServer && fromBody && fromServer !== fromBody) {
            throw new BadRequestException({
                message: 'This sign-in is not allowed for this application.',
                code: ERROR_CODES.GUARD_MISMATCH,
            });
        }
        return fromServer ?? fromBody;
    }

    /**
     * Password providers: check `password` against every tenant account for the
     * identifier (capped), one hash at a time.
     */
    async discoverByPassword(
        provider: BaseAuthProvider,
        credentials: any,
        guard?: string,
    ): Promise<TenantDiscoveryResult> {
        const opts = this.requireOptions();
        const providerIds = provider.discoveryProviderIds(credentials);
        const password = credentials?.password;

        const userIds = await this.linkedUserIds(provider.providerName, providerIds);
        const set = await this.candidates(userIds, opts, guard, provider.providerName);
        const checkedTenantIds = set.active.map((c) => c.tenant.id);

        const checked = new Set<string>();
        const proven = new Set<string>();
        let checks = 0;
        const prove = async (ids: string[]) => {
            const todo = ids.filter((id) => !checked.has(id));
            if (!todo.length) return;
            todo.forEach((id) => checked.add(id));
            const hashes = await this.userRepository.find({
                where: { id: In(todo) },
                select: { id: true, passwordHash: true },
            });
            const hashById = new Map(hashes.map((u) => [u.id, u.passwordHash]));
            for (const userId of todo) {
                const stored = hashById.get(userId);
                if (!stored) continue;
                const probe = new NestAuthUser();
                probe.id = userId;
                probe.passwordHash = stored;
                checks++;
                if (typeof password === 'string' && (await probe.validatePassword(password))) {
                    proven.add(userId);
                }
            }
        };

        // One verify per distinct account (an account can hold several tenants).
        await prove(Array.from(new Set(set.active.map((c) => c.user.id))));
        const matches = set.active.filter((c) => proven.has(c.user.id));

        // `reportInactive`: nothing active matched — was the password right for
        // an account that is switched off? Only then is that said.
        let inactive: TenantDiscoveryInactiveMatch[] = [];
        if (!matches.length && opts.reportInactive && set.inactive.length) {
            await prove(Array.from(new Set(set.inactive.map((c) => c.user.id))));
            inactive = set.inactive.filter((c) => proven.has(c.user.id));
            checkedTenantIds.push(...set.inactive.map((c) => c.tenant.id));
        }

        // A miss must cost what a hit costs: always run at least one hash.
        if (checks === 0) {
            await burnPasswordCheck(password);
        }

        return { matches, checkedTenantIds, inactive };
    }

    /**
     * Social / external providers: `validate()` already proved the provider
     * account, so every tenant account linked to it matches — and, with
     * `matchSocialByEmail`, every account whose email is the provider's
     * verified email and that has no account of this provider linked yet.
     */
    async discoverBySubject(
        provider: BaseAuthProvider,
        validated: AuthProviderUser | string,
        guard?: string,
    ): Promise<TenantDiscoveryResult> {
        const opts = this.requireOptions();
        const subject = typeof validated === 'string' ? validated : validated?.userId;
        const linked = await this.linkedUserIds(provider.providerName, subject ? [subject] : []);

        let byEmail: string[] = [];
        if (opts.matchSocialByEmail && typeof validated === 'object' && validated) {
            byEmail = await this.verifiedEmailUserIds(provider, validated, linked);
        }

        const set = await this.candidates([...linked, ...byEmail], opts, guard, provider.providerName);
        const emailOnly = new Set(byEmail);
        const matches: TenantDiscoveryMatch[] = set.active.map((m) => ({
            ...m,
            via: emailOnly.has(m.user.id) ? 'email' : 'link',
        }));
        const inactive = !matches.length && opts.reportInactive ? set.inactive : [];
        return {
            matches,
            checkedTenantIds: [...set.active, ...inactive].map((c) => c.tenant.id),
            inactive,
        };
    }

    /**
     * Accounts of an email / phone across tenants, for forgot-password without a
     * tenant (`passwordReset`). Same filters and cap as a discovery login.
     */
    async discoverForPasswordReset(provider: BaseAuthProvider, identifier: string, guard?: string): Promise<TenantDiscoveryMatch[]> {
        const opts = this.requireOptions();
        const providerIds = provider.discoveryProviderIds({ email: identifier, phone: identifier });
        const userIds = await this.linkedUserIds(provider.providerName, providerIds);
        const set = await this.candidates(userIds, opts, guard, provider.providerName);
        return set.active;
    }

    /**
     * How many tenants an identifier can sign in to — the number a discovery
     * login checks before `maxTenants` cuts it. Use it to enforce your own
     * "tenants per email" limit with the same counting rules: active account,
     * tenant and membership, and with `guard`, only tenants where the account
     * has a role for that guard. Not capped.
     */
    async countLoginTenants(params: {
        email?: string;
        phone?: string;
        providerName?: string;
        providerId?: string;
        guard?: string;
    }): Promise<number> {
        let providerName = params.providerName;
        let providerIds: string[] = [];
        if (params.providerName && params.providerId) {
            providerIds = [params.providerId];
        } else if (params.email) {
            providerName = 'email';
            providerIds = Array.from(new Set([params.email, params.email.trim().toLowerCase()]));
        } else if (params.phone) {
            providerName = 'phone';
            providerIds = [params.phone];
        }
        if (!providerName || !providerIds.length) return 0;
        const userIds = await this.linkedUserIds(providerName, providerIds);
        const set = await this.candidates(userIds, null, params.guard, providerName);
        return set.active.length;
    }

    /** Throw the `reportInactive` answer for proven, switched-off accounts. */
    throwInactive(inactive: TenantDiscoveryInactiveMatch[]): never {
        const order: TenantDiscoveryInactiveReason[] = ['account', 'tenant', 'membership'];
        const reason = order.find((r) => inactive.some((i) => i.reason === r)) ?? 'account';
        const { code, message, status } = INACTIVE_ERRORS[reason];
        const body = {
            message,
            code,
            tenants: inactive.map((i) => ({ id: i.tenant.id, slug: i.tenant.slug, name: i.tenant.name, reason: i.reason })),
        };
        throw status === 401 ? new UnauthorizedException(body) : new ForbiddenException(body);
    }

    /**
     * The tenant options sent to the client, with `describeTenants` metadata.
     * A failing hook never fails the sign-in: the options go out without it.
     */
    async describe(tenants: Array<Pick<NestAuthTenant, 'id' | 'slug' | 'name'>>): Promise<ILoginTenantOption[]> {
        const options: ILoginTenantOption[] = tenants.map((t) => ({ id: t.id, slug: t.slug, name: t.name }));
        const hook = this.options()?.describeTenants;
        if (!hook || !options.length) return options;
        try {
            const described = await hook(options.map((o) => ({ ...o })), { request: RequestContext.currentRequest() });
            const byId = new Map<string, Record<string, unknown>>();
            for (const entry of Array.isArray(described) ? described : []) {
                if (entry && typeof entry.id === 'string' && entry.metadata && typeof entry.metadata === 'object') {
                    byId.set(entry.id, entry.metadata);
                }
            }
            return options.map((o) => (byId.has(o.id) ? { ...o, metadata: byId.get(o.id) } : o));
        } catch (error) {
            LoginTenantDiscoveryService.logger.warn(
                `tenant.discoverOnLogin.describeTenants failed; sending tenants without metadata. ${(error as Error)?.message ?? error}`,
            );
            return options;
        }
    }

    /**
     * Store a single-use selection token for the matched accounts.
     * Returns the raw token (shown to the client once) and its expiry.
     */
    async issueSelectionToken(
        matches: TenantDiscoveryMatch[],
        header: SelectionTokenHeader,
    ): Promise<{ selectionToken: string; expiresAt: Date }> {
        const opts = this.requireOptions();
        const compact: SelectionTokenHeader = { ...header };
        if (compact.m && JSON.stringify(compact.m).length > 2048) delete compact.m;
        const encodedHeader = Buffer.from(JSON.stringify(compact), 'utf8').toString('base64url');
        const selectionToken = `${encodedHeader}.${randomBytes(32).toString('base64url')}`;
        const expiresAt = new Date(Date.now() + opts.selectionTtlMs);

        // Opportunistic cleanup of tokens nobody redeemed.
        await this.otpRepository
            .delete({ type: NestAuthOTPTypeEnum.TENANT_SELECTION, expiresAt: LessThan(new Date()) })
            .catch(() => undefined);

        const userIds = Array.from(new Set(matches.map((m) => m.user.id)));
        const rows: NestAuthOTP[] = [];
        for (const userId of userIds) {
            const row = this.otpRepository.create({
                userId,
                type: NestAuthOTPTypeEnum.TENANT_SELECTION,
                expiresAt,
            });
            await row.setCode(selectionToken);
            rows.push(row);
        }
        await this.otpRepository.save(rows);
        return { selectionToken, expiresAt };
    }

    /**
     * Redeem a selection token for one tenant. Single use: the token is deleted
     * whether or not the tenant was one it offered. Returns `null` when the
     * token is unknown, expired or already used, or the tenant isn't valid for
     * it any more (membership or account deactivated since).
     */
    async redeemSelectionToken(selectionToken: string, tenantId: string): Promise<RedeemedSelection | null> {
        if (typeof selectionToken !== 'string' || typeof tenantId !== 'string' || !selectionToken || !tenantId) {
            return null;
        }
        const header = this.parseHeader(selectionToken);
        if (!header) return null;

        const probe = this.otpRepository.create({ type: NestAuthOTPTypeEnum.TENANT_SELECTION });
        await probe.setCode(selectionToken);
        const rows = await this.otpRepository.find({
            where: { type: NestAuthOTPTypeEnum.TENANT_SELECTION, code: probe.code },
            select: { id: true, userId: true, expiresAt: true },
        });
        if (!rows.length) return null;

        // Claim the token. Under a race only one request deletes the rows.
        const deleted = await this.otpRepository.delete({ id: In(rows.map((r) => r.id)) });
        if (typeof deleted.affected === 'number' && deleted.affected < rows.length) {
            return null;
        }
        if (rows.some((r) => new Date(r.expiresAt).getTime() <= Date.now())) {
            return null;
        }

        const access = await this.userAccessRepository.findOne({
            where: {
                userId: In(rows.map((r) => r.userId)),
                tenant: { id: tenantId },
                status: NestAuthUserAccessStatusEnum.ACTIVE,
            },
            relations: ['tenant', 'user', 'roles'],
        });
        if (!access?.user || access.user.isActive === false || access.tenant?.isActive === false) {
            return null;
        }
        if (header.g && !(access.roles ?? []).some((r) => r.guard === header.g)) {
            return null;
        }

        return {
            providerName: header.p,
            guard: header.g,
            user: access.user,
            tenantId,
            ...(header.s ? { subject: header.s, subjectMetadata: header.m } : {}),
        };
    }

    private parseHeader(token: string): SelectionTokenHeader | null {
        const dot = token.indexOf('.');
        if (dot <= 0) return null;
        try {
            const parsed = JSON.parse(Buffer.from(token.slice(0, dot), 'base64url').toString('utf8'));
            return parsed && typeof parsed.p === 'string' ? parsed : null;
        } catch {
            return null;
        }
    }

    private requireOptions(): ResolvedDiscoveryOptions {
        const opts = this.options();
        if (!opts) throw new Error('tenant.discoverOnLogin is not enabled');
        return opts;
    }

    /** Accounts holding an identity of `providerName` with any of `providerIds`. */
    private async linkedUserIds(providerName: string, providerIds: string[]): Promise<string[]> {
        if (!providerIds.length) return [];
        const identities = await this.identityRepository.find({
            where: { provider: providerName, providerId: In(providerIds) },
            select: { id: true, userId: true },
        });
        return Array.from(new Set(identities.map((i) => i.userId).filter(Boolean)));
    }

    /**
     * `matchSocialByEmail`: accounts whose email is the provider's VERIFIED
     * email and that have no account of this provider linked yet (so one
     * account never ends up with two different provider accounts).
     */
    private async verifiedEmailUserIds(
        provider: BaseAuthProvider,
        validated: AuthProviderUser,
        alreadyLinked: string[],
    ): Promise<string[]> {
        // Always demand the provider's verification here, whatever
        // social.requireVerifiedEmailForLinking says: discovery reaches across
        // every tenant, so an unverified claim would be a takeover across all.
        if (validated.emailVerified !== true || typeof validated.email !== 'string' || !validated.email.trim()) return [];
        const email = validated.email.trim();
        const users = await this.userRepository.find({
            where: { email: In(Array.from(new Set([email, email.toLowerCase()]))) },
            select: { id: true },
        });
        const ids = users.map((u) => u.id).filter((id) => !alreadyLinked.includes(id));
        if (!ids.length) return [];
        const withProvider = await this.identityRepository.find({
            where: { provider: provider.providerName, userId: In(ids) },
            select: { id: true, userId: true },
        });
        const taken = new Set(withProvider.map((i) => i.userId));
        return ids.filter((id) => !taken.has(id));
    }

    /**
     * (user, tenant) pairs for `userIds`, oldest membership first. Active pairs
     * are capped at `maxTenants` (pass `null` options for no cap); pairs whose
     * account, tenant or membership is switched off are collected separately
     * (for `reportInactive`), also capped. With `guard`, only tenants where the
     * account has a role for it count. When the cap leaves active accounts
     * out, that is logged and `TENANT_DISCOVERY_CAPPED` is emitted.
     */
    private async candidates(
        userIds: string[],
        opts: ResolvedDiscoveryOptions | null,
        guard: string | undefined,
        providerName: string,
    ): Promise<CandidateSet> {
        if (!userIds.length) return { active: [], inactive: [] };
        const cap = opts?.maxTenants ?? Number.POSITIVE_INFINITY;
        const collectInactive = opts?.reportInactive === true;

        const accesses = await this.userAccessRepository.find({
            where: {
                userId: In(userIds),
                ...(collectInactive ? {} : { status: NestAuthUserAccessStatusEnum.ACTIVE }),
            },
            relations: ['tenant', 'user', 'roles'],
            order: { createdAt: 'ASC', id: 'ASC' },
        });

        const active: TenantDiscoveryMatch[] = [];
        const inactive: TenantDiscoveryInactiveMatch[] = [];
        const dropped: Array<{ userId: string; tenantId: string }> = [];
        const seenTenants = new Set<string>();
        for (const access of accesses) {
            const tenant = access.tenant;
            const user = access.user;
            if (!tenant?.id || !user) continue;
            if (guard && !(access.roles ?? []).some((r) => r.guard === guard)) continue;

            const reason: TenantDiscoveryInactiveReason | null =
                user.isActive === false ? 'account'
                    : tenant.isActive === false ? 'tenant'
                        : access.status !== NestAuthUserAccessStatusEnum.ACTIVE ? 'membership'
                            : null;

            if (reason) {
                if (collectInactive && inactive.length < cap) inactive.push({ user, tenant, reason });
                continue;
            }
            if (seenTenants.has(tenant.id)) continue;
            seenTenants.add(tenant.id);
            if (active.length >= cap) {
                dropped.push({ userId: user.id, tenantId: tenant.id });
                continue;
            }
            active.push({ user, tenant });
        }

        // A tenant reachable through an active account is not reported as off.
        const reachable = new Set(active.map((a) => a.tenant.id));
        const inactiveOut = inactive.filter((i) => !reachable.has(i.tenant.id));

        if (dropped.length && opts) {
            this.reportCapped(providerName, userIds, active.length + dropped.length, opts.maxTenants, dropped);
        }
        return { active, inactive: inactiveOut };
    }

    private reportCapped(
        providerName: string,
        userIds: string[],
        found: number,
        maxTenants: number,
        dropped: Array<{ userId: string; tenantId: string }>,
    ): void {
        const droppedTenantIds = dropped.map((d) => d.tenantId);
        LoginTenantDiscoveryService.logger.warn(
            `tenant.discoverOnLogin.maxTenants (${maxTenants}) left ${dropped.length} of ${found} tenant(s) out of a ` +
            `${providerName} sign-in; those accounts can only sign in by naming the tenant. ` +
            `Accounts: ${Array.from(new Set(dropped.map((d) => d.userId))).join(', ')}`,
        );
        try {
            this.eventEmitter?.emit(NestAuthEvents.TENANT_DISCOVERY_CAPPED, {
                providerName,
                userIds,
                found,
                maxTenants,
                droppedTenantIds,
            });
        } catch {
            /* listeners must not break sign-in */
        }
    }
}
