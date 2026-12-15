
import { Injectable } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { NestAuthEvents } from '../../auth.constants';
import { UserUpdatedEvent } from '../../user/events/user-updated.event';
import { UserDeletedEvent } from '../../user/events/user-deleted.event';
import { SessionManagerService } from '../../session/services/session-manager.service';
import { DebugLoggerService } from '../../core/services/debug-logger.service';
import { NestAuthCacheService } from '../../core/services/nest-auth-cache.service';
import { AuthConfigService } from '../../core/services/auth-config.service';
import { RequestContext } from '../../request-context/request-context';

/**
 * Listens to user events and manages session validity.
 * For example, revokes sessions when a user is deactivated or deleted.
 */
@Injectable()
export class AuthSessionEventListener {
    constructor(
        private readonly sessionManager: SessionManagerService,
        private readonly debugLogger: DebugLoggerService,
        private readonly cache: NestAuthCacheService,
    ) { }

    @OnEvent(NestAuthEvents.USER_UPDATED)
    async handleUserUpdated(event: UserUpdatedEvent) {
        const { user, updatedFields } = event.payload;

        // If isActive status changed to false, revoke all sessions
        if (updatedFields.includes('isActive') && user.isActive === false) {
            this.debugLogger.info('User deactivated. Revoking all sessions.', 'AuthSessionEventListener', { userId: user.id });
            await this.sessionManager.revokeAllUserSessions(user.id, 'user_deactivated');
        }
    }

    @OnEvent(NestAuthEvents.USER_DELETED)
    async handleUserDeleted(event: UserDeletedEvent) {
        const { user } = event.payload;
        this.debugLogger.info('User deleted. Revoking all sessions.', 'AuthSessionEventListener', { userId: user.id });
        await this.sessionManager.revokeAllUserSessions(user.id, 'user_deactivated');
    }

    /**
     * Role and permission definitions changed through the services. The
     * entity subscriber covers ORM writes, but a role's permission list is
     * replaced with a bulk delete it cannot see, so react to the service
     * events too (they fire after the transaction commits).
     */
    @OnEvent(NestAuthEvents.ROLE_UPDATED)
    @OnEvent(NestAuthEvents.ROLE_DELETED)
    @OnEvent(NestAuthEvents.PERMISSION_UPDATED)
    @OnEvent(NestAuthEvents.PERMISSION_DELETED)
    async handleRoleCatalogChanged() {
        await this.cache.invalidateAllAuthz();
    }

    /** MFA turned on or off, or a TOTP device removed: sign out the user's other sessions. */
    @OnEvent(NestAuthEvents.TWO_FACTOR_ENABLED)
    @OnEvent(NestAuthEvents.TWO_FACTOR_DISABLED)
    @OnEvent(NestAuthEvents.MFA_DEVICE_REMOVED)
    async handleMfaChanged(event: any) {
        if (AuthConfigService.getOptions()?.mfa?.revokeOtherSessionsOnChange === false) return;
        const userId: string | undefined = event?.payload?.user?.id ?? event?.userId ?? event?.user?.id;
        if (!userId) return;
        const current = RequestContext.currentSession();
        const currentId = current?.userId === userId ? current?.id : undefined;
        this.debugLogger.info('MFA changed. Revoking other sessions.', 'AuthSessionEventListener', { userId });
        if (currentId) {
            await this.sessionManager.revokeOtherSessions(userId, currentId, 'mfa_change');
        } else {
            await this.sessionManager.revokeAllUserSessions(userId, 'mfa_change');
        }
    }
}
