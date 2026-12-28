import { NestAuthUser } from '../../user/entities/user.entity';

export interface PasskeyEventPayload {
    user: NestAuthUser;
    /** The passkey row id (not the credential id). */
    passkeyId: string;
    label?: string | null;
    tenantId?: string;
}

/** A user registered a passkey. */
export class PasskeyRegisteredEvent {
    constructor(public readonly payload: PasskeyEventPayload) { }
}

/** A user removed a passkey; `revokedSessions` is how many sessions created with it were ended. */
export class PasskeyRemovedEvent {
    constructor(public readonly payload: PasskeyEventPayload & { revokedSessions: number }) { }
}
