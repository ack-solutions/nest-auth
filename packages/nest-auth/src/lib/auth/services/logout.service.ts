import type { ISessionInfo } from '@ackplus/nest-auth-contracts';
import { JwtService } from '../../core/services/jwt.service';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { NestAuthUser } from '../../user/entities/user.entity';
import { SessionManagerService } from '../../session/services/session-manager.service';
import { RequestContext } from '../../request-context/request-context';
import { NestAuthEvents } from '../../auth.constants';
import { LoggedOutEvent } from '../events/logged-out.event';
import { LoggedOutAllEvent } from '../events/logged-out-all.event';

export type LogoutType = 'user' | 'admin' | 'system';

/**
 * Owns logout + logout-all. Extracted from the (formerly 1226-LOC) AuthService
 * as part of the Phase-2 god-service split (T-040..T-047). AuthService keeps
 * thin delegating facade methods so the public API is unchanged.
 */
@Injectable()
export class LogoutService {
    constructor(
        @InjectRepository(NestAuthUser)
        private readonly userRepository: Repository<NestAuthUser>,
        private readonly sessionManager: SessionManagerService,
        private readonly eventEmitter: EventEmitter2,
        private readonly jwtService: JwtService,
    ) {}

    /**
     * Revoke the current request's session and emit `LOGGED_OUT`.
     * Idempotent — no session in context is a no-op that still resolves true.
     */
    async logout(logoutType: LogoutType = 'user', reason?: string): Promise<boolean> {
        const session = RequestContext.currentSession();
        const user = await RequestContext.currentUser();

        if (session?.id) {
            await this.eventEmitter.emitAsync(
                NestAuthEvents.LOGGED_OUT,
                new LoggedOutEvent({
                    user,
                    tenantId: session?.data?.tenantId ?? (user as any)?.tenantId,
                    session,
                    logoutType,
                    reason,
                }),
            );

            await this.sessionManager.revokeSession(session.id, 'logout');
        }

        return true;
    }

    /**
     * End the session a refresh token belongs to. For a logout whose access
     * token has already expired: the caller still proves the session with its
     * refresh token. Returns `false` when the token is not a valid refresh token
     * or its session is already gone. Holding the refresh token is what lets a
     * client renew the session, so it is enough to end it.
     */
    async logoutByRefreshToken(refreshToken: string, logoutType: LogoutType = 'user', reason?: string): Promise<boolean> {
        if (typeof refreshToken !== 'string' || !refreshToken) return false;
        let payload: any;
        try {
            payload = await this.jwtService.verifyToken(refreshToken);
        } catch {
            return false;
        }
        if (payload?.type !== 'refresh' || !payload.sessionId) return false;
        const session = await this.sessionManager.getSession(payload.sessionId).catch(() => null);
        if (!session?.id || (payload.sub && session.userId && payload.sub !== session.userId)) return false;

        // Revoke first: a listener that throws must not leave the session alive.
        await this.sessionManager.revokeSession(session.id, 'logout');
        const user = await this.userRepository.findOne({ where: { id: session.userId } });
        if (user) {
            try {
                await this.eventEmitter.emitAsync(
                    NestAuthEvents.LOGGED_OUT,
                    new LoggedOutEvent({
                        user,
                        tenantId: (session.data as any)?.tenantId,
                        session: session as any,
                        logoutType,
                        reason,
                    }),
                );
            } catch { /* the session is already ended */ }
        }
        return true;
    }

    // ── The person's own sessions ("your devices") ──────────────────────────

    /** A user's live sessions, newest activity first, without tokens or session data. */
    async listSessions(userId: string, currentSessionId?: string | null): Promise<ISessionInfo[]> {
        const sessions = await this.sessionManager.getActiveSessions(userId);
        const time = (value: unknown) => (value ? new Date(value as any).getTime() : 0);
        return sessions
            .map((session) => ({
                id: session.id,
                current: !!currentSessionId && session.id === currentSessionId,
                deviceName: session.deviceName ?? null,
                userAgent: session.userAgent ?? null,
                ipAddress: session.ipAddress ?? null,
                tenantId: (session.data as any)?.tenantId ?? null,
                createdAt: session.createdAt ?? null,
                lastActive: session.lastActive ?? null,
                expiresAt: session.expiresAt ?? null,
            }))
            .sort((a, b) => Number(b.current) - Number(a.current) || time(b.lastActive ?? b.createdAt) - time(a.lastActive ?? a.createdAt));
    }

    /**
     * End one session of `userId`. A session of somebody else, or one that is
     * not there, answers the same `false`: an id is never enough to learn that
     * a session exists.
     */
    async revokeOwnSession(userId: string, sessionId: string): Promise<boolean> {
        if (typeof sessionId !== 'string' || !sessionId) return false;
        // Only among this person's own sessions. Looking the id up in the store
        // first would touch a stranger's session (its idle timer, with sliding
        // expiration) before finding out it is not theirs, and would take any
        // text a caller sends as a store key.
        const session = (await this.sessionManager.getUserSessions(userId)).find((s) => s.id === sessionId);
        if (!session?.id || session.userId !== userId) return false;
        await this.sessionManager.revokeSession(session.id, 'logout');
        const user = await this.userRepository.findOne({ where: { id: userId } });
        if (user) {
            try {
                await this.eventEmitter.emitAsync(
                    NestAuthEvents.LOGGED_OUT,
                    new LoggedOutEvent({
                        user,
                        tenantId: (session.data as any)?.tenantId,
                        session: session as any,
                        logoutType: 'user',
                        reason: 'ended from another device',
                    }),
                );
            } catch { /* the session is already ended */ }
        }
        return true;
    }

    /** End every session of `userId` but `currentSessionId`. Returns how many were ended. */
    async revokeOtherSessions(userId: string, currentSessionId: string): Promise<number> {
        const before = (await this.sessionManager.getUserSessions(userId)).filter((s) => s.id !== currentSessionId).length;
        await this.sessionManager.revokeOtherSessions(userId, currentSessionId, 'logout');
        return before;
    }

    /**
     * Revoke ALL sessions for a user and emit `LOGGED_OUT_ALL`.
     */
    async logoutAll(userId: string, logoutType: LogoutType = 'user', reason?: string): Promise<boolean> {
        const sessions = await this.sessionManager.getUserSessions(userId);

        await this.sessionManager.revokeAllUserSessions(userId);

        const user = await this.userRepository.findOne({ where: { id: userId } });

        if (user) {
            await this.eventEmitter.emitAsync(
                NestAuthEvents.LOGGED_OUT_ALL,
                new LoggedOutAllEvent({
                    user,
                    tenantId: RequestContext.currentTenantId(),
                    logoutType,
                    reason,
                    sessions,
                }),
            );
        }

        return true;
    }
}
