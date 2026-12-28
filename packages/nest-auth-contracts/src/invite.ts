/** How the invite key is shaped: `token` goes in a link, `code` is short enough to type. */
export type InviteKeyFormat = 'token' | 'code';

/** How an invite is finished: by setting a password, with no password at all, or by registering a passkey. */
export type InviteAcceptWith = 'password' | 'passwordless' | 'passkey';

/** Where an invite stands. Derived, never stored. */
export type InviteStatus = 'pending' | 'expired' | 'locked' | 'accepted' | 'revoked';

/** An invite as the list / resend / revoke routes return it. The key is never included. */
export interface IInvite {
    id: string;
    email?: string | null;
    phone?: string | null;
    tenantId?: string | null;
    /** The account the invite is for; `null` until accepted when `invite.createUserOnAccept` is on. */
    userId?: string | null;
    roleIds: string[];
    invitedBy?: string | null;
    keyFormat: InviteKeyFormat;
    status: InviteStatus;
    expiresAt: string | Date;
    /** Wrong keys tried so far. */
    attempts: number;
    lockedAt?: string | Date | null;
    usedAt?: string | Date | null;
    revokedAt?: string | Date | null;
    metadata?: Record<string, any> | null;
    createdAt: string | Date;
}

export interface IInviteRequest {
    email?: string;
    phone?: string;
    tenantId?: string;
    /** Roles the member gets when they accept. Needs the `users.invite.roles` permission on the HTTP route. */
    roleIds?: string[];
    metadata?: Record<string, any>;
}

export interface IInviteCheckRequest {
    /** The email or phone the invite was sent to. */
    email?: string;
    phone?: string;
    /** The key from the invitation. */
    key: string;
    tenantId?: string;
}

export interface IInviteCheckResponse {
    /** Short-lived token for `POST /auth/invite/accept`. */
    acceptanceToken: string;
    acceptWith: InviteAcceptWith;
    /** `true` when accepting must include a `password`. */
    requiresPassword: boolean;
    email?: string | null;
    phone?: string | null;
    tenantId?: string | null;
    invitedBy?: string | null;
    roles: Array<{ id: string; name: string }>;
    expiresAt: string | Date;
    metadata?: Record<string, any> | null;
}

export interface IInviteAcceptRequest {
    acceptanceToken: string;
    /** Required when the check answered `requiresPassword: true`. */
    password?: string;
}
