import { Injectable, Inject, Optional, UnauthorizedException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ERROR_CODES, NestAuthEvents } from '../../auth.constants';
import { NestAuthCacheService } from '../../core/services/nest-auth-cache.service';
import { SessionStore } from '../interfaces/session-store.interface';
import { NestAuthSession } from '../entities/session.entity';
import { IAuthModuleOptions } from '../../core/interfaces/auth-module-options.interface';
import type { MaxSessionsContext, SessionRevokeReason } from '../../core/interfaces/session-options.interface';
import { SessionPayload, SessionDataPayload } from '../../core/interfaces/token-payload.interface';
import { AuthConfigService } from '../../core/services/auth-config.service';
import { RequestContext } from '../../request-context/request-context';
import { NestAuthUser } from '../../user/entities/user.entity';
import { v4 as uuidv4 } from 'uuid';
import ms from 'ms';
import { getGrantedPermissionNames, mapRoleToSessionSnapshot } from '../../role/utils/role-mapper.util';
import { AccessRoleResolver } from '../../role/utils/access-role-resolver.util';
import { NestAuthRole } from '../../role/entities/role.entity';
import { NestAuthUserAccess } from '../../user/entities/user-access.entity';
import { chain } from 'lodash';
import { NestAuthPlatformAccess } from '../../user/entities/platform-access.entity';
import { withFreshSessionAuthz } from '../../role/utils/session-authz.util';

/** Fallback cap when `session.maxSessionsPerUser` is unset or invalid. */
export const DEFAULT_MAX_SESSIONS_PER_USER = 10;

export const SESSION_STORE = 'SESSION_STORE';
export const SESSION_REPOSITORY = 'SESSION_REPOSITORY';

/**
 * High-level session manager
 * Handles session lifecycle using repository pattern
 */
@Injectable()
export class SessionManagerService {
    constructor(
        @Inject(SESSION_STORE)
        private readonly store: SessionStore,
        // Optional so a hand-built manager (tests, custom wiring) still works;
        // without them revocations are not remembered and no events fire.
        @Optional() private readonly cache?: NestAuthCacheService,
        @Optional() private readonly events?: EventEmitter2,
    ) {
        // Built-in stores delete an expired session when a read finds it; hear
        // about it so the next request can say SESSION_EXPIRED (not
        // SESSION_NOT_FOUND) and the expiry is announced once.
        if (store && typeof (store as any).noteExpired === 'function') {
            (store as any).onExpired = (session: NestAuthSession) => this.afterExpire(session);
        }
    }

    /** A session reached its expiry (idle or `session.absoluteLifetime`). Never throws. */
    private async afterExpire(session: { id?: string; userId?: string; data?: any; createdAt?: Date | string }): Promise<void> {
        if (!session?.id) return;
        const reason = this.isPastAbsoluteLifetime(session) ? 'absolute' : 'idle';
        try {
            await this.cache?.markSessionRevoked(session.id, 'expired');
            await this.cache?.dropSessionAuthz(session.id);
        } catch {
            /* the code degrades to SESSION_NOT_FOUND */
        }
        try {
            this.events?.emit(NestAuthEvents.SESSION_EXPIRED, { sessionId: session.id, userId: session.userId, reason });
        } catch {
            /* listeners must not break auth */
        }
    }

    /** Remember the revocation (for `SESSION_REVOKED`) and announce it. Never throws. */
    private async afterRevoke(session: { id?: string; userId?: string } | null | undefined, reason: SessionRevokeReason): Promise<void> {
        if (!session?.id) return;
        try {
            await this.cache?.markSessionRevoked(session.id, reason);
        } catch {
            /* a failed marker only downgrades the error code to SESSION_NOT_FOUND */
        }
        try {
            this.events?.emit(NestAuthEvents.SESSION_REVOKED, { sessionId: session.id, userId: session.userId, reason });
        } catch {
            /* listeners must not break revocation */
        }
    }

    /** When the session's user signed in (ms), for `session.absoluteLifetime`. */
    private signedInAt(session: { data?: any; createdAt?: Date | string } | null | undefined): number {
        const fromData = Number(session?.data?.signedInAt);
        if (Number.isFinite(fromData) && fromData > 0) return fromData;
        const created = session?.createdAt ? new Date(session.createdAt).getTime() : NaN;
        return Number.isFinite(created) ? created : Date.now();
    }

    private get absoluteLifetimeMs(): number {
        const raw = this.options.session?.absoluteLifetime;
        if (raw === undefined || raw === null || raw === '') return 0;
        const value = typeof raw === 'string' ? ms(raw as any) : Number(raw);
        return Number.isFinite(value) && value > 0 ? value : 0;
    }

    /** Past `session.absoluteLifetime`? */
    isPastAbsoluteLifetime(session: { data?: any; createdAt?: Date | string } | null | undefined): boolean {
        const limit = this.absoluteLifetimeMs;
        return limit > 0 && Date.now() >= this.signedInAt(session) + limit;
    }

    private get options(): IAuthModuleOptions {
        return AuthConfigService.getOptions();
    }

    /**
     * Resolve the session cap for ONE account. `maxSessionsPerUser` may be a
     * plain number (one cap for everyone, as before) or a function that is
     * asked per sign-in and can vary the cap by role, tenant or plan.
     */
    private async resolveMaxSessionsPerUser(context: MaxSessionsContext): Promise<number> {
        const configured = this.options.session?.maxSessionsPerUser;
        const resolved = typeof configured === 'function' ? await configured(context) : configured;
        return SessionManagerService.normalizeMaxSessions(resolved);
    }

    /**
     * A cap must be a positive whole number. Anything else — unset, zero,
     * negative, fractional, NaN, Infinity, or a non-number from a resolver —
     * falls back to the default.
     */
    private static normalizeMaxSessions(value: unknown): number {
        return typeof value === 'number' && Number.isInteger(value) && value > 0
            ? value
            : DEFAULT_MAX_SESSIONS_PER_USER;
    }

    private get slidingExpiration(): boolean {
        return this.options.session?.slidingExpiration ?? false;
    }

    /**
     * Create a new session
     */
    async createSession(payload: {
        userId: string;
        refreshToken?: string;
        data?: any;
        userAgent?: string;
        deviceName?: string;
        ipAddress?: string;
    }): Promise<NestAuthSession> {
        const { userId, refreshToken, data, userAgent, deviceName, ipAddress } = payload;

        // Check max sessions limit. The data about to be stored is handed to the
        // resolver so a per-account cap can key off roles/permissions/tenant.
        const sessionData: SessionDataPayload = data || ({} as SessionDataPayload);
        const limit = await this.enforceMaxSessions(userId, sessionData);

        const storedData: any = { ...(data || {}) };
        if (!storedData.signedInAt) storedData.signedInAt = Date.now();

        const sessionPayload: SessionPayload = {
            id: uuidv4(),
            userId,
            refreshToken: refreshToken || '',
            data: storedData,
            expiresAt: this.calculateExpiration({ data: storedData }),
            userAgent: userAgent || RequestContext.currentRequest()?.headers['user-agent'] || 'Unknown',
            deviceName: deviceName || RequestContext.getDeviceInfo().deviceName,
            ipAddress: ipAddress || RequestContext.getDeviceInfo().ipAddress,
            lastActive: new Date(),
        };

        const session = await this.store.create(sessionPayload);

        // Concurrent sign-ins can all pass the pre-check above; trim again
        // after creating (see trimToLimit).
        await this.trimToLimit(userId, limit);

        // Apply onCreated hook if configured
        if (this.options.session?.onCreated) {
            // We need to pass the user object if available.
            // The payload might have data.user if it came from createSessionFromUser
            const user = data?.user;
            await this.options.session.onCreated(session, user);
        }

        return session;
    }

    private shouldTouchSession(session: NestAuthSession): boolean {
        const now = Date.now();
        const lastActive = session.lastActive ? new Date(session.lastActive).getTime() : 0;

        const touchedRecently = now - lastActive < this.getTouchIntervalMs();

        return !touchedRecently;
    }

    private getTouchIntervalMs(): number {
        const raw = this.options.session?.touchInterval ?? '5m';
        // Use the same path as the rest of the library (see utils/date.util.ts).
        // ms() typings vary by version; the cast keeps us version-tolerant.
        return typeof raw === 'string' ? ms(raw as any) : raw;
    }

    /**
     * Get session by ID and optionally refresh it
     */
    async getSession(sessionId: string): Promise<NestAuthSession> {
        const session = sessionId ? await this.store.findById(sessionId) : null;

        if (!session) {
            const revoked = await this.cache?.getSessionRevocation(sessionId).catch(() => null);
            if (revoked?.reason === 'expired') {
                throw new UnauthorizedException({ message: 'Session expired', code: ERROR_CODES.SESSION_EXPIRED });
            }
            if (revoked) {
                throw new UnauthorizedException({
                    message: 'Session was signed out',
                    code: ERROR_CODES.SESSION_REVOKED,
                    reason: revoked.reason,
                });
            }
            throw new UnauthorizedException({ message: 'Session not found', code: ERROR_CODES.SESSION_NOT_FOUND });
        }

        // Enforce server-side session expiry (idle) and session.absoluteLifetime.
        const absolute = this.isPastAbsoluteLifetime(session);
        if (absolute || this.isExpired(session)) {
            await this.store.delete(sessionId);
            await this.afterExpire(session);
            throw new UnauthorizedException({ message: 'Session expired', code: ERROR_CODES.SESSION_EXPIRED });
        }
        // Update last active if sliding expiration enabled
        if (this.slidingExpiration && this.shouldTouchSession(session)) {
            const updatedSession = await this.touchSession(sessionId, session);
            return updatedSession;
        }

        return session;
    }

    /**
     * Get all sessions for a user
     */
    async getUserSessions(userId: string): Promise<NestAuthSession[]> {
        return await this.store.findByUserId(userId);
    }

    /**
     * Get active sessions for a user
     */
    async getActiveSessions(userId: string): Promise<NestAuthSession[]> {
        return await this.store.findActiveByUserId(userId);
    }

    /**
     * Update session data
     */
    async updateSession(sessionId: string, updates: Partial<NestAuthSession>): Promise<NestAuthSession> {
        const updated = await this.store.update(sessionId, updates);
        if (!updated) {
            // Ended a moment ago (a sign-out racing a renewal).
            throw new UnauthorizedException({
                message: 'Session not found',
                code: ERROR_CODES.SESSION_NOT_FOUND,
            });
        }
        return updated;
    }

    /**
     * Revoke (delete) a session.
     *
     * @param sessionId - Session to revoke.
     * @param reason    - Why it's being revoked. Surfaced to the
     *                    `session.onRevoked(session, reason)` hook so audit
     *                    consumers can aggregate by cause. Defaults to
     *                    `'admin'` for backward compatibility with callers
     *                    that haven't been updated to specify.
     */
    async revokeSession(
        sessionId: string,
        reason: SessionRevokeReason = 'admin',
    ): Promise<void> {
        // Get session before deleting to pass to hook / event
        const session: NestAuthSession | null = await this.store.findById(sessionId);

        await this.store.delete(sessionId);
        await this.afterRevoke(session ?? { id: sessionId }, reason);

        // Apply onRevoked hook if configured
        if (this.options.session?.onRevoked && session) {
            await this.options.session.onRevoked(session, reason);
        }
    }

    /**
     * Delete a session (alias for revokeSession).
     */
    async deleteSession(
        sessionId: string,
        reason: SessionRevokeReason = 'admin',
    ): Promise<void> {
        await this.revokeSession(sessionId, reason);
    }

    /**
     * Revoke all sessions for a user
     */
    async revokeAllUserSessions(userId: string, reason: SessionRevokeReason = 'security'): Promise<void> {
        // Read first so each ended session can be remembered as revoked.
        const sessions = await this.store.findByUserId(userId).catch(() => [] as NestAuthSession[]);
        await this.store.deleteByUserId(userId);
        for (const session of sessions) {
            await this.afterRevoke(session, reason);
            if (this.options.session?.onRevoked) {
                await this.options.session.onRevoked(session, reason);
            }
        }
    }

    /**
     * Revoke all sessions except the current one
     */
    async revokeOtherSessions(userId: string, currentSessionId: string, reason: SessionRevokeReason = 'security'): Promise<void> {
        const sessions = await this.store.findByUserId(userId);

        for (const session of sessions) {
            if (session.id !== currentSessionId) {
                await this.store.delete(session.id);
                await this.afterRevoke(session, reason);
                if (this.options.session?.onRevoked) {
                    await this.options.session.onRevoked(session, reason);
                }
            }
        }
    }

    /**
     * Clean up expired sessions
     */
    async cleanupExpiredSessions(): Promise<number> {
        return await this.store.deleteExpired();
    }


    /**
     * Touch session (update last active and extend expiry)
     */
    async touchSession(sessionId: string, current?: NestAuthSession): Promise<NestAuthSession> {
        const existing = current ?? (await this.store.findById(sessionId));
        const expiresAt = this.calculateExpiration(existing);
        return await this.store.update(sessionId, {
            lastActive: new Date(),
            expiresAt,
        } as any);
    }

    /**
     * Rotate session ID (prevent fixation)
     */
    async rotateSession(sessionId: string): Promise<NestAuthSession> {
        const session = await this.store.findById(sessionId);
        if (!session) {
            throw new UnauthorizedException('Session not found');
        }

        const newSessionPayload: SessionPayload = {
            id: uuidv4(),
            userId: session.userId,
            refreshToken: session.refreshToken,
            // Rotation used to copy the sign-in-time roles/permissions forward
            // verbatim, re-persisting a stale authorization snapshot for another
            // full session lifetime. Re-resolve them from the live rows;
            // best-effort — a failed read keeps the existing copy.
            data: await withFreshSessionAuthz(session.userId, { signedInAt: this.signedInAt(session), ...(session.data as any) }),
            expiresAt: this.calculateExpiration(session),
            userAgent: session.userAgent,
            deviceName: session.deviceName,
            ipAddress: session.ipAddress,
            lastActive: new Date(),
        };

        const newSession = await this.store.create(newSessionPayload);
        await this.store.delete(sessionId);
        // Rotation is not a sign-out: carry nothing over to the old id except
        // dropping its cached grants.
        await this.cache?.dropSessionAuthz(sessionId).catch(() => undefined);

        if (this.options.session?.onRevoked) {
            await this.options.session.onRevoked(session as any, 'security');
        }

        return newSession;
    }

    /**
     * Validate session and return it if valid
     */
    async validateSession(sessionId: string): Promise<NestAuthSession | null> {
        try {
            return await this.getSession(sessionId);
        } catch {
            return null;
        }
    }

    /**
     * Check if user has reached max sessions limit
     */
    async hasReachedMaxSessions(userId: string, data?: SessionDataPayload): Promise<boolean> {
        const count = await this.store.countActiveByUserId(userId);
        const limit = await this.resolveMaxSessionsPerUser({
            userId,
            data: data || ({} as SessionDataPayload),
        });
        return count >= limit;
    }

    /**
     * Enforce max sessions per user by removing oldest sessions
     */
    /** Oldest first, with a stable tie-break so concurrent callers agree. */
    private static byAge(a: NestAuthSession, b: NestAuthSession): number {
        const aTime = a.lastActive ? new Date(a.lastActive).getTime() : 0;
        const bTime = b.lastActive ? new Date(b.lastActive).getTime() : 0;
        if (aTime !== bTime) return aTime - bTime;
        const aCreated = a.createdAt ? new Date(a.createdAt).getTime() : 0;
        const bCreated = b.createdAt ? new Date(b.createdAt).getTime() : 0;
        if (aCreated !== bCreated) return aCreated - bCreated;
        return String(a.id).localeCompare(String(b.id));
    }

    /**
     * After a create: if the account is over its limit, keep the `limit`
     * NEWEST sessions and evict the rest.
     *
     * Two sign-ins at the limit can both pass the pre-check and both create.
     * Every creator then trims by the same fixed order (sign-in time, then
     * id — values that never change), so the trims agree: a session is evicted
     * only when `limit` newer ones exist, and the last creator to read sees
     * every create. The account converges to exactly the limit, whichever
     * instance each sign-in landed on.
     */
    private async trimToLimit(userId: string, limit: number): Promise<void> {
        const active = await this.store.findActiveByUserId(userId);
        if (active.length <= limit) return;
        const newestFirst = [...active].sort((a, b) => {
            const diff = this.signedInAt(b) - this.signedInAt(a);
            return diff !== 0 ? diff : String(b.id).localeCompare(String(a.id));
        });
        for (const session of newestFirst.slice(limit)) {
            await this.revokeSession(session.id, 'evicted').catch(() => undefined);
        }
    }

    private async enforceMaxSessions(userId: string, data: SessionDataPayload): Promise<number> {
        const limit = await this.resolveMaxSessionsPerUser({ userId, data });
        const activeSessions = await this.store.findActiveByUserId(userId);

        if (activeSessions.length >= limit) {
            // Sort by lastActive (oldest first)
            const sorted = [...activeSessions].sort(SessionManagerService.byAge);

            // Remove oldest session(s). Go through revokeSession so eviction is
            // a first-class ending that fires `session.onRevoked` — a raw
            // store.delete() here skipped the hook entirely.
            const toRemove = sorted.slice(0, activeSessions.length - limit + 1);
            for (const session of toRemove) {
                await this.revokeSession(session.id, 'evicted');
            }
        }
        return limit;
    }

    /**
     * Calculate session expiration date
     */
    private calculateExpiration(session?: { data?: any; createdAt?: Date | string } | null): Date {
        const expiryDuration = this.options.session?.refreshTokenValidity;

        // A number is seconds (as for the JWT lifetimes); a string is `ms` syntax.
        const milliseconds = typeof expiryDuration === 'number' ? expiryDuration * 1000 : ms(expiryDuration as any);

        let expiresAt = Date.now() + milliseconds;
        // Never extend a session past session.absoluteLifetime.
        const absolute = this.absoluteLifetimeMs;
        if (absolute > 0) {
            expiresAt = Math.min(expiresAt, this.signedInAt(session ?? null) + absolute);
        }
        return new Date(expiresAt);
    }

    /**
     * Check if session is expired
     */
    private isExpired(session: NestAuthSession): boolean {
        if (!session.expiresAt) return false;
        return new Date() > new Date(session.expiresAt);
    }

    /**
     * Create session from user (helper method from old BaseSessionService)
     * For backward compatibility with AuthService
     */
    async createSessionFromUser(
        user: NestAuthUser,
        userAccess: NestAuthUserAccess,
        extraData: { isMfaVerified?: boolean; tenantId?: string | null; isPlatformAccess?: boolean; platformAccess?: NestAuthPlatformAccess } = {}
    ): Promise<NestAuthSession> {
        const { deviceName, ipAddress, browser, userAgent } = RequestContext.getDeviceInfo();
        const { isMfaVerified = false, tenantId = null, isPlatformAccess } = extraData;

        if (!user) {
            throw new UnauthorizedException('User not found');
        }

        let roles: NestAuthRole[] = [];
        let permissions: string[] = [];

        if (isPlatformAccess) {
            roles = extraData?.platformAccess?.roles ?? [];
        } else {
            roles = userAccess?.roles ?? [];
           
        }
        permissions = chain(roles)
            .map((role: any) => getGrantedPermissionNames(role))
            .flatten()
            .uniq()
            .value();

        // Build default session data
        let sessionData: SessionDataPayload = {
            user,
            isMfaVerified,
            roles: roles.map((role) => mapRoleToSessionSnapshot(role)),
            permissions,
            tenantId,
            isPlatformAccess: isPlatformAccess ?? false,
        };

        // Apply custom session data hook if configured
        if (this.options.session?.customizeSessionData) {
            sessionData = await this.options.session.customizeSessionData(sessionData, user);
        }

        // Create session using createSession method
        return await this.createSession({
            userId: user.id,
            data: sessionData,
            // The request's own User-Agent. (Before 2.22.0 this held "Browser - OS".)
            userAgent: userAgent || [browser, deviceName].join(' - '),
            ipAddress,
            // A short label for lists: "Chrome - Mac".
            deviceName: [browser, deviceName].filter((x) => x && x !== 'unknown').join(' - ') || deviceName,
        });
    }

    /**
     * Refresh an existing session
     * Updates expiration and last active time
     */
    async refreshSession(session: NestAuthSession): Promise<NestAuthSession> {
        const updates: Partial<NestAuthSession> = {
            expiresAt: this.calculateExpiration(session),
            lastActive: new Date(),
        };

        // Apply onRefreshed hook if configured
        if (this.options.session?.onRefreshed) {
            // We need to pass the old session (current state) and the new session (future state)
            // Since we are updating in place, we can construct the "new" session object for the hook
            const newSession = { ...session, ...updates } as NestAuthSession;
            await this.options.session.onRefreshed(session, newSession);
        }

        return await this.updateSession(session.id, updates);
    }

    /**
     * Get current active sessions for a user
     * For backward compatibility with AuthService
     */
    async getCurrentSessions(userId: string): Promise<NestAuthSession[]> {
        return await this.getActiveSessions(userId);
    }
}
