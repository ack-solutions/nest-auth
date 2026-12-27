import { NestAuthUser } from '../../user/entities/user.entity';
import type { NestAuthInvite } from '../entities/invite.entity';

export interface UserInvitedEventPayload {
    /**
     * The invited (created-or-linked) user. `null` only with
     * `invite.createUserOnAccept`, where the account is created on acceptance.
     */
    user: NestAuthUser;
    /** The tenant the invite is scoped to (ISOLATED/SHARED), if any. */
    tenantId?: string;
    /**
     * The single-use set-password token for the invite link (plaintext, for your
     * email template). It is a tenant-scoped password-reset token — the member
     * sets their password via `POST /auth/reset-password { token, newPassword }`.
     * SECURITY: it is intentionally NEVER returned in the HTTP response — only
     * carried on this event. Don't log it.
     *
     * With `invite.enabled` this is an empty string: use {@link key} instead.
     */
    token: string;
    /**
     * `invite.enabled` only: the invite key (plaintext, shown once, for your
     * message). A link token or a short typed code, per `invite.keyFormat`. The
     * member proves it with `POST /auth/invite/check { email, key }`. Don't log it.
     */
    key?: string;
    /** `invite.enabled` only: the invite record (id, expiresAt, keyFormat, roleIds…). */
    invite?: NestAuthInvite;
    /** `true` when this is the same invite sent again with a new key. */
    resent?: boolean;
    /** `true` if a brand-new user was created; `false` if an existing one was re-invited/linked. */
    isNewUser: boolean;
    /** Optional id of the admin/user who issued the invite (if you pass it). */
    invitedBy?: string;
    /** Anything extra you passed on the invite (e.g. a display name) for the email template. */
    metadata?: Record<string, any>;
}

/**
 * Emitted when an admin invites a member. Listen to it to send the invitation
 * email — mirrors `PASSWORD_RESET_REQUESTED` / signup events.
 */
export class UserInvitedEvent {
    constructor(public readonly payload: UserInvitedEventPayload) { }
}
