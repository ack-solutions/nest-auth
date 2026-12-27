import { NestAuthUser } from '../../user/entities/user.entity';
import { NestAuthInvite } from '../entities/invite.entity';

export interface InviteEventPayload {
    invite: NestAuthInvite;
    tenantId?: string;
    /** Who did it, when known (the admin who revoked, for example). */
    actorId?: string;
}

/** An invite was accepted; `user` is the member's account, now signed in. */
export class InviteAcceptedEvent {
    constructor(public readonly payload: InviteEventPayload & { user: NestAuthUser; isNewUser: boolean }) { }
}

/** An invite was revoked: its key no longer works. */
export class InviteRevokedEvent {
    constructor(public readonly payload: InviteEventPayload) { }
}

/** An invite locked after `invite.maxAttempts` wrong keys. Revoke it or send it again. */
export class InviteLockedEvent {
    constructor(public readonly payload: InviteEventPayload) { }
}
