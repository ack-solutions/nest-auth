/**
 * Verification Types
 * Email/phone verification and session types
 */

/** A contact a user can verify. */
export type VerificationContact = 'email' | 'phone';

/**
 * Which contacts must be verified before the user can use the app
 * (`registration.verification.require`):
 * `none`, `email`, `phone`, `any` (either one) or `all` (both).
 */
export type VerificationPolicy = 'none' | 'email' | 'phone' | 'any' | 'all';

/**
 * Where a user stands against the verification policy. The same shape is
 * returned by login, signup, `select-tenant`, `GET /auth/me` and the
 * `403 EMAIL_NOT_VERIFIED` / `VERIFICATION_REQUIRED` answer, so an app can route
 * to its verification screen straight away.
 */
export interface IVerificationState {
    /** The policy applies to this user and is not met yet: show the verification screen. */
    required: boolean;
    /** The deployment's policy. */
    policy: VerificationPolicy;
    /** Contacts the user has but has not verified, that the policy counts. */
    pending: VerificationContact[];
    /** Contacts the policy needs that the user does not have (the app must collect them). */
    missing: VerificationContact[];
    /** Signup with `registration.verification.sendOnSignup`: the contacts a code was just sent to. */
    sent?: VerificationContact[];
    /**
     * Signup that returned no session (`autoLoginAfterSignup: false`): a short-lived
     * token for `send-*-verification` / `verify-*` without a session.
     */
    verificationToken?: string;
}

export interface IVerifyEmailRequest {
    /** Verification code (entity field `code`; may be OTP or magic-link code). */
    code: string;
    /** Tenant ID for multi-tenant applications */
    tenantId?: string;
    /** Verify without a session: the token from signup or `VerificationService.issueVerificationToken`. */
    verificationToken?: string;
}

export interface IResendVerificationRequest {
    email?: string;
}

export interface ISendEmailVerificationRequest {
    tenantId?: string;
    /** Send without a session: the token from signup or `VerificationService.issueVerificationToken`. */
    verificationToken?: string;
}

export interface IVerifyPhoneRequest {
    /** Verification code sent via SMS (stored hashed on the OTP entity). */
    code: string;
    tenantId?: string;
    /** Verify without a session: the token from signup or `VerificationService.issueVerificationToken`. */
    verificationToken?: string;
}

export interface ISendPhoneVerificationRequest {
    tenantId?: string;
    /** Send without a session: the token from signup or `VerificationService.issueVerificationToken`. */
    verificationToken?: string;
}

export interface ISessionVerifyResponse {
    valid: boolean;
    userId?: string;
    expiresAt?: string;
}
