import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { BaseSessionRepository } from './base-session.repository';
import { NestAuthSession } from '../entities/session.entity';
import { SessionPayload } from '../../core/interfaces/token-payload.interface';
import { v4 as uuidv4 } from 'uuid';
import { Logger } from '@nestjs/common';
import { SessionStoreUnavailableError } from '../errors/session-store-unavailable.error';

export interface RedisSessionStoreOptions {
    keyPrefix?: string;
    ttlSeconds?: number;
    /**
     * Did WE create this connection?
     *
     * `true` when the library constructed the ioredis client itself, in which
     * case it must also close it on shutdown. `false` when the app passed its
     * own client via `session.redis.client` — that connection belongs to the
     * app and closing it would break the rest of their application.
     */
    ownsClient?: boolean;
}

/**
 * Redis implementation of session store.
 *
 * REQUIREMENTS:
 * - npm install ioredis
 */
@Injectable()
export class RedisSessionStore extends BaseSessionRepository implements OnModuleDestroy {
    /** How long an expired session's record outlives `expiresAt`. */
    static readonly EXPIRED_GRACE_SECONDS = 300;

    private readonly keyPrefix: string;
    private readonly userSessionsPrefix: string;
    private readonly defaultTtlSeconds?: number;
    private readonly redis: any;
    private readonly ownsClient: boolean;

    constructor(redisClient: any, options: RedisSessionStoreOptions = {}) {
        super();

        if (!redisClient) {
            throw new Error(
                'RedisSessionStore requires the ioredis client. Install with: npm install ioredis'
            );
        }

        this.redis = redisClient;
        this.keyPrefix = this.normalizePrefix(options.keyPrefix || 'nest-auth:sess:');
        this.userSessionsPrefix = `${this.keyPrefix}user:`;
        this.defaultTtlSeconds = options.ttlSeconds;
        this.ownsClient = options.ownsClient === true;
    }

    /**
     * The underlying ioredis client.
     *
     * Exposed so other parts of the library can reuse the SAME connection
     * instead of opening a second one — `NestAuthCacheService` reads the user
     * state cache through it. Not for application use: treat the key layout as
     * private.
     */
    getClient(): any {
        return this.redis;
    }

    /**
     * Close the connection on shutdown — but only if the library opened it.
     *
     * Without this, a client created by the library outlived the Nest
     * application: the process kept an open socket (and ioredis kept
     * reconnecting), which leaks a connection per app instance. It shows up as
     * `[ioredis] Unhandled error event: ECONNRESET` noise when a test or
     * worker process tears an app down, and as connections accumulating
     * against Redis in a process that boots more than one app.
     *
     * A client supplied through `session.redis.client` is deliberately left
     * alone — the app created it and the app closes it.
     */
    async onModuleDestroy(): Promise<void> {
        if (!this.ownsClient) return;
        try {
            await this.redis.quit();
        } catch {
            // Already closing, or the connection is gone. Fall back to a hard
            // disconnect so the socket cannot keep the process alive.
            try {
                this.redis.disconnect?.();
            } catch {
                /* nothing else to do on shutdown */
            }
        }
    }

    private static readonly logger = new Logger('RedisSessionStore');

    /** True while Redis is known to be down, so we log once per outage. */
    private outageActive = false;

    /**
     * Turn a Redis driver/connection failure into a
     * {@link SessionStoreUnavailableError} so callers can tell "store is down"
     * apart from "no such session" and fail CLOSED. Returning a plain Error
     * here is what let a Redis outage be read as "no session" by the guard.
     *
     * Logs once when an outage starts — not once per request, which would
     * flood the log for the whole outage.
     */
    protected toStoreError(error: unknown): SessionStoreUnavailableError {
        if (error instanceof SessionStoreUnavailableError) return error;
        if (!this.outageActive) {
            this.outageActive = true;
            RedisSessionStore.logger.error(
                'Redis session store is unavailable; requests fail closed ' +
                '(503 SESSION_STORE_UNAVAILABLE) until it recovers. ' +
                `${error instanceof Error ? error.message : String(error)}`,
            );
        }
        return new SessionStoreUnavailableError(error);
    }

    /** Note a successful command, so the next outage logs again. */
    protected noteStoreHealthy(): void {
        if (this.outageActive) {
            this.outageActive = false;
            RedisSessionStore.logger.log('Redis session store recovered.');
        }
    }

    private normalizePrefix(prefix: string): string {
        if (!prefix) return '';
        return prefix.endsWith(':') ? prefix : `${prefix}:`;
    }

    private getSessionKey(sessionId: string): string {
        return `${this.keyPrefix}${sessionId}`;
    }

    private getUserSessionsKey(userId: string): string {
        return `${this.userSessionsPrefix}${userId}`;
    }

    /**
     * The TTL to put on a user's session-id set so it lives as long as their
     * LONGEST session, or undefined to leave it as it is. It is only ever
     * lengthened: "sign out everywhere", a password change and the session list
     * all find sessions through this set, so a set that expires before a
     * session does leaves that session impossible to end. (Ids of sessions
     * that expired earlier are pruned on every read.)
     */
    private async indexTtlFor(userSessionsKey: string, ttlSeconds?: number): Promise<number | undefined> {
        if (!ttlSeconds) return undefined;
        const current = await this.redis.ttl(userSessionsKey);
        // -2: no set yet. -1: a set with no expiry (leave it). Otherwise seconds left.
        if (current === -1) return undefined;
        return current < ttlSeconds ? ttlSeconds : undefined;
    }

    private getTtlSeconds(expiresAt?: Date): number | undefined {
        if (expiresAt instanceof Date) {
            const ttl = Math.floor((expiresAt.getTime() - Date.now()) / 1000);
            if (ttl > 0) {
                // Keep the record a few minutes past expiresAt. Reads already
                // treat it as expired (isExpired), but while it exists the
                // guard can answer SESSION_EXPIRED (and fire the event) instead
                // of SESSION_NOT_FOUND — the same answer the database store gives.
                return ttl + RedisSessionStore.EXPIRED_GRACE_SECONDS;
            }
        }
        if (typeof this.defaultTtlSeconds === 'number' && this.defaultTtlSeconds > 0) {
            return this.defaultTtlSeconds;
        }
        return undefined;
    }

    private serializeSessionPartial(session: Partial<NestAuthSession>): Record<string, any> {
        const data: Record<string, any> = {};

        if (session.userId !== undefined) data.userId = session.userId;
        if (session.refreshToken !== undefined) data.refreshToken = session.refreshToken;
        if (session.userAgent !== undefined) data.userAgent = session.userAgent;
        if (session.deviceName !== undefined) data.deviceName = session.deviceName;
        if (session.ipAddress !== undefined) data.ipAddress = session.ipAddress;

        if (session.data !== undefined) {
            data.data = session.data === null ? null : JSON.stringify(session.data);
        }

        if (session.expiresAt !== undefined) {
            data.expiresAt = session.expiresAt ? new Date(session.expiresAt).toISOString() : null;
        }

        if (session.lastActive !== undefined) {
            data.lastActive = session.lastActive ? new Date(session.lastActive).toISOString() : null;
        }

        return data;
    }

    async create(session: SessionPayload): Promise<NestAuthSession> {
        const sessionId = session.id || uuidv4();
        const sessionKey = this.getSessionKey(sessionId);
        const userSessionsKey = this.getUserSessionsKey(session.userId!);

        const sessionData: NestAuthSession = {
            id: sessionId,
            userId: session.userId!,
            refreshToken: session.refreshToken,
            data: session.data,
            expiresAt: session.expiresAt,
            userAgent: session.userAgent,
            deviceName: session.deviceName,
            ipAddress: session.ipAddress,
            lastActive: session.lastActive || new Date(),
        } as NestAuthSession;

        // Exclude id from serialization since it's the Redis key
        const { id, ...sessionWithoutId } = sessionData;
        const serialized = this.serializeSession(sessionWithoutId);

        const ttlSeconds = this.getTtlSeconds(session.expiresAt);
        const indexTtl = await this.indexTtlFor(userSessionsKey, ttlSeconds);

        const pipeline = this.redis.pipeline();
        pipeline.hset(sessionKey, serialized);
        pipeline.sadd(userSessionsKey, sessionId);

        if (ttlSeconds) {
            pipeline.expire(sessionKey, ttlSeconds);
        }
        if (indexTtl) {
            pipeline.expire(userSessionsKey, indexTtl);
        }

        const results = await pipeline.exec();
        // Check for pipeline errors
        if (results) {
            const errors = results.filter(([err]) => err);
            if (errors.length > 0) {
                const errorMessages = errors.map(([err]) => err?.message || String(err)).join(', ');
                throw new Error(`Redis pipeline failed during session creation: ${errorMessages}`);
            }
        }
        return sessionData;
    }

    async findById(sessionId: string): Promise<NestAuthSession | null> {
        try {
            const sessionKey = this.getSessionKey(sessionId);
            const data = await this.redis.hgetall(sessionKey);

            if (!data || Object.keys(data).length === 0) {
                this.noteStoreHealthy();
                return null;
            }

            const session = this.deserializeSession(data);
            // Restore id since it's not stored in the hash
            session.id = sessionId;

            if (this.isExpired(session)) {
                await this.delete(sessionId);
                await this.noteExpired(session);
                return null;
            }

            this.noteStoreHealthy();
            return session;
        } catch (error) {
            throw this.toStoreError(error);
        }
    }

    async findByUserId(userId: string): Promise<NestAuthSession[]> {
        try {
            const userSessionsKey = this.getUserSessionsKey(userId);
            const sessionIds = await this.redis.smembers(userSessionsKey);

            if (!sessionIds.length) {
                return [];
            }

            const pipeline = this.redis.pipeline();
            for (const sessionId of sessionIds) {
                pipeline.hgetall(this.getSessionKey(sessionId));
            }

            const results = await pipeline.exec();
            if (!results) {
                return [];
            }

            // Check for pipeline errors
            const errors = results.filter(([err]) => err);
            if (errors.length > 0) {
                const errorMessages = errors.map(([err]) => err?.message || String(err)).join(', ');
                throw new Error(`Redis pipeline failed during findByUserId: ${errorMessages}`);
            }

            const sessions: NestAuthSession[] = [];
            const staleIds: string[] = [];

            results.forEach(([, data], index) => {
                if (!data || Object.keys(data).length === 0) {
                    staleIds.push(sessionIds[index]);
                    return;
                }

                const session = this.deserializeSession(data);
                // Restore id since it's not stored in the hash
                session.id = sessionIds[index];
                
                if (this.isExpired(session)) {
                    staleIds.push(sessionIds[index]);
                    return;
                }

                sessions.push(session);
            });

            if (staleIds.length) {
                try {
                    await this.redis.srem(userSessionsKey, ...staleIds);
                    const cleanup = this.redis.pipeline();
                    staleIds.forEach((sessionId) => cleanup.del(this.getSessionKey(sessionId)));
                    await cleanup.exec();
                } catch (cleanupError) {
                    // Log but don't fail - stale IDs will be cleaned up on next access
                    console.warn('Failed to cleanup stale session IDs:', cleanupError);
                }
            }

            return sessions;
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            throw new Error(`Failed to retrieve user sessions from Redis: ${errorMessage}`);
        }
    }

    async findActiveByUserId(userId: string): Promise<NestAuthSession[]> {
        const allSessions = await this.findByUserId(userId);
        return this.filterActive(allSessions);
    }

    async update(sessionId: string, updates: Partial<NestAuthSession>): Promise<NestAuthSession> {
        try {
            const sessionKey = this.getSessionKey(sessionId);
            // Exclude id from updates if present
            const { id, ...updatesWithoutId } = updates;
            const serialized = this.serializeSessionPartial(updatesWithoutId);

            if (Object.keys(serialized).length === 0) {
                return await this.findById(sessionId);
            }

            // A session ended a moment ago (sign-out racing a renewal) is gone:
            // writing to it would bring back a half-made key that never expires.
            const userId = await this.redis.hget(sessionKey, 'userId');
            if (!userId) {
                return await this.findById(sessionId);
            }

            const pipeline = this.redis.pipeline();
            pipeline.hset(sessionKey, serialized);

            if (updates.expiresAt) {
                const ttlSeconds = this.getTtlSeconds(new Date(updates.expiresAt));
                if (ttlSeconds) {
                    pipeline.expire(sessionKey, ttlSeconds);
                }
                // A renewed session lives longer, so its owner's set must too.
                // The id is added again so a session that had already dropped
                // out of the set is found from now on.
                const userSessionsKey = this.getUserSessionsKey(userId);
                const indexTtl = await this.indexTtlFor(userSessionsKey, ttlSeconds);
                pipeline.sadd(userSessionsKey, sessionId);
                if (indexTtl) {
                    pipeline.expire(userSessionsKey, indexTtl);
                }
            }

            const results = await pipeline.exec();
            // Check for pipeline errors
            if (results) {
                const errors = results.filter(([err]) => err);
                if (errors.length > 0) {
                    const errorMessages = errors.map(([err]) => err?.message || String(err)).join(', ');
                    throw new Error(`Redis pipeline failed during session update: ${errorMessages}`);
                }
            }

            return await this.findById(sessionId);
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            throw new Error(`Failed to update session in Redis: ${errorMessage}`);
        }
    }

    async delete(sessionId: string): Promise<void> {
        try {
            const sessionKey = this.getSessionKey(sessionId);
            // Read the owner straight from the hash. Going through findById()
            // recursed forever on an expired session (findById deletes expired
            // sessions by calling delete()), and skipped removing it from the
            // user's set.
            const userId = await this.redis.hget(sessionKey, 'userId');
            if (!userId) {
                await this.redis.del(sessionKey);
                return;
            }

            const userSessionsKey = this.getUserSessionsKey(userId);

            await this.redis.del(sessionKey);
            await this.redis.srem(userSessionsKey, sessionId);
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            throw new Error(`Failed to delete session from Redis: ${errorMessage}`);
        }
    }

    async deleteByUserId(userId: string): Promise<void> {
        try {
            const userSessionsKey = this.getUserSessionsKey(userId);
            const sessionIds = await this.redis.smembers(userSessionsKey);

            if (!sessionIds.length) {
                return;
            }

            const pipeline = this.redis.pipeline();
            for (const sessionId of sessionIds) {
                pipeline.del(this.getSessionKey(sessionId));
            }
            pipeline.del(userSessionsKey);

            const results = await pipeline.exec();
            // Check for pipeline errors
            if (results) {
                const errors = results.filter(([err]) => err);
                if (errors.length > 0) {
                    const errorMessages = errors.map(([err]) => err?.message || String(err)).join(', ');
                    throw new Error(`Redis pipeline failed during deleteByUserId: ${errorMessages}`);
                }
            }
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            throw new Error(`Failed to delete user sessions from Redis: ${errorMessage}`);
        }
    }

    async deleteExpired(): Promise<number> {
        // Redis automatically handles expiration via TTL
        return 0;
    }

    async countActiveByUserId(userId: string): Promise<number> {
        const activeSessions = await this.findActiveByUserId(userId);
        return activeSessions.length;
    }

    async updateLastActive(sessionId: string): Promise<void> {
        try {
            await this.update(sessionId, {
                lastActive: new Date(),
            } as any);
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            throw new Error(`Failed to update last active timestamp in Redis: ${errorMessage}`);
        }
    }

    /**
     * Health check for Redis connection
     * Returns true if Redis is accessible, false otherwise
     */
    async healthCheck(): Promise<boolean> {
        try {
            const result = await this.redis.ping();
            return result === 'PONG';
        } catch {
            return false;
        }
    }
}

// Backward compatibility alias
export { RedisSessionStore as RedisSessionRepository };
