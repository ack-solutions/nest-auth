import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThan, Repository } from 'typeorm';
import { randomBytes } from 'crypto';
import {
    INestAuthTenantDiscoveryOptions,
    NestAuthOTPTypeEnum,
    NestAuthUserAccessStatusEnum,
    TenantModeEnum,
} from '@ackplus/nest-auth-contracts';
import { AuthConfigService } from '../../core/services/auth-config.service';
import { BaseAuthProvider } from '../../core/providers/base-auth.provider';
import { NestAuthIdentity } from '../../user/entities/identity.entity';
import { NestAuthUser } from '../../user/entities/user.entity';
import { NestAuthUserAccess } from '../../user/entities/user-access.entity';
import { NestAuthOTP } from '../entities/otp.entity';
import { NestAuthTenant } from '../../tenant/entities/tenant.entity';
import { DateUtil } from '../../utils/date.util';
import { burnPasswordCheck } from '../../utils/password-timing.util';

export const DEFAULT_DISCOVERY_MAX_TENANTS = 10;
export const DEFAULT_DISCOVERY_SELECTION_TTL = '5m';

/** One tenant account a sign-in matched. */
export interface TenantDiscoveryMatch {
    user: NestAuthUser;
    tenant: NestAuthTenant;
}

export interface TenantDiscoveryResult {
    matches: TenantDiscoveryMatch[];
    /** Every tenant whose account was checked (for the audit trail). */
    checkedTenantIds: string[];
}

/** What the selection token carries in the clear (it is tamper-proof: the whole token is hashed). */
interface SelectionTokenHeader {
    /** Provider the login used. */
    p: string;
    /** `guard` from the login request, if any. */
    g?: string;
}

export interface RedeemedSelection {
    providerName: string;
    guard?: string;
    user: NestAuthUser;
    tenantId: string;
}

interface ResolvedDiscoveryOptions {
    maxTenants: number;
    selectionTtlMs: number;
}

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
 *   one request has a fixed upper cost.
 * - A miss still pays for one password hash, so "no account" and "wrong
 *   password" take about the same time.
 * - Only tenants whose account the sign-in proved are ever returned.
 * - The selection token is 32 random bytes, stored only as an HMAC (one OTP row
 *   per matched account), expires quickly and is deleted when used.
 */
@Injectable()
export class LoginTenantDiscoveryService {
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
        };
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

        const candidates = await this.candidates(provider.providerName, providerIds, opts.maxTenants, guard);
        const checkedTenantIds = candidates.map((c) => c.tenant.id);

        // One verify per distinct account (an account can hold several tenants).
        const userIds = Array.from(new Set(candidates.map((c) => c.user.id)));
        const hashes = userIds.length
            ? await this.userRepository.find({
                where: { id: In(userIds) },
                select: { id: true, passwordHash: true },
            })
            : [];
        const hashById = new Map(hashes.map((u) => [u.id, u.passwordHash]));

        const proven = new Set<string>();
        let checks = 0;
        for (const userId of userIds) {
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
        // A miss must cost what a hit costs: always run at least one hash.
        if (checks === 0) {
            await burnPasswordCheck(password);
        }

        return {
            matches: candidates.filter((c) => proven.has(c.user.id)),
            checkedTenantIds,
        };
    }

    /**
     * Social / external providers: `validate()` already proved the provider
     * account, so every tenant account linked to it matches.
     */
    async discoverBySubject(
        provider: BaseAuthProvider,
        subject: string,
        guard?: string,
    ): Promise<TenantDiscoveryResult> {
        const opts = this.requireOptions();
        const candidates = await this.candidates(provider.providerName, subject ? [subject] : [], opts.maxTenants, guard);
        return { matches: candidates, checkedTenantIds: candidates.map((c) => c.tenant.id) };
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
        const encodedHeader = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');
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

        return { providerName: header.p, guard: header.g, user: access.user, tenantId };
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

    /**
     * Active (user, tenant) pairs linked to `provider` + any of `providerIds`,
     * oldest membership first, capped at `maxTenants` tenants. Inactive
     * accounts, memberships and tenants are left out, and so are tenants where
     * the account has no role for `guard` (when the login names one).
     */
    private async candidates(
        providerName: string,
        providerIds: string[],
        maxTenants: number,
        guard?: string,
    ): Promise<TenantDiscoveryMatch[]> {
        if (!providerIds.length) return [];

        const identities = await this.identityRepository.find({
            where: { provider: providerName, providerId: In(providerIds) },
            select: { id: true, userId: true },
        });
        const userIds = Array.from(new Set(identities.map((i) => i.userId).filter(Boolean)));
        if (!userIds.length) return [];

        const accesses = await this.userAccessRepository.find({
            where: { userId: In(userIds), status: NestAuthUserAccessStatusEnum.ACTIVE },
            relations: ['tenant', 'user', 'roles'],
            order: { createdAt: 'ASC', id: 'ASC' },
        });

        const out: TenantDiscoveryMatch[] = [];
        const seenTenants = new Set<string>();
        for (const access of accesses) {
            const tenant = access.tenant;
            const user = access.user;
            if (!tenant?.id || !user || tenant.isActive === false || user.isActive === false) continue;
            if (guard && !(access.roles ?? []).some((r) => r.guard === guard)) continue;
            if (seenTenants.has(tenant.id)) continue;
            seenTenants.add(tenant.id);
            out.push({ user, tenant });
            if (out.length >= maxTenants) break;
        }
        return out;
    }
}
