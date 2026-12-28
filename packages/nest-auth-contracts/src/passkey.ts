/** A registered passkey as the list / rename routes return it. Never the public key. */
export interface IPasskey {
    id: string;
    /** The name the user gave it ("MacBook", "YubiKey"). */
    label?: string | null;
    /** `singleDevice` (a security key) or `multiDevice` (synced, e.g. iCloud Keychain). */
    deviceType?: string | null;
    backedUp?: boolean;
    transports?: string[];
    createdAt: string | Date;
    lastUsedAt?: string | Date | null;
}

/** What the options routes return: pass `options` to the browser, send `challengeId` back with the result. */
export interface IPasskeyOptionsResponse {
    challengeId: string;
    /** `PublicKeyCredentialCreationOptionsJSON` / `PublicKeyCredentialRequestOptionsJSON`. */
    options: Record<string, any>;
}

export interface IPasskeyRegisterOptionsRequest {
    /** Register while accepting an invite (`invite.acceptWith: 'passkey'`) instead of with a session. */
    acceptanceToken?: string;
}

export interface IPasskeyRegisterVerifyRequest {
    challengeId: string;
    /** The browser's `RegistrationResponseJSON`. */
    response: Record<string, any>;
    label?: string;
    acceptanceToken?: string;
}

export interface IPasskeyLoginVerifyRequest {
    challengeId: string;
    /** The browser's `AuthenticationResponseJSON`. */
    response: Record<string, any>;
    /** The tenant to sign in to, when the account is in more than one. */
    tenantId?: string;
}

export interface IPasskeyUpdateRequest {
    label: string;
}
