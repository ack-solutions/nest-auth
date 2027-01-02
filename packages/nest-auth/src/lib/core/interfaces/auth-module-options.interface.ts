import { Type } from '@nestjs/common';
import { MFAOptions } from './mfa-options.interface';
import { IRateLimitOptions } from './rate-limit.interface';
import { HibpOptions } from '../../utils/password-policy.util';
import { CookieOptions, SessionOptions } from './session-options.interface';
import { BaseAuthProvider } from '../providers/base-auth.provider';
import { DebugLogOptions } from '../services/debug-logger.service';
import { NestAuthUser } from '../../user/entities/user.entity';
import { SessionPayload, JWTTokenPayload } from './token-payload.interface';
import { NestAuthSignupRequestDto } from '../../auth/dto/requests/signup.request.dto';
import { NestAuthLoginRequestDto } from '../../auth/dto/requests/login.request.dto';
import { INestAuthTenantOptions, TenantModeEnum, type VerificationPolicy } from '@ackplus/nest-auth-contracts';
import { Request } from 'express';
import { EntityManager } from 'typeorm';
import { NestAuthPlatformAccess, NestAuthUserAccess } from '../entities';

/**
 * Default Tenant Options
 *
 * When configured, a default tenant will be automatically created on module initialization
 * and used for all authentication operations when no tenantId is explicitly provided.
 *
 * This enables single-tenant mode where users don't need to pass tenantId in signup/login requests.
 */
export interface IDefaultTenantOptions {
    /** Name of the default tenant */
    name: string;

    /**
     * Unique identifier/slug for the tenant
     * Must be lowercase, no spaces, only letters, numbers, hyphens (-) and underscores (_)
     * Examples: 'my-app', 'acme_corp', 'tenant123'
     */
    slug: string;

    /** Optional description */
    description?: string;

    /** Optional metadata */
    metadata?: Record<string, any>;
}

export interface IRegistrationCollectProfileField {
    id: string;
    label: string;
    required: boolean;
    type: 'text' | 'email' | 'phone' | 'select' | 'checkbox' | 'password';
    placeholder?: string;
    options?: Array<{ label: string; value: string }>;
}

/**
 * User lifecycle hooks for customizing user creation and serialization
 */
export interface IUserHooks {
    /**
     * Transform user data before creation.
     * Use this to set default roles, validate fields, or enrich data.
     *
     * @example
     * ```typescript
     * beforeCreate: async (userData, input) => ({
     *     ...userData,
     *     metadata: { ...userData.metadata, source: 'web' }
     * })
     * ```
     */
    beforeCreate?: (userData: Partial<NestAuthUser>, input: any) => Promise<Partial<NestAuthUser>> | Partial<NestAuthUser>;

    /**
     * Callback after user creation.
     * Use for side effects like creating related records, sending notifications.
     *
     * Runs INSIDE the user-creation transaction. Throwing here rolls the whole
     * user back (no partial create). Use the provided `manager` for any DB
     * writes that must commit/rollback together with the user.
     */
    afterCreate?: (user: NestAuthUser, input: any, manager?: EntityManager) => Promise<void> | void;

    /**
     * Transform the requested changes before a user is updated.
     * Return a (partial) object to merge into the changes, or mutate `changes`
     * in place. Throw to abort the update. Runs INSIDE the update transaction.
     *
     * @param user    The user as it currently exists (pre-update).
     * @param changes The requested column changes.
     * @param manager The transactional EntityManager (use it for related writes).
     */
    beforeUpdate?: (user: NestAuthUser, changes: Partial<NestAuthUser>, manager?: EntityManager) => Promise<Partial<NestAuthUser> | void> | Partial<NestAuthUser> | void;

    /**
     * Callback after a user is updated, INSIDE the update transaction.
     * Throwing rolls the update back. Use `manager` for transactional side effects.
     *
     * @param user    The updated user.
     * @param changes The fields that were changed.
     */
    afterUpdate?: (user: NestAuthUser, changes: Partial<NestAuthUser>, manager?: EntityManager) => Promise<void> | void;

    /**
     * Callback before a user is deleted, INSIDE the delete transaction (runs
     * while the row still exists). Throw to abort the deletion. Use `manager`
     * to clean up related rows so they commit/rollback together with the delete.
     */
    beforeDelete?: (user: NestAuthUser, manager?: EntityManager) => Promise<void> | void;

    /**
     * Callback after a user is deleted, INSIDE the delete transaction.
     * Throwing rolls the deletion back. Receives a snapshot of the deleted user.
     */
    afterDelete?: (user: NestAuthUser, manager?: EntityManager) => Promise<void> | void;

    /**
     * Control which user fields appear in API responses.
     *
     * @example
     * ```typescript
     * getSessionUserData: (user) => ({
     *     id: user.id,
     *     email: user.email,
     *     roles: user.userAccesses?.map(access => access.roles).flat()
     * })
     * ```
     */
    getSessionUserData?: (user: NestAuthUser) => Promise<any> | any;

    /** Fields to always exclude from responses */
    sensitiveFields?: string[];
}

/**
 * Authentication response hooks
 */
export interface IAuthHooks {
    /**
     * Transform authentication response (login/signup).
     * Use to add custom data like user profile, organization info, feature flags.
     *
     * @example
     * ```typescript
     * transformResponse: async (response, user, session) => ({
     *     ...response,
     *     user: { id: user.id, email: user.email },
     *     organization: await getOrg(user.id)
     * })
     * ```
     */
    transformResponse?: (
        response: any,
        user: NestAuthUser,
        session: SessionPayload
    ) => Promise<any> | any;
}

/**
 * Registration lifecycle hooks for signup flow
 * Called after user is created but BEFORE session is generated
 */
/**
 * Per-request context passed to {@link IRegistrationHooks.beforeSignup}.
 */
export interface IBeforeSignupContext {
    /** The raw Express request — read origin, IP, or custom headers (e.g. to derive tenantId/guard). */
    request: Request;
}

/**
 * Context passed to {@link IRegistrationHooks.onSignup}. Runs INSIDE the signup
 * transaction, so use `manager` for related writes that must commit atomically
 * with the new user.
 */
export interface IOnSignupContext {
    /** The raw Express request (present for request-initiated signups). */
    request?: Request;
    /** The transactional `EntityManager` for the in-flight signup. */
    manager?: EntityManager;
}

/**
 * Context passed to {@link ILoginHooks.onLogin}.
 */
export interface IOnLoginContext {
    /** The user's access row for the active tenant (tenant-scoped roles), if resolved. */
    userAccess?: NestAuthUserAccess;
    /** The user's platform (cross-tenant) access row, if any. */
    platformAccess?: NestAuthPlatformAccess;
    /** The raw Express request. */
    request?: Request;
    /** The auth provider that validated the credentials (email / phone / social / …). */
    provider?: BaseAuthProvider;
    /** The transactional `EntityManager`, if the login runs in a transaction. */
    manager?: EntityManager;
}

export interface IRegistrationHooks {
    /**
     * Called before user is created.
     * Use this to validate or mutate the signup payload, or to throw to abort.
     *
     * @param input   - The original signup request DTO. Mutating the return
     *                  value (or returning a new object) lets you change what
     *                  gets persisted on the user.
     * @param context - Per-request context. `context.request` is the raw
     *                  Express `Request`, useful for reading the origin /
     *                  custom headers when deriving `tenantId` or guard.
     * @returns The (possibly modified) signup payload.
     *
     * @example
     * ```typescript
     * beforeSignup: async (input, { request }) => {
     *   if (await this.banlist.has(input.email)) {
     *     throw new ForbiddenException({ code: 'EMAIL_BLACKLISTED' });
     *   }
     *   return { ...input, email: input.email.toLowerCase() };
     * }
     * ```
     */
    beforeSignup?: (input: NestAuthSignupRequestDto, context: IBeforeSignupContext) => Promise<NestAuthSignupRequestDto> | NestAuthSignupRequestDto;
    /**
     * Called after user is created but BEFORE session is created.
     * Use this to assign roles, create related records, etc.
     * Changes made here WILL be reflected in the session/tokens.
     * 
     * @param user - The created user entity
     * @param input - The original signup request data
     * @param context - Additional context (request, etc.)
     * @returns Modified user or void
     * 
     * @example
     * ```typescript
     * onSignup: async (user, input, context) => {
     *     // Assign default role - this WILL be in the session
     *     const defaultRole = await roleService.findByName('user');
     *     user.userAccesses = [defaultRole];
     *     await userRepository.save(user);
     *     return user;
     * }
     * ```
     */
    onSignup?: (user: NestAuthUser, input: NestAuthSignupRequestDto, context?: IOnSignupContext) => Promise<void> | void;
}

/**
 * Login lifecycle hooks
 * Called after user is authenticated but BEFORE session is generated
 */
export interface ILoginHooks {
    /**
     * Called after user is validated but BEFORE session is created.
     * Use this to update user data, sync roles, etc.
     * Changes made here WILL be reflected in the session/tokens.
     * 
     * @param user - The authenticated user entity
     * @param input - The original login request data
     * @param context - Additional context (request, provider, etc.)
     * @returns Modified user or void
     * 
     * @example
     * ```typescript
     * onLogin: async (user, input, context) => {
     *     // Sync roles from external system
     *     const externalRoles = await fetchRolesFromExternal(user.email);
     *     user.userAccesses = await userAccessService.findByNames(externalRoles);
     *     await userRepository.save(user);
     *     return user;
     * }
     * ```
     */
    onLogin?: (user: NestAuthUser, input: NestAuthLoginRequestDto, context?: IOnLoginContext) => Promise<void> | void;
}

/**
 * Passwordless login (email/SMS OTP and optional magic link).
 * Enable with `passwordless: { enabled: true }` and wire listeners for
 * `passwordless.code.requested` / `passwordless.magic_link.requested` events.
 */
export interface IPasswordlessOptions {
    /** Master switch (default false) */
    enabled?: boolean;
    /**
     * Create a user on first send if they do not exist (default false).
     * Requires global registration to be allowed.
     */
    allowSignUp?: boolean;
}

/**
 * OTP customization (password reset, MFA, email/phone verification, etc.).
 * Used by verification send flows for `generate`, `length`, and `codeExpiresIn`.
 */
export interface IOtpOptions {
    /**
     * Secret used to hash OTP codes at rest (HMAC-SHA256).
     * Recommended: set to a strong random value (32+ bytes) via env.
     *
     * If not provided, Nest Auth falls back to `session.jwt.secret`.
     */
    secret?: string;
    /** Custom OTP/code generation function */
    generate?: (length?: number, format?: 'numeric' | 'alphanumeric') => string | Promise<string>;
    /** Code length when using the default generator or when passing `length` to `generate` (default: 6) */
    length?: number;
    /** OTP format where applicable */
    format?: 'numeric' | 'alphanumeric';
    /**
     * TTL for email/phone verification codes (`send-email-verification` / `send-phone-verification`).
     * Ms string (e.g. `30m`) or milliseconds number. Default: `30m`.
     */
    codeExpiresIn?: number | string;

    /**
     * Maximum number of failed verification attempts allowed against a single
     * code before it is invalidated (defends the short numeric code against
     * brute force). Default: `5`. Set `0`/negative to fall back to the default.
     */
    maxAttempts?: number;
}

/**
 * Guard customization hooks for pre/post auth validation
 */
export interface IGuardHooks {
    /**
     * Pre-auth validation (IP whitelist, device fingerprint, etc.)
     * Return { reject: true, reason: '...' } to block authentication.
     */
    beforeAuth?: (
        request: any,
        payload: JWTTokenPayload
    ) => Promise<void | { reject: boolean; reason?: string }>;

    /** Post-auth callback */
    afterAuth?: (
        request: any,
        user: NestAuthUser,
        session: SessionPayload
    ) => Promise<void> | void;
}

/**
 * Authorization customization hooks
 */
export interface IAccessKeyOptions {
    /**
     * Accept `Authorization: ApiKey …` on guarded routes. Default `true`.
     *
     * Set `false` to switch API-key sign-in off entirely: the guard then
     * rejects every `ApiKey` credential with `401 API_KEY_AUTH_DISABLED`
     * (optional-auth routes proceed unauthenticated, as for any bad credential)
     * and `AccessKeyService.createAccessKey` refuses to mint new keys.
     */
    enabled?: boolean;

    /**
     * Cache each resolved key (its hash, owner and grants) so a warm API-key
     * request costs no database query. Defaults follow
     * `session.userStateCache`: ON with the Redis session store (shared by
     * every instance), OFF otherwise. A key revoke, expiry change or delete,
     * and any change to the owner's roles or memberships, drops the entry.
     */
    cache?: { enabled?: boolean; ttlSeconds?: number };

    /**
     * Write `lastUsedAt` at most this often per key (`'5m'`-style string or
     * milliseconds). Each API-key request used to write the row. Default `'5m'`;
     * `0` writes on every request.
     */
    lastUsedUpdateInterval?: number | string;
}

export interface IAuthorizationHooks {
    /**
     * `true`: a refused request answers "You do not have permission to do
     * this." instead of naming the missing role, permission or guard (e.g.
     * "Requires at least one of: invoice.approve"). The `code` is unchanged, and
     * the detail goes to the debug log. For apps that show the server's message
     * to people. Default `false`.
     */
    plainForbiddenMessage?: boolean;
    /** Custom role resolution */
    resolveRoles?: (user: NestAuthUser) => Promise<string[]>;
    /** Custom permission resolution */
    resolvePermissions?: (user: NestAuthUser, roles: string[]) => Promise<string[]>;
    /**
     * Keep a signed-in session's roles/permissions in sync with the database.
     *
     * Sign-in copies the caller's roles and permission names into
     * `session.data`, and historically nothing refreshed that copy — so a
     * permission added to a role, a role granted or revoked, or a membership
     * going `inactive` never reached anyone already signed in, for the life of
     * their session. The guard now re-resolves them from the same rows sign-in
     * reads, on a small per-instance cache.
     *
     * - `true` (the default): refresh with a 30s cache window.
     * - `{ ttl }`: tune the window (`'30s'`-style string or milliseconds;
     *   `0` re-resolves on every request).
     * - `false`: restore the pre-2.12 behavior (frozen at sign-in).
     *
     * The refresh replaces ONLY `session.data.roles` / `.permissions` (in
     * memory, for the current request); other session data — including fields
     * added by `session.customizeSessionData` — is untouched. Apps that inject
     * EXTRA roles/permissions at sign-in via that hook should re-apply them in
     * `guards.afterAuth` (which runs after the refresh) or set this to `false`.
     * A failed read keeps the sign-in copy — it never breaks authentication.
     *
     * Every write that changes a user's access (role assigned or removed,
     * membership status, platform access) and every role or permission edit
     * moves a version marker in the auth-state cache. A session's cached
     * grants are used only while those markers are unchanged, so a change
     * reaches the next request at once. With the Redis session store the
     * markers are shared, so every instance sees the change on its very next
     * request; with the database/memory store they are per process.
     *
     * `ttl` is the backstop for writes the ORM cannot see (raw SQL, bulk
     * `UPDATE`s, another app): default 300s with Redis, 30s otherwise. Call
     * `NestAuthCacheService.invalidateAuthz(userId)` after such writes.
     *
     * A session pinned to a tenant whose membership is no longer ACTIVE (or a
     * platform session whose platform access is gone) is revoked: its next
     * request answers `401 SESSION_REVOKED`.
     */
    liveSessionRoles?: boolean | { ttl?: string | number };
}

/** See {@link IAuthModuleOptions.passkey}. */
export interface IPasskeyOptions {
    enabled?: boolean;
    /**
     * The relying-party id: your site's registrable domain, without scheme or
     * port (`example.com`, or `localhost` in development). Passkeys are bound to
     * it for good: changing it later orphans every registered passkey.
     */
    rpId?: string;
    /** The name the browser shows. Default: `appName`. */
    rpName?: string;
    /** Every origin your app is served from, e.g. `['https://app.example.com']`. An answer from another origin is refused. */
    origins?: string[];
    /**
     * `'required'` (default): the device must check the user (PIN, fingerprint,
     * face), and a passkey sign-in then also satisfies MFA.
     * `'preferred'` / `'discouraged'`: not enforced; MFA still applies after sign-in.
     */
    userVerification?: 'required' | 'preferred' | 'discouraged';
    /** Attestation conveyance. Default `'none'`. */
    attestation?: 'none' | 'direct';
    /** How long a challenge stays answerable. Default `'5m'`. */
    challengeTtl?: string | number;
    /** Removing a passkey ends the sessions that were created with it. Default `true`. */
    revokeSessionsOnRemove?: boolean;
}

/** See {@link IAuthModuleOptions.invite}. */
export interface IInviteOptions {
    enabled?: boolean;
    /** How long an invite stays open. Default `'48h'`. */
    expiresIn?: string | number;
    /** Wrong keys allowed before the invite locks. Default 5. */
    maxAttempts?: number;
    /**
     * `'token'` (default): a long random key for a link.
     * `'code'`: a short key the person types, shaped `XXXX-XXXX`.
     */
    keyFormat?: 'token' | 'code';
    /**
     * `'password'` (default): accepting sets a password, unless the account
     * already has one. `'passwordless'`: no password is set; the member signs in
     * afterwards with your passwordless method (OTP, social…).
     * `'passkey'`: the member registers a passkey to accept (needs `passkey.enabled`).
     */
    acceptWith?: 'password' | 'passwordless' | 'passkey';
    /**
     * Create the account only when the invite is accepted, so unused invites
     * leave no empty accounts. Default `false` (the account is created when the
     * invite is issued, as before).
     */
    createUserOnAccept?: boolean;
}

/**
 * Audit event structure
 */
export interface IAuthAuditEvent {
    type: 'login' | 'login_failed' | 'logout' | 'signup' | 'password_change' | 'mfa_enable' | 'mfa_disable' | 'session_revoke'
        | 'passkey_registered' | 'passkey_removed'
        | 'invite_created' | 'invite_resent' | 'invite_revoked' | 'invite_accepted' | 'invite_locked';
    userId?: string;
    ip?: string;
    userAgent?: string;
    success: boolean;
    metadata?: Record<string, any>;
    timestamp: Date;
}

/**
 * Audit logging options
 */
export interface IAuditOptions {
    enabled?: boolean;
    /** Callback for audit events */
    onEvent?: (event: IAuthAuditEvent) => Promise<void> | void;
}

export interface IAuthModuleOptions {
    isGlobal?: boolean;
    appName: string;
    /**
     * Base path segment for all auth routes. Defaults to `'auth'` (e.g.
     * `POST /auth/login`). Set to `'account'` to serve `POST /account/login`,
     * etc. This is in addition to any NestJS global prefix you set.
     *
     * If you change this, configure your client SDK's endpoints to match.
     */
    routePrefix?: string;
    /**
     * Enable automatic token refresh via global interceptor.
     * When enabled, expired access tokens are automatically refreshed using refresh tokens.
     *
     * Default: true (automatic refresh enabled)
     */
    enableAutoRefresh?: boolean;
    /**
     * Cross-cutting security controls.
     */
    security?: {
        /**
         * CSRF protection for COOKIE-authenticated, state-changing requests
         * (`accessTokenType: 'cookie'` and the admin console). Bearer/header auth
         * is immune to CSRF and is left untouched. Uses a double-submit token (a
         * non-httpOnly cookie the SPA echoes back in a request header) plus an
         * optional Origin/Referer allowlist. Strongly recommended whenever you
         * serve auth over cookies, and REQUIRED if you set
         * `cookieOptions.sameSite: 'none'`.
         */
        csrf?: {
            /** Enable CSRF enforcement. @default false */
            enabled?: boolean;
            /**
             * Trusted browser origins (e.g. `['https://app.example.com']`). When
             * set, a state-changing request whose `Origin`/`Referer` is present
             * and NOT listed is rejected. Leave empty to rely on the double-submit
             * token alone.
             */
            allowedOrigins?: string[];
            /** Name of the double-submit cookie (non-httpOnly). @default 'nest_auth_csrf' */
            cookieName?: string;
            /** Request header the SPA echoes the token in. @default 'x-csrf-token' */
            headerName?: string;
        };
        /**
         * Rate limiting for the sensitive endpoints (login, signup,
         * forgot-password, passwordless/OTP send + verify, MFA verify, admin
         * login). Opt-in; keyed by IP and/or the target identifier. Supply a
         * shared `store` for multi-instance deployments (the default is
         * in-memory / per-instance).
         */
        rateLimit?: IRateLimitOptions;
        /**
         * Soft account lockout: after `maxFailedAttempts` failed logins for an
         * account within `window`, further login attempts are rejected for
         * `lockDuration`. Keyed by identifier + IP (so a failing attacker can't
         * lock a victim's logins from other IPs — avoids lockout-DoS). A
         * successful login clears the counter. Complements rate limiting.
         */
        lockout?: {
            /** @default false */
            enabled?: boolean;
            /** Failed attempts before locking. @default 10 */
            maxFailedAttempts?: number;
            /** Rolling window for counting failures (ms or `ms` string). @default '15m' */
            window?: number | string;
            /** How long the lock lasts (ms or `ms` string). @default '15m' */
            lockDuration?: number | string;
        };
        /**
         * CAPTCHA verification on abuse-prone routes (signup, forgot-password).
         * Provider-agnostic: you supply `verify` (call Turnstile / hCaptcha /
         * reCAPTCHA's siteverify). The client sends the CAPTCHA token in the
         * `x-captcha-token` header (or a `captchaToken` body field).
         */
        captcha?: {
            /** @default false. Enforced only when `verify` is also provided. */
            enabled?: boolean;
            /** Verify the token with your CAPTCHA provider. Return true if human. */
            verify?: (token: string, ctx: { ip?: string; route?: string }) => boolean | Promise<boolean>;
            /** Header the client sends the token in. @default 'x-captcha-token' */
            headerName?: string;
            /** Request-body field the token may alternatively arrive in. @default 'captchaToken' */
            bodyField?: string;
        };
    };
    /**
     * Cross-cutting social-login safety options (apply to Google/Apple/Facebook/
     * GitHub and any custom social provider).
     */
    social?: {
        /**
         * When a social login's email matches an EXISTING local account,
         * auto-attach the new provider identity to that account only if the
         * provider verified the email. Otherwise refuse the auto-link (the user
         * must sign in with their existing method and link the provider
         * deliberately). This blocks account takeover via a provider that
         * asserts an unverified address the attacker doesn't control.
         *
         * - `true` (default) — require a provider-verified email to auto-link.
         * - `false` — preserve the older behaviour (link by matching email
         *   regardless of verification). Not recommended.
         *
         * Note: creating a BRAND-NEW account from a social login is always
         * allowed; only the email's verified status decides whether the new
         * user's `emailVerifiedAt` is set.
         *
         * @default true
         */
        requireVerifiedEmailForLinking?: boolean;
    };
    google?: {
        clientId: string;
        clientSecret: string;
        redirectUri: string;
        /**
         * Reject the login when Google reports `email_verified === false`.
         *
         * - `false` (default) — preserve current behaviour. The check is only
         *   skipped when the field is missing entirely (some access-token
         *   flows omit it).
         * - `true` — strict. Throw `INVALID_CREDENTIALS` if the claim is
         *   present and not `true`. Use this for compliance-heavy apps.
         *
         * Either way, when Google sets `email_verified === true` we lift
         * `emailVerifiedAt` on the matched `NestAuthUser`.
         *
         * @default false
         */
        requireVerifiedEmail?: boolean;
        /**
         * Additional accepted ID-token audiences (`aud`) beyond `clientId`.
         * Use this when native iOS/Android Google Sign-In issues ID tokens
         * whose audience differs from your web client ID. The token is accepted
         * if its `aud` matches `clientId` OR any entry here.
         */
        audiences?: string[];
    };
    facebook?: {
        appId: string;
        appSecret: string;
        redirectUri: string;
    };
    apple?: {
        clientId: string;
        teamId: string;
        keyId: string;
        privateKey: string;
        privateKeyMethod?: string;
        redirectUri: string;
        /**
         * Accepted audiences (`aud`) when verifying a **native** Apple
         * identityToken. Native "Sign in with Apple" on iOS issues tokens whose
         * audience is your app's **Bundle ID**, while the web flow uses the
         * **Service ID** in `clientId`. List every audience you accept here
         * (e.g. `['com.acme.service', 'com.acme.app']`). Defaults to `[clientId]`.
         */
        audiences?: string[];
        /**
         * Apple JWKS endpoint used to verify native identityToken signatures.
         * Defaults to `https://appleid.apple.com/auth/keys`. Override only for
         * testing.
         */
        jwksUrl?: string;
    };
    github?: {
        clientId: string;
        clientSecret: string;
        redirectUri: string;
        /**
         * Override the GitHub user API endpoint. Defaults to
         * `https://api.github.com/user`. Useful for GitHub Enterprise
         * (`https://<host>/api/v3/user`), corporate proxies, or tests.
         */
        userApiUrl?: string;
        /**
         * Override the GitHub emails API endpoint. Defaults to
         * `https://api.github.com/user/emails`.
         */
        emailsApiUrl?: string;
        /**
         * Override GitHub's "check a token" endpoint, called with the client id
         * and secret to confirm a token was issued to this app. Defaults to
         * `https://api.github.com/applications/<clientId>/token`, or the same
         * path next to a custom `userApiUrl`.
         */
        tokenCheckUrl?: string;
    };
    phoneAuth?: {
        enabled: boolean;
    };
    emailAuth?: {
        enabled: boolean;
        /**
         * Disposable / throwaway email-domain blocking at sign-up. The blocklist
         * is stored in the DB and managed from the admin console (seedable from
         * the built-in ~8k default list). Opt-in.
         */
        disposable?: {
            /** @default false */
            enabled?: boolean;
            /** `block` (reject the sign-up, default) or `flag` (allow but emit an event). */
            mode?: 'block' | 'flag';
            /** Domains to always allow, even if present in the blocklist. */
            allowlist?: string[];
        };
    };
    passwordless?: IPasswordlessOptions;

    /**
     * Registration configuration
     * Controls user registration/signup behavior and profile fields
     */
    registration?: {
        enabled?: boolean;
        requireInvitation?: boolean;
        /**
         * When `true`, a signed-in user whose email is not yet verified is
         * hard-blocked (`403 EMAIL_NOT_VERIFIED`) from every guarded route except
         * those marked `@SkipEmailVerification()` (the library marks its own
         * verification / logout / current-user / session / refresh / MFA routes).
         * Opt-in; default `false` — the session is still issued at signup, the
         * user just can't reach protected resources until they verify. Mirrors the
         * `mustChangePassword.enforce` hard-block.
         * @default false
         */
        requireVerifiedEmail?: boolean;
        /**
         * Contact-verification policy (since 2.20.0). Off unless set.
         *
         * A signed-in user who doesn't meet it is hard-blocked from every guarded
         * route except `@SkipEmailVerification()` ones, like `requireVerifiedEmail`.
         * Login, signup, `select-tenant` and `GET /auth/me` return a
         * `verification` state so the app can show its verification screen.
         */
        verification?: {
            /**
             * `none`, `email`, `phone`, `any` (either one) or `all` (both).
             * `requireVerifiedEmail: true` alone means `email`; combining it
             * with `phone`, `any` or `none` is refused at startup.
             * @default 'none' ('email' when requireVerifiedEmail is true)
             */
            require?: VerificationPolicy;
            /**
             * Accounts created BEFORE this date are not required to verify (they
             * are not marked verified either). Use it to turn the policy on
             * without blocking existing users.
             */
            appliesFrom?: Date | string;
            /**
             * Signup sends the verification code(s) the policy needs
             * (`EMAIL_VERIFICATION_REQUESTED` / `PHONE_VERIFICATION_REQUESTED`).
             * A delivery failure never fails the signup. @default false
             */
            sendOnSignup?: boolean;
        };
        /**
         * Whether to automatically log in the user after signup.
         * If true (default), signup returns tokens and the user is logged in immediately.
         * If false, signup only creates the account and the user must login separately.
         */
        autoLoginAfterSignup?: boolean;
        collectProfileFields?: Array<IRegistrationCollectProfileField>;
    };
    /**
     * Client configuration customization
     * Allows extending/modifying the client-config endpoint response
     */
    clientConfig?: {
        /**
         * Factory function to customize the client config response
         * Receives the default config and can modify/return it
         */
        factory?: (
            defaultConfig: import('@ackplus/nest-auth-contracts').IClientConfig,
            context: { configService: any; tenantService: any },
        ) => Promise<any> | any;
    };
    mfa?: MFAOptions;
    session?: SessionOptions;

    /**
     * Force-password-change ("must change password") enforcement.
     *
     * The `mustChangePassword` flag on a user is always surfaced (login response
     * + `/auth/me`) and cleared on a successful password change. Set
     * `enforce: true` to ALSO hard-block at the guard: a user with the flag set
     * is rejected with `403 MUST_CHANGE_PASSWORD` on every guarded route except
     * change-password, logout, the current-user/session endpoints, and the
     * MFA/verification routes (so a 2FA user can still finish signing in and
     * reach the change-password screen). Exempt your own routes with
     * `@SkipMustChangePassword()`. Default: surface-only (no hard-block).
     */
    mustChangePassword?: {
        enforce?: boolean;
    };

    customAuthProviders?: BaseAuthProvider[];
   
    /**
     * Tenant support configuration.
     * When tenant.enabled is false, auth works without tenant checks.
     * When tenant.enabled is true, multi-tenant is on and tenant is required; mode is ISOLATED or SHARED.
     *
     * Example:
     * ```typescript
     * tenant: {
     *   enabled: true,
     *   mode: TenantModeEnum.ISOLATED,  // or SHARED
     * }
     * ```
     *
     * Legacy: tenantMode at root is still supported and maps to tenant options.
     */
    tenant?: INestAuthTenantOptions;
    /**
     * Guard configuration for roles and permissions.
     * Only guards listed in roleGuards may be used when creating/updating roles and permissions.
     * When not set, defaults to ['web'].
     */
    roleGuards?: string[];
    /**
     * Embedded admin console configuration.
     * Provides a password-protected dashboard for managing users, roles, tenants, and system settings.
     *
     * The admin console secretKey is also used for admin signup via the /signup endpoint.
     */
    adminConsole?: IAdminConsoleOptions;
    debug?: DebugLogOptions;

    // ============================================
    // CUSTOMIZATION HOOKS
    // ============================================

    /**
     * User lifecycle hooks 
     * Customize user creation, validation, and serialization
     */
    user?: IUserHooks;

    /**
     * Authentication hooks
     * Customize auth responses (login/signup)
     */
    auth?: IAuthHooks;

    /**
     * Registration hooks
     * Customize signup flow with before/after callbacks
     * Use afterSignup to assign roles that need to be in the session
     */
    registrationHooks?: IRegistrationHooks;

    /**
     * Login hooks
     * Customize login flow with before/after callbacks
     * Use afterLogin to sync roles that need to be in the session
     */
    loginHooks?: ILoginHooks;

    /**
     * Guard hooks
     * Add custom pre/post authentication validation
     */
    guards?: IGuardHooks;

    /**
     * Password customization
     * Custom hashing, verification, and validation
     */
    password?: {
        passwordResetTokenExpiresIn?: number | string; // expressed in seconds or a string describing a time span [zeit/ms](https://github.com/zeit/ms.js).  Eg: 60, "2 days", "10h", "7d"
        /**
         * Custom password hashing hook.
         * When provided, this is used to hash passwords instead of the default argon2 hash.
         */
        hash?: (password: string) => Promise<string>;
        /**
         * Custom password verification hook.
         * When provided, this is used to validate passwords instead of the default argon2 verify.
         */
        verify?: (password: string, hash: string) => Promise<boolean>;
        /**
         * Default argon2 password hashing options.
         * When not provided, the default argon2 hash is used.
         */
        argon2?: {
            memoryCost?: number; // default: 65536 (64 MiB)
            timeCost?: number; // default: 3 (3 iterations)
            parallelism?: number; // default: 4 (4 parallel threads)
        };
        /**
         * Password strength policy, enforced uniformly at every password-set path
         * (signup, change, reset, admin-set) and on admin-console passwords.
         * Opt-in — a no-op unless `enabled: true`, so existing deployments are
         * unchanged.
         */
        policy?: IPasswordPolicyOptions;
        /**
         * What a signed-in password change does to the user's sessions.
         * - `'others'` (default): sign out every OTHER session; the one that
         *   changed the password stays signed in.
         * - `'all'`: sign out every session, including the current one
         *   (the behaviour before 2.19.0).
         * - `'none'`: leave every session signed in.
         *
         * A forgotten-password reset and an admin-set password always sign
         * out every session.
         */
        revokeSessionsOnChange?: 'others' | 'all' | 'none';
    };

    /**
     * Invite records (2.21.0). Off by default: `InviteService.inviteUser` then
     * works as before (a set-password token on `USER_INVITED`, no record).
     *
     * With `enabled: true` every invite is a row in `nest_auth_invites` with a
     * one-time key (only its hash is stored), an expiry and a limit on wrong
     * keys; it can be listed, revoked and sent again; and the member accepts it
     * through `POST /auth/invite/check` then `POST /auth/invite/accept`, which
     * signs them in. Needs the `nest_auth_invites` table (add a migration when
     * you don't use `synchronize`).
     */
    invite?: IInviteOptions;

    /**
     * Passkey (WebAuthn) sign-in (2.21.0). Off by default. Needs the optional
     * `@simplewebauthn/server` package (v13) and the `nest_auth_passkeys` and
     * `nest_auth_passkey_challenges` tables.
     */
    passkey?: IPasskeyOptions;


    /**
     * Platform access configuration.
     * When enabled, platform access is used to store platform-wide roles and permissions.
     */
    platformAccess?: {
        enabled?: boolean;
        validate?: (request: Request) => Promise<boolean> | boolean;
    };
    /**
     * OTP customization (generation, length, verification code expiry — see {@link IOtpOptions}).
     */
    otp?: IOtpOptions;


    /**
     * Authorization hooks
     * Custom role and permission resolution
     */
    authorization?: IAuthorizationHooks;

    /**
     * API-key ("access key") authentication — `Authorization: ApiKey <public>.<private>`.
     */
    accessKeys?: IAccessKeyOptions;

    /**
     * Audit logging
     * Track auth events for compliance
     */
    audit?: IAuditOptions;

    /**
     * Custom error handling
     * Transform errors before sending to client
     */
    errorHandler?: (error: Error, context: 'login' | 'signup' | 'refresh' | 'mfa' | 'password_reset' | 'password_change') => any;

    /**
     * Resolve configuration dynamically based on request context.
     * Useful for multi-tenant setups, mobile apps vs web, or domain-based config.
     * 
     * @example
     * ```typescript
     * resolveConfig: async (req) => {
     *   if (req.headers['x-mobile-app']) {
     *     return { accessTokenType: 'header' };
     *   }
     *   return {};
     * }
     * ```
     */
    resolveConfig?: (context: any) => Promise<Partial<IAuthModuleOptions>> | Partial<IAuthModuleOptions>;
}

/**
 * Password strength policy (see `password.policy`). Opt-in; enforced at every
 * password-set path. All checks after `enabled` are individually toggleable.
 */
export interface IPasswordPolicyOptions {
    /** Master switch. @default false */
    enabled?: boolean;
    /** Minimum length. @default 8 */
    minLength?: number;
    /** Maximum length (also guards against unbounded-input hashing). @default 128 */
    maxLength?: number;
    /** Reject the built-in list of very common passwords. @default true */
    blockCommonPasswords?: boolean;
    /** Additional forbidden passwords (case-insensitive, exact match). */
    blocklist?: string[];
    /** Reject a password that contains the account's email local-part. @default true */
    blockContainsIdentifier?: boolean;
    /** Check the password against Have I Been Pwned (k-anonymity). @default false */
    checkBreached?: boolean;
    /** HIBP request tuning (base URL / timeout / fail-open). */
    hibp?: HibpOptions;
}

export interface IAdminConsoleOptions {
    /** Enable or disable the embedded admin console (default: true) */
    enabled?: boolean;
    /**
     * Route sub-path for the admin dashboard, mounted under the auth
     * `routePrefix`. Default `'admin'` → the dashboard is served at
     * `<routePrefix>/admin` (e.g. `/auth/admin`). Set to e.g. `'manage'` to
     * serve it at `<routePrefix>/manage`.
     *
     * When you change this (or use a global prefix), set {@link basePath} to the
     * matching full URL so the dashboard's API calls and session cookie resolve.
     */
    path?: string;
    /**
     * Full URL path the dashboard SPA is served from — used for the SPA's API
     * base and the admin session cookie path. Defaults to `/<routePrefix>/<path>`
     * (e.g. `/auth/admin`). Set this to include your global prefix, e.g.
     * `/api/auth/admin`.
     */
    basePath?: string;
    /**
     * Nest Auth Admin Console Secret Key used for security operations.
     * This key is used for:
     * - Signing admin dashboard sessions
     * - Admin signup via /signup endpoint
     * - Password reset operations
     *
     * You can set this to any value you prefer:
     * - Hardcode: secretKey: 'your-secret-key-here'
     * - Environment variable: secretKey: process.env.MY_SECRET_KEY (use any variable name)
     */
    secretKey?: string;
    /**
     * Secret used to SIGN admin-console session cookies (HS256). Keep this
     * SEPARATE from `secretKey`: reusing the bootstrap/setup key as the session
     * signing key means a low-entropy operator secret can be brute-forced offline
     * against a captured admin cookie to forge a super-admin session. Must be a
     * high-entropy 32+ character random value. Falls back to `secretKey` if unset
     * (backward compatibility), but a dedicated value is strongly recommended.
     */
    sessionSecret?: string;
    /** Cookie name for admin dashboard sessions (default: nest_auth_admin) */
    sessionCookieName?: string;
    /** Session duration expressed in seconds or ms string (default: 2h) */
    sessionDuration?: string | number;
    /**
     * Cookie options applied to the admin session cookie.
     * httpOnly and sameSite default to true/'lax' respectively.
     */
    cookie?: CookieOptions;
    /**
     * Allow managing other dashboard admins through the console UI (default: true).
     */
    allowAdminManagement?: boolean;
    /**
     * Allow the console to manage PLATFORM (super-admin) users (default: true):
     * create platform users, grant or revoke `NestAuthPlatformAccess`, and set
     * platform roles. Only has an effect when `platformAccess.enabled` is on.
     *
     * Set `false` when your app needs platform access (for its own admin
     * sign-in) but manages platform users in its own UI, so the console secret
     * can't make an account a platform user. The console then hides those
     * controls, and its user endpoints answer `403
     * PLATFORM_USER_MANAGEMENT_DISABLED` to `isPlatformUser` / `platformRoleIds`.
     * Tenant users, sessions and roles stay manageable, and existing platform
     * users are still listed (read-only).
     */
    allowPlatformUserManagement?: boolean;
    /**
     * Brute-force protection for the admin console's auth endpoints (login and the
     * secret-key-gated signup/reset-password). ENABLED BY DEFAULT and independent
     * of `security.rateLimit.enabled` — the admin console is the highest-value
     * surface, so it is throttled out of the box. Tune the window/max via
     * `security.rateLimit.buckets.adminLogin` / `.adminReset`. Set
     * `{ enabled: false }` to opt out (not recommended).
     */
    bruteForce?: {
      enabled?: boolean;
    };
    /**
     * By default the public, secret-key-gated `POST <admin>/signup` endpoint is
     * BOOTSTRAP-ONLY: once at least one admin exists it is refused, and further
     * admins must be created by a signed-in admin via the dashboard (an
     * authenticated, session-guarded endpoint). This stops a leaked `secretKey`
     * from minting unlimited super-admins. Set `true` to restore the legacy
     * behaviour of creating additional admins through the shared secret key.
     * @default false
     */
    allowPublicSignupAfterFirstAdmin?: boolean;
}

export interface IAuthModuleAsyncOptions {
    isGlobal?: boolean;
    /**
     * Enable automatic token refresh via global interceptor.
     * When enabled, expired access tokens are automatically refreshed using refresh tokens.
     *
     * Default: true (automatic refresh enabled)
     */
    enableAutoRefresh?: boolean;
    imports?: any[];
    useFactory?: (...args: any[]) => Promise<IAuthModuleOptions> | IAuthModuleOptions;
    inject?: any[];
    useClass?: Type<IAuthModuleOptionsFactory>;
    useExisting?: Type<IAuthModuleOptionsFactory>;
}

export interface IAuthModuleOptionsFactory {
    createAuthModuleOptions(): Promise<IAuthModuleOptions> | IAuthModuleOptions;
}
