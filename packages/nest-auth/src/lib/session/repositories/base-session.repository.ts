import { NestAuthSession } from '../entities/session.entity';
import { SessionPayload } from '../../core/interfaces/token-payload.interface';
import { SessionStore } from '../interfaces/session-store.interface';
import ms from 'ms';

/**
 * Abstract base class for session repositories
 * Provides common functionality and helper methods
 */
export abstract class BaseSessionRepository implements SessionStore {

    // Abstract methods that must be implemented by subclasses
    abstract create(session: SessionPayload): Promise<NestAuthSession>;
    abstract findById(sessionId: string): Promise<NestAuthSession | null>;
    abstract findByUserId(userId: string): Promise<NestAuthSession[]>;
    abstract findActiveByUserId(userId: string): Promise<NestAuthSession[]>;
    abstract update(sessionId: string, updates: Partial<NestAuthSession>): Promise<NestAuthSession>;
    abstract delete(sessionId: string): Promise<void>;
    abstract deleteByUserId(userId: string): Promise<void>;
    abstract deleteExpired(): Promise<number>;
    abstract countActiveByUserId(userId: string): Promise<number>;
    abstract updateLastActive(sessionId: string): Promise<void>;

    /**
     * Helper: Check if session is expired
     */
    protected isExpired(session: NestAuthSession): boolean {
        if (!session.expiresAt) return false;
        return new Date() > new Date(session.expiresAt);
    }

    /**
     * Called (by SessionManagerService) when a read finds a session past its
     * expiry and deletes it, so the expiry can be remembered and announced.
     */
    onExpired?: (session: NestAuthSession) => void | Promise<void>;

    /** Report a lazily-expired session. Never throws. */
    protected async noteExpired(session: NestAuthSession): Promise<void> {
        try {
            await this.onExpired?.(session);
        } catch {
            /* reporting must not break the read */
        }
    }

    /**
     * Helper: Calculate expiration date from duration string
     */
    protected calculateExpiresAt(duration: string | number): Date {
        const milliseconds = typeof duration === 'string' ? ms(duration) : duration * 1000;
        return new Date(Date.now() + milliseconds);
    }

    /**
     * Helper: Serialize session data for storage
     */
    protected serializeSession(session: SessionPayload | NestAuthSession): Record<string, any> {
        return {
            ...session,
            data: session.data ? JSON.stringify(session.data) : null,
            expiresAt: session.expiresAt instanceof Date
                ? session.expiresAt.toISOString()
                : session.expiresAt,
            lastActive: session.lastActive instanceof Date
                ? session.lastActive.toISOString()
                : session.lastActive,
        };
    }

    /**
     * Helper: Deserialize session data from storage
     */
    protected deserializeSession(data: Record<string, any>): NestAuthSession {
        return {
            ...data,
            data: data['data'] && data['data'] !== 'null' && data['data'] !== '' 
                ? JSON.parse(data['data']) 
                : null,
            expiresAt: data['expiresAt'] ? new Date(data['expiresAt']) : null,
            lastActive: data['lastActive'] ? new Date(data['lastActive']) : null,
        } as NestAuthSession;
    }

    /**
     * Helper: Filter only active sessions (not expired)
     */
    protected filterActive(sessions: NestAuthSession[]): NestAuthSession[] {
        return sessions.filter(session => !this.isExpired(session));
    }
}
