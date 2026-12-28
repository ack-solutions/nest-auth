import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { AuthConfigService } from '../../core/services/auth-config.service';
import { NestAuthEvents } from '../../auth.constants';
import { UserLoggedInEvent } from '../../auth/events/user-logged-in.event';
import { LoginFailedEvent } from '../../auth/events/login-failed.event';
import { LoggedOutEvent } from '../../auth/events/logged-out.event';
import { UserRegisteredEvent } from '../../auth/events/user-registered.event';
import { UserPasswordChangedEvent } from '../../auth/events/user-password-changed.event';
import { User2faEnabledEvent } from '../../auth/events/user-2fa-enabled.event';
import { User2faDisabledEvent } from '../../auth/events/user-2fa-disabled.event';
import { IAuthAuditEvent } from '../../core/interfaces/auth-module-options.interface';
import { UserInvitedEvent } from '../../auth/events/user-invited.event';
import { InviteAcceptedEvent, InviteLockedEvent, InviteRevokedEvent } from '../../auth/events/invite.events';
import { PasskeyRegisteredEvent, PasskeyRemovedEvent } from '../../auth/events/passkey.events';

@Injectable()
export class AuditService {
    private readonly logger = new Logger(AuditService.name);

    constructor(
        private readonly authConfigService: AuthConfigService,
    ) { }

    private async emitAuditEvent(event: IAuthAuditEvent): Promise<void> {
        const config = this.authConfigService.getConfig();

        if (config.audit?.enabled === false) {
            return;
        }

        if (config.audit?.onEvent) {
            try {
                await config.audit.onEvent(event);
            } catch (error) {
                this.logger.error(`Error in audit.onEvent hook: ${error.message}`, error.stack);
            }
        }
    }

    @OnEvent(NestAuthEvents.LOGGED_IN)
    async handleUserLoggedIn(payload: UserLoggedInEvent) {
        await this.emitAuditEvent({
            type: 'login',
            userId: payload.payload.user.id,
            ip: payload.payload.session.ipAddress,
            userAgent: payload.payload.session.userAgent,
            success: true,
            metadata: {
                provider: payload.payload.provider,
                tenantId: payload.payload.tenantId,
            },
            timestamp: new Date(),
        });
    }

    @OnEvent(NestAuthEvents.LOGIN_FAILED)
    async handleLoginFailed(event: LoginFailedEvent) {
        // HIPAA §164.312(b): record failed access attempts.
        await this.emitAuditEvent({
            type: 'login_failed',
            ip: event.payload.ip,
            userAgent: event.payload.userAgent,
            success: false,
            metadata: {
                identifier: event.payload.identifier,
                provider: event.payload.providerName,
                reasonCode: event.payload.reasonCode,
                reason: event.payload.reason,
                tenantId: event.payload.tenantId,
            },
            timestamp: event.payload.at,
        });
    }

    @OnEvent(NestAuthEvents.PASSKEY_REGISTERED)
    async handlePasskeyRegistered(event: PasskeyRegisteredEvent) {
        await this.emitAuditEvent({
            type: 'passkey_registered',
            userId: event.payload.user?.id,
            success: true,
            metadata: { passkeyId: event.payload.passkeyId, label: event.payload.label ?? undefined },
            timestamp: new Date(),
        });
    }

    @OnEvent(NestAuthEvents.PASSKEY_REMOVED)
    async handlePasskeyRemoved(event: PasskeyRemovedEvent) {
        await this.emitAuditEvent({
            type: 'passkey_removed',
            userId: event.payload.user?.id,
            success: true,
            metadata: { passkeyId: event.payload.passkeyId, label: event.payload.label ?? undefined, revokedSessions: event.payload.revokedSessions },
            timestamp: new Date(),
        });
    }

    /** Invite records only (`invite.enabled`); the key is never part of the audit event. */
    @OnEvent(NestAuthEvents.USER_INVITED)
    async handleInvited(event: UserInvitedEvent) {
        const invite = event.payload.invite;
        if (!invite) return;
        await this.emitAuditEvent({
            type: event.payload.resent ? 'invite_resent' : 'invite_created',
            userId: event.payload.invitedBy,
            success: true,
            metadata: this.inviteMetadata(invite),
            timestamp: new Date(),
        });
    }

    @OnEvent(NestAuthEvents.INVITE_ACCEPTED)
    async handleInviteAccepted(event: InviteAcceptedEvent) {
        await this.emitAuditEvent({
            type: 'invite_accepted',
            userId: event.payload.user.id,
            success: true,
            metadata: { ...this.inviteMetadata(event.payload.invite), isNewUser: event.payload.isNewUser },
            timestamp: new Date(),
        });
    }

    @OnEvent(NestAuthEvents.INVITE_REVOKED)
    async handleInviteRevoked(event: InviteRevokedEvent) {
        await this.emitAuditEvent({
            type: 'invite_revoked',
            userId: event.payload.actorId,
            success: true,
            metadata: this.inviteMetadata(event.payload.invite),
            timestamp: new Date(),
        });
    }

    @OnEvent(NestAuthEvents.INVITE_LOCKED)
    async handleInviteLocked(event: InviteLockedEvent) {
        await this.emitAuditEvent({
            type: 'invite_locked',
            success: false,
            metadata: this.inviteMetadata(event.payload.invite),
            timestamp: new Date(),
        });
    }

    private inviteMetadata(invite: { id: string; email?: string | null; phone?: string | null; tenantId?: string | null; roleIds?: string[] | null; invitedBy?: string | null }) {
        return {
            inviteId: invite.id,
            email: invite.email ?? undefined,
            phone: invite.phone ?? undefined,
            tenantId: invite.tenantId ?? undefined,
            roleIds: invite.roleIds ?? [],
            invitedBy: invite.invitedBy ?? undefined,
        };
    }

    @OnEvent(NestAuthEvents.LOGGED_OUT)
    async handleUserLoggedOut(payload: LoggedOutEvent) {
        await this.emitAuditEvent({
            type: 'logout',
            userId: payload.payload.user?.id,
            success: true,
            metadata: {
                reason: payload.payload.reason,
                sessionId: payload.payload.session.id,
            },
            timestamp: new Date(),
        });
    }

    @OnEvent(NestAuthEvents.REGISTERED)
    async handleUserRegistered(payload: UserRegisteredEvent) {
        await this.emitAuditEvent({
            type: 'signup',
            userId: payload.payload.user.id,
            success: true,
            metadata: {
                tenantId: payload.payload.tenantId,
                provider: payload.payload.provider,
            },
            timestamp: new Date(),
        });
    }

    @OnEvent(NestAuthEvents.PASSWORD_CHANGED)
    async handlePasswordChanged(payload: UserPasswordChangedEvent) {
        await this.emitAuditEvent({
            type: 'password_change',
            userId: payload.payload.user.id,
            success: true,
            metadata: {
                initiatedBy: payload.payload.initiatedBy,
            },
            timestamp: new Date(),
        });
    }

    @OnEvent(NestAuthEvents.TWO_FACTOR_ENABLED)
    async handle2faEnabled(payload: User2faEnabledEvent) {
        await this.emitAuditEvent({
            type: 'mfa_enable',
            userId: payload.payload.user.id,
            success: true,
            metadata: {
                method: payload.payload.method,
                action: 'enabled'
            },
            timestamp: new Date(),
        });
    }

    @OnEvent(NestAuthEvents.TWO_FACTOR_DISABLED)
    async handle2faDisabled(payload: User2faDisabledEvent) {
        await this.emitAuditEvent({
            type: 'mfa_enable', // reusing type or should add mfa_disable?
            userId: payload.payload.user.id,
            success: true,
            metadata: {
                action: 'disabled'
            },
            timestamp: new Date(),
        });
    }
}
