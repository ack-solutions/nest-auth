import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { randomBytes } from 'crypto';
import ms from 'ms';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { AuthStateCache } from './auth-state-cache';
import { AuthConfigService } from './auth-config.service';
import { NestAuthEvents } from '../../auth.constants';
import { NestAuthUser } from '../../user/entities/user.entity';

/** DI token for the {@link AuthStateCache} backing {@link NestAuthCacheService}. */
export const AUTH_STATE_CACHE = 'NEST_AUTH_STATE_CACHE';

/**
 * The per-request user facts the guard needs, and nothing else.
 *
 * Deliberately NOT the user row: caching a whole entity invites staleness bugs
 * in fields nobody checked. These three are the only ones the guard reads.
 */
export interface CachedUserState {
    isActive: boolean;
    mustChangePassword: boolean;
    emailVerified: boolean;
    /** Contact-verification policy inputs (2.20.0). Entries without them are re-read. */
    phoneVerified: boolean;
    hasEmail: boolean;
    hasPhone: boolean;
    /** Account creation time (ms), for `registration.verification.appliesFrom`. */
    createdAt: number | null;
}

/** An entry cached by a version before 2.20.0 lacks the verification fields: treat it as a miss. */
function isCurrentUserState(state: CachedUserState | null | undefined): state is CachedUserState {
    return !!state && typeof state.hasEmail === 'boolean' && typeof state.phoneVerified === 'boolean';
}

/**
 * A session's resolved grants, cached with the authz version markers they
 * were resolved under. Valid only while both markers are unchanged.
 */
export interface CachedSessionAuthz {
    /** User authz marker at resolve time. */
    uv: string;
    /** Role-catalog marker at resolve time. */
    rv: string;
    roles: any[];
    permissions: string[];
    /** False when the tenant membership (or platform access) was missing or inactive. */
    hasAccess: boolean;
    /** When it was resolved (ms since epoch). */
    at: number;
}

/** What the guard reads in one round trip before authorizing a JWT request. */
export interface GuardPrefetch {
    userState: CachedUserState | null;
    userVersion: string | null;
    roleVersion: string | null;
    sessionAuthz: CachedSessionAuthz | null;
}

/** How long a version marker lives; far longer than any cached entry that records it. */
const AUTHZ_VERSION_TTL_SECONDS = 30 * 24 * 60 * 60;

/** Default backstop TTL of a session's cached grants. */
export const DEFAULT_DISTRIBUTED_AUTHZ_TTL_SECONDS = 300;
export const DEFAULT_IN_PROCESS_AUTHZ_TTL_SECONDS = 30;

/** Default TTL when the cache is shared across instances (Redis). */
export const DEFAULT_DISTRIBUTED_USER_STATE_TTL_SECONDS = 300;
/** Default TTL for the in-process cache, where invalidation is local only. */
export const DEFAULT_IN_PROCESS_USER_STATE_TTL_SECONDS = 5;

/**
 * Caches the small amount of user state the auth guard needs on every request,
 * so a warm authenticated request costs NO database query.
 *
 * ## Why this exists
 *
 * The guard used to run `SELECT id, isActive, mustChangePassword,
 * emailVerifiedAt FROM nest_auth_users WHERE id = $1` on every single
 * authenticated request, even with the Redis session store. That is one
 * database round trip per API call, for data that changes very rarely.
 *
 * ## Correctness over speed
 *
 * A stale `isActive` is an authentication bypass: a deactivated account would
 * keep working until the entry expired. So this cache is only safe because
 * every write to those fields invalidates it:
 *
 * 1. {@link NestAuthUserCacheSubscriber} — a TypeORM entity subscriber on
 *    `NestAuthUser`. This is the real chokepoint: it fires for `UserService`
 *    writes AND for a bare `user.save()` anywhere in the codebase.
 * 2. `AuthSessionEventListener` — already revokes every session when an account
 *    is deactivated or deleted, so those accounts lose their session outright.
 * 3. {@link invalidateUser} — exported for writes the ORM cannot see (raw SQL,
 *    a QueryBuilder bulk `UPDATE`, a migration, another service sharing the
 *    database).
 *
 * The TTL is the backstop for (3) when someone forgets, not the primary
 * mechanism.
 *
 * ## Defaults
 *
 * Enabled by default ONLY when the cache is shared across instances (the Redis
 * session store), because that is the configuration where invalidation on one
 * instance reaches the others. With the database or memory session store the
 * cache is per process, so it is OFF by default and must be opted into with
 * `session.userStateCache.enabled: true` — accepting a staleness window of
 * `ttlSeconds` on other instances.
 */
@Injectable()
export class NestAuthCacheService {
    private static readonly logger = new Logger('NestAuthCache');

    constructor(
        @Inject(AUTH_STATE_CACHE) private readonly cache: AuthStateCache,
        @Optional() private readonly eventEmitter?: EventEmitter2,
    ) { }

    /** Is the cache shared across API instances? */
    get distributed(): boolean {
        return this.cache.distributed;
    }

    /**
     * Is user-state caching on? See the class docs for why the default differs
     * between a shared and a per-process cache.
     */
    get enabled(): boolean {
        const configured = AuthConfigService.getOptions()?.session?.userStateCache?.enabled;
        if (typeof configured === 'boolean') return configured;
        return this.cache.distributed;
    }

    /** How long a cached entry may live. */
    get ttlSeconds(): number {
        const configured = AuthConfigService.getOptions()?.session?.userStateCache?.ttlSeconds;
        if (typeof configured === 'number' && configured > 0) return Math.floor(configured);
        return this.cache.distributed
            ? DEFAULT_DISTRIBUTED_USER_STATE_TTL_SECONDS
            : DEFAULT_IN_PROCESS_USER_STATE_TTL_SECONDS;
    }

    private userStateKey(userId: string): string {
        return `user-state:${userId}`;
    }

    /**
     * The guard's user-state read.
     *
     * Returns `null` when the account does not exist. A missing account is
     * never cached — it must stay a hard database answer, so a deleted account
     * can never be served from a stale entry.
     */
    async getUserState(userId: string, prefetched?: GuardPrefetch): Promise<CachedUserState | null> {
        if (!userId) return null;

        if (this.enabled) {
            const hit = prefetched
                ? prefetched.userState
                : await this.cache.get<CachedUserState>(this.userStateKey(userId));
            if (isCurrentUserState(hit)) return hit;
        }

        const user = await NestAuthUser.findOne({
            where: { id: userId },
            select: ['id', 'isActive', 'mustChangePassword', 'emailVerifiedAt', 'phoneVerifiedAt', 'email', 'phone', 'createdAt'],
        });

        if (!user) return null;

        const created = user.createdAt ? new Date(user.createdAt).getTime() : NaN;
        const state: CachedUserState = {
            isActive: user.isActive !== false,
            mustChangePassword: user.mustChangePassword === true,
            emailVerified: !!user.emailVerifiedAt,
            phoneVerified: !!user.phoneVerifiedAt,
            hasEmail: !!user.email,
            hasPhone: !!user.phone,
            createdAt: Number.isFinite(created) ? created : null,
        };

        if (this.enabled) {
            await this.cache.set(this.userStateKey(userId), state, this.ttlSeconds);
        }

        return state;
    }

    /**
     * Drop an account's cached state so the very next request re-reads it.
     *
     * Call this after any write to `isActive`, `mustChangePassword` or
     * `emailVerifiedAt` that the ORM cannot see — raw SQL, a QueryBuilder bulk
     * `UPDATE`, a migration, or another service writing the same database.
     * Writes that go through TypeORM are already covered by
     * {@link NestAuthUserCacheSubscriber}.
     *
     * Safe to call when caching is disabled: it is then a no-op delete.
     *
     * @example
     * ```ts
     * await this.dataSource.query(
     *   'UPDATE nest_auth_users SET "isActive" = false WHERE id = $1', [userId],
     * );
     * await this.nestAuthCache.invalidateUser(userId); // without this, stale until TTL
     * ```
     */
    async invalidateUser(userId: string): Promise<void> {
        if (!userId) return;
        await this.cache.del(this.userStateKey(userId));
        this.eventEmitter?.emit(NestAuthEvents.USER_STATE_INVALIDATED, { userId });
    }

    /** Invalidate several accounts — e.g. after a bulk deactivation. */
    async invalidateUsers(userIds: string[]): Promise<void> {
        await Promise.all((userIds ?? []).map((id) => this.invalidateUser(id)));
    }

    // ------------------------------------------------------------------
    // Authorization versions (live session roles)
    // ------------------------------------------------------------------
    //
    // Two markers decide whether a session's cached grants are current:
    //   - `authz-v:u:<userId>` moves when THAT user's access changes (role
    //     assigned/removed, membership status, platform access);
    //   - `authz-v:roles` moves when any role or permission definition
    //     changes (a role's permission list, a rename, a delete).
    // A marker is an opaque random token, not a counter: a missing marker is
    // re-initialised to a NEW token on read, so "missing" can never compare
    // equal to a recorded value after an eviction.

    private userAuthzKey(userId: string): string {
        return `authz-v:u:${userId}`;
    }

    private static readonly ROLE_CATALOG_KEY = 'authz-v:roles';

    private sessionAuthzKey(sessionId: string): string {
        return `authz:s:${sessionId}`;
    }

    private revokedKey(sessionId: string): string {
        return `revoked:s:${sessionId}`;
    }

    private accessKeyKey(publicKey: string): string {
        return `access-key:${publicKey}`;
    }

    private static newMarker(): string {
        return `${Date.now().toString(36)}.${randomBytes(6).toString('hex')}`;
    }

    /** Read several keys in one round trip when the backend supports it. */
    private async getMany<T = unknown>(keys: string[]): Promise<(T | null)[]> {
        if (typeof this.cache.mget === 'function') {
            return this.cache.mget<T>(keys);
        }
        return Promise.all(keys.map((key) => this.cache.get<T>(key)));
    }

    /**
     * Mark a user's grants as changed: every live session of that user
     * re-resolves roles and permissions on its next request (on every instance
     * when the cache is shared).
     *
     * Library writes call this for you (TypeORM subscribers on the access
     * entities, plus the role and permission services). Call it yourself after
     * changing a user's roles or memberships with raw SQL, a bulk `UPDATE`, or
     * from another application.
     */
    async invalidateAuthz(userId: string): Promise<void> {
        if (!userId) return;
        await this.cache.set(this.userAuthzKey(userId), NestAuthCacheService.newMarker(), AUTHZ_VERSION_TTL_SECONDS);
        // Also drop any cached API-key resolutions for this user lazily: they
        // record the same marker and re-resolve on mismatch.
        this.eventEmitter?.emit(NestAuthEvents.AUTHZ_CHANGED, { scope: 'user', userId });
    }

    /**
     * Mark every role/permission definition as changed: every live session
     * re-resolves on its next request. Called for role and permission edits.
     */
    async invalidateAllAuthz(): Promise<void> {
        await this.cache.set(NestAuthCacheService.ROLE_CATALOG_KEY, NestAuthCacheService.newMarker(), AUTHZ_VERSION_TTL_SECONDS);
        this.eventEmitter?.emit(NestAuthEvents.AUTHZ_CHANGED, { scope: 'roles' });
    }

    /** Return the markers, initialising any that are missing. */
    async resolveAuthzVersions(
        userId: string,
        known?: { userVersion: string | null; roleVersion: string | null },
    ): Promise<{ userVersion: string; roleVersion: string }> {
        let userVersion = known?.userVersion ?? null;
        let roleVersion = known?.roleVersion ?? null;
        if (!known) {
            [userVersion, roleVersion] = await this.getMany<string>([
                this.userAuthzKey(userId),
                NestAuthCacheService.ROLE_CATALOG_KEY,
            ]);
        }
        if (!userVersion) {
            userVersion = NestAuthCacheService.newMarker();
            await this.cache.set(this.userAuthzKey(userId), userVersion, AUTHZ_VERSION_TTL_SECONDS);
        }
        if (!roleVersion) {
            roleVersion = NestAuthCacheService.newMarker();
            await this.cache.set(NestAuthCacheService.ROLE_CATALOG_KEY, roleVersion, AUTHZ_VERSION_TTL_SECONDS);
        }
        return { userVersion, roleVersion };
    }

    /** Backstop lifetime of a session's cached grants. */
    authzTtlSeconds(): number {
        const option = AuthConfigService.getOptions()?.authorization?.liveSessionRoles;
        const raw = typeof option === 'object' && option !== null ? option.ttl : undefined;
        if (raw !== undefined) {
            const value = typeof raw === 'string' ? ms(raw as any) : Number(raw);
            return Number.isFinite(value) && value > 0 ? Math.max(1, Math.floor(value / 1000)) : 0;
        }
        return this.cache.distributed ? DEFAULT_DISTRIBUTED_AUTHZ_TTL_SECONDS : DEFAULT_IN_PROCESS_AUTHZ_TTL_SECONDS;
    }

    /**
     * Everything the guard needs for a JWT request in ONE cache round trip:
     * the user state (when user-state caching is on), both authz markers and
     * the session's cached grants.
     */
    async prefetchGuardState(userId: string, sessionId: string | null, withAuthz: boolean): Promise<GuardPrefetch> {
        const keys: string[] = [];
        const wantState = this.enabled;
        if (wantState) keys.push(this.userStateKey(userId));
        if (withAuthz) {
            keys.push(this.userAuthzKey(userId), NestAuthCacheService.ROLE_CATALOG_KEY);
            if (sessionId) keys.push(this.sessionAuthzKey(sessionId));
        }
        if (!keys.length) {
            return { userState: null, userVersion: null, roleVersion: null, sessionAuthz: null };
        }
        const values = await this.getMany<any>(keys);
        let i = 0;
        const userState = wantState ? (values[i++] as CachedUserState | null) : null;
        if (!withAuthz) return { userState, userVersion: null, roleVersion: null, sessionAuthz: null };
        return {
            userState,
            userVersion: (values[i++] as string | null) ?? null,
            roleVersion: (values[i++] as string | null) ?? null,
            sessionAuthz: sessionId ? ((values[i++] as CachedSessionAuthz | null) ?? null) : null,
        };
    }

    async setSessionAuthz(sessionId: string, entry: CachedSessionAuthz): Promise<void> {
        const ttl = this.authzTtlSeconds();
        if (ttl <= 0) return;
        await this.cache.set(this.sessionAuthzKey(sessionId), entry, ttl);
    }

    async dropSessionAuthz(sessionId: string): Promise<void> {
        if (!sessionId) return;
        await this.cache.del(this.sessionAuthzKey(sessionId));
    }

    // ------------------------------------------------------------------
    // Revoked-session markers
    // ------------------------------------------------------------------

    /**
     * Remember for a while that a session was ended on purpose, so a request
     * still carrying its access token gets `SESSION_REVOKED` (sign in again,
     * show why) rather than a bare `SESSION_NOT_FOUND`. Kept for the access
     * token's lifetime: after that the token itself is expired.
     */
    async markSessionRevoked(sessionId: string, reason: string): Promise<void> {
        if (!sessionId) return;
        const validity = AuthConfigService.getOptions()?.session?.accessTokenValidity ?? '15m';
        const parsed = typeof validity === 'string' ? ms(validity as any) : Number(validity) * 1000;
        const seconds = Number.isFinite(parsed) && parsed > 0 ? Math.ceil(parsed / 1000) + 60 : 3600;
        await this.cache.set(this.revokedKey(sessionId), { reason, at: Date.now() }, seconds);
        await this.cache.del(this.sessionAuthzKey(sessionId));
    }

    async getSessionRevocation(sessionId: string): Promise<{ reason: string; at: number } | null> {
        if (!sessionId) return null;
        return this.cache.get<{ reason: string; at: number }>(this.revokedKey(sessionId));
    }

    // ------------------------------------------------------------------
    // API-key resolutions
    // ------------------------------------------------------------------

    /** Is API-key caching on? Same default rule as user state. */
    get accessKeyCacheEnabled(): boolean {
        const configured = AuthConfigService.getOptions()?.accessKeys?.cache?.enabled;
        if (typeof configured === 'boolean') return configured;
        return this.cache.distributed;
    }

    private accessKeyTtlSeconds(): number {
        const configured = AuthConfigService.getOptions()?.accessKeys?.cache?.ttlSeconds;
        if (typeof configured === 'number' && configured > 0) return Math.floor(configured);
        return this.cache.distributed ? DEFAULT_DISTRIBUTED_USER_STATE_TTL_SECONDS : DEFAULT_IN_PROCESS_USER_STATE_TTL_SECONDS;
    }

    async getAccessKeyEntry<T>(publicKey: string): Promise<T | null> {
        if (!publicKey || !this.accessKeyCacheEnabled) return null;
        return this.cache.get<T>(this.accessKeyKey(publicKey));
    }

    async setAccessKeyEntry<T>(publicKey: string, entry: T): Promise<void> {
        if (!publicKey || !this.accessKeyCacheEnabled) return;
        await this.cache.set(this.accessKeyKey(publicKey), entry, this.accessKeyTtlSeconds());
    }

    /** Drop a key's cached resolution (revoke, expiry change, delete). */
    async invalidateAccessKey(publicKey: string): Promise<void> {
        if (!publicKey) return;
        await this.cache.del(this.accessKeyKey(publicKey));
    }

    /** Markers + user state for an API-key request, in one round trip. */
    async prefetchAccessKeyState(userId: string): Promise<GuardPrefetch> {
        return this.prefetchGuardState(userId, null, true);
    }

    /**
     * Log the chosen configuration once at boot, so an operator can see
     * whether caching is on and how stale it may get.
     */
    logConfiguration(): void {
        if (!this.enabled) {
            NestAuthCacheService.logger.log(
                'User-state caching is OFF; the auth guard reads the user row on every request.',
            );
            return;
        }
        NestAuthCacheService.logger.log(
            `User-state caching is ON (${this.distributed ? 'shared across instances' : 'per process'}, ` +
            `ttl ${this.ttlSeconds}s).` +
            (this.distributed
                ? ''
                : ' Invalidation does NOT reach other instances — they stay stale until the ttl expires.'),
        );
    }
}
