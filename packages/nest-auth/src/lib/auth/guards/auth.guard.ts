import { Injectable, CanActivate, ExecutionContext, UnauthorizedException, ForbiddenException } from '@nestjs/common';
import { evaluateVerification, verificationErrorCode, verificationPolicyOf, type VerificationSubject } from '../services/verification-policy';
import { ERROR_CODES, OPTIONAL_AUTH_KEY, ACCESS_TOKEN_COOKIE_NAME, ACTIVE_ACCOUNT_COOKIE_NAME, accountAccessCookieName } from '../../auth.constants';
import { SessionStoreUnavailableError } from '../../session/errors/session-store-unavailable.error';
import { Reflector } from '@nestjs/core';
import { Request, Response } from 'express';
import { JwtService } from '../../core/services/jwt.service';
import { SessionManagerService } from '../../session/services/session-manager.service';
import { AccessKeyService } from '../../user/services/access-key.service';
import { JWTTokenPayload } from '../../core/interfaces/token-payload.interface';
import { SKIP_MFA_KEY } from '../../core/decorators/skip-mfa.decorator';
import { IS_PUBLIC_KEY } from '../../core/decorators/public.decorator';
import { SKIP_MUST_CHANGE_PASSWORD_KEY } from '../../core/decorators/must-change-password.decorator';
import { SKIP_EMAIL_VERIFICATION_KEY } from '../../core/decorators/skip-email-verification.decorator';
import { PERMISSIONS_KEY, PERMISSIONS_REQUIRE_ALL_KEY } from '../../core/decorators/permissions.decorator';
import { ROLES_KEY, GUARD_KEY } from '../../core/decorators/role.decorator';
import { AuthConfigService } from '../../core/services/auth-config.service';
import { CsrfService } from '../../core/services/csrf.service';
import { CookieHelper } from '../../utils/cookie.helper';
import { uniq } from 'lodash';
import { DebugLoggerService } from '../../core/services/debug-logger.service';
import { NestAuthCacheService, type GuardPrefetch, type CachedUserState } from '../../core/services/nest-auth-cache.service';
import { resolveSessionAuthz } from '../../role/utils/session-authz.util';

/**
 * Set on a response when the session's live roles differ from the roles in the
 * access token that made the request. Refresh to get a token that matches.
 */
export const ROLES_CHANGED_HEADER = 'x-nest-auth-roles-changed';
import { mapRoleToSessionSnapshot } from '../../role/utils/role-mapper.util';
import { NestAuthUserAccessStatusEnum } from '@ackplus/nest-auth-contracts';
import { RequestContext } from '../../request-context/request-context';
import { getGrantedPermissionNames } from '../../role/utils/role-mapper.util';

/**
 * NestAuthAuthGuard
 *
 * Handles authentication and authorization for protected routes.
 * Token refresh is handled by RefreshTokenInterceptor (applied globally).
 *
 * This guard verifies:
 * - JWT tokens (Bearer)
 * - API keys
 * - MFA requirements
 * - Roles and permissions
 *
 * Note: For automatic token refresh, enable RefreshTokenInterceptor globally.
 */
@Injectable()
export class NestAuthAuthGuard implements CanActivate {
    constructor(
        private reflector: Reflector,
        private jwtService: JwtService,
        private sessionManager: SessionManagerService,
        private accessKeyService: AccessKeyService,
        private authConfigService: AuthConfigService,
        private csrfService: CsrfService,
        private debugLogger: DebugLoggerService,
        private nestAuthCache: NestAuthCacheService,
    ) { }

    async canActivate(context: ExecutionContext): Promise<boolean> {
        const request = context.switchToHttp().getRequest<Request>() as any;

        // Routes (or controllers) marked @Public() bypass authentication entirely.
        // This is what makes an app-wide global guard (APP_GUARD: NestAuthAuthGuard)
        // usable — open routes such as /auth/login opt out via @Public(). Without
        // this check @Public() is a silent no-op.
        const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
            context.getHandler(),
            context.getClass(),
        ]);
        if (isPublic) {
            return true;
        }

        // Check if authentication is optional
        const isOptional = this.reflector.getAllAndOverride<boolean>(OPTIONAL_AUTH_KEY, [
            context.getHandler(),
            context.getClass(),
        ]);

        // Initialize request properties
        request.user = null;
        request.session = null;
        request.accessKey = null;
        request.authType = null;

        // Get token from header or cookie based on configuration
        const { token, authType, source } = this.extractToken(request);

        // If no token found
        if (!token) {
            if (isOptional) {
                // Optional auth: allow request to proceed without user data
                return true;
            } else {
                // Required auth: throw error
                this.debugLogger.warn('Required auth - no token provided', 'AuthGuard');
                throw new UnauthorizedException({
                    message: 'No authentication provided',
                    code: ERROR_CODES.NO_AUTH_PROVIDED
                });
            }
        }

        // CSRF: a COOKIE-authenticated, state-changing request must prove it came
        // from our own app. Bearer/header auth (and API keys) are immune to CSRF
        // and skipped. No-op unless security.csrf.enabled. Throws 403 on failure.
        if (source === 'cookie') {
            this.csrfService.assertValidForCookieAuth(request);
        }


        // Handle authentication
        let isAuthenticated = false;
        try {
            switch (authType) {
               
                case 'bearer':
                    this.debugLogger.debug('Handling JWT authentication', 'AuthGuard');
                    isAuthenticated = await this.handleJwtAuth(context, request, token, isOptional);
                    break;

                case 'apikey':
                    this.debugLogger.debug('Handling API key authentication', 'AuthGuard');
                    isAuthenticated = await this.handleApiKeyAuth(request, token, isOptional);
                    break;
                default:
                    this.debugLogger.warn(`Invalid auth type: ${authType}`, 'AuthGuard');
                    if (isOptional) {
                        // Invalid auth type, but optional - proceed without user data
                        return true;
                    } else {
                        throw new UnauthorizedException({
                            message: 'Invalid authentication type',
                            code: ERROR_CODES.INVALID_AUTH_TYPE
                        });
                    }
            }
        } catch (error) {
            // A session-store outage is infrastructure failure, not a failed
            // authentication, and must fail CLOSED on every route. Without
            // this, "optional auth" turns a Redis outage into open access:
            // the catch below would return true and serve the request
            // anonymously. Checked here as well as in handleJwtAuth because
            // BOTH catches independently swallow errors for optional routes.
            if (error instanceof SessionStoreUnavailableError) throw error;

            if (isOptional) {
                // If optional auth fails, silently proceed without user data (e.g. invalid token)
                return true;
            } else {
                // If required auth fails, re-throw so Nest returns the right HTTP status
                throw error;
            }
        }

        // If authentication failed and it's required, stop here
        if (!isAuthenticated && !isOptional) {
            this.debugLogger.warn('Authentication failed (required)', 'AuthGuard');
            return false;
        }

        // After successful authentication, check authorization (roles, permissions).
        // Always run when authenticated: checkAuthorization() is a no-op for routes
        // without @Roles/@Permissions, and fails closed (throws) when requirements
        // exist but no principal was established — so role/permission checks can
        // never be silently skipped.
        if (isAuthenticated) {
            this.checkMustChangePassword(context, request);
            this.checkEmailVerified(context, request);
            await this.checkAuthorization(context, request);
        }
        return true;
    }

    /**
     * Hard-block (opt-in via `registration.verification` or the older
     * `registration.requireVerifiedEmail`): a signed-in user who doesn't meet the
     * contact-verification policy may only reach routes carrying
     * `@SkipEmailVerification()` (the library marks its own verification /
     * logout / current-user / session / refresh / MFA routes). Every other
     * guarded route gets `403` — `EMAIL_NOT_VERIFIED` for the email policy (as
     * before), `VERIFICATION_REQUIRED` otherwise — with the `verification` state.
     */
    /** The 403 message: the detailed one, or a plain one (`authorization.plainForbiddenMessage`) with the detail logged. */
    private forbiddenMessage(detail: string): string {
        if (this.authConfigService.getConfig().authorization?.plainForbiddenMessage !== true) return detail;
        this.debugLogger.warn(detail, 'AuthGuard');
        return 'You do not have permission to do this.';
    }

    private checkEmailVerified(context: ExecutionContext, request: any): void {
        const resolved = verificationPolicyOf(this.authConfigService.getConfig());
        if (resolved.policy === 'none') return;
        // A credential without a user state (none reaches here today) isn't subject to it.
        const subject = request.contactVerification as VerificationSubject | undefined;
        if (!subject) return;

        const state = evaluateVerification(resolved, subject);
        if (!state.required) return;

        const exempt = this.reflector.getAllAndOverride<boolean>(SKIP_EMAIL_VERIFICATION_KEY, [
            context.getHandler(),
            context.getClass(),
        ]);
        if (exempt) return;

        this.debugLogger.warn('Blocked: contact verification required', 'AuthGuard');
        throw new ForbiddenException({
            message: resolved.policy === 'email'
                ? 'You must verify your email address before continuing'
                : 'You must verify your contact details before continuing',
            code: verificationErrorCode(resolved.policy),
            verification: state,
        });
    }

    /**
     * Hard-block (opt-in): a user flagged `mustChangePassword` may only reach an
     * allowlist of routes until they rotate their password. The allowlist is
     * routes carrying `@SkipMustChangePassword()` — the library marks its own
     * change-password / logout / current-user / verification / MFA routes. Every
     * other guarded route gets `403 MUST_CHANGE_PASSWORD` so a direct API call
     * can't bypass the change with the temporary credential.
     */
    private checkMustChangePassword(context: ExecutionContext, request: any): void {
        if (this.authConfigService.getConfig().mustChangePassword?.enforce !== true) return;
        if (request.mustChangePassword !== true) return;

        const exempt = this.reflector.getAllAndOverride<boolean>(SKIP_MUST_CHANGE_PASSWORD_KEY, [
            context.getHandler(),
            context.getClass(),
        ]);
        if (exempt) return;

        this.debugLogger.warn('Blocked: password change required', 'AuthGuard');
        throw new ForbiddenException({
            message: 'You must change your password before continuing',
            code: ERROR_CODES.MUST_CHANGE_PASSWORD,
        });
    }

    /**
     * Extract token from request (header or cookie)
     * Priority: Header first, then cookie
     * Respects accessTokenType configuration:
     * - 'header': Only check Authorization header
     * - 'cookie': Only check cookies
     * - null/undefined: Check both (header first)
     */
    private extractToken(request: Request): { token: string | null; authType: 'bearer' | 'apikey' | null; source: 'header' | 'cookie' | null } {
        const config = this.authConfigService.getConfig();
        const accessTokenType = config.session?.accessTokenType ?? null;

        // Determine which sources to check based on configuration
        const checkHeader = accessTokenType !== 'cookie';
        const checkCookie = accessTokenType !== 'header';

        // Try Authorization header first (if allowed)
        if (checkHeader) {
            const authHeader = request.headers.authorization;
            if (authHeader) {
                const [type, token] = authHeader.split(' ');
                if (type && token) {
                    const authType = type.toLowerCase() as 'bearer' | 'apikey';
                    if (authType === 'bearer' || authType === 'apikey') {
                        return { token, authType, source: 'header' };
                    }
                }
            }
        }

        // Try cookies (if allowed)
        if (checkCookie) {
            // Multi-account (cookie mode): the non-httpOnly selector cookie names
            // which per-account access cookie is active. Pick that one; fall back
            // to the legacy single-account cookie when there's no selector.
            if (config.session?.allowMultipleAccounts === true) {
                const activeAccount = CookieHelper.get(request, ACTIVE_ACCOUNT_COOKIE_NAME);
                if (activeAccount) {
                    const perAccountToken = CookieHelper.get(request, accountAccessCookieName(activeAccount));
                    if (perAccountToken) {
                        return { token: perAccountToken, authType: 'bearer', source: 'cookie' };
                    }
                }
            }
            // Use CookieHelper for robust cookie parsing (works even without cookie-parser middleware)
            const cookieToken = CookieHelper.get(request, ACCESS_TOKEN_COOKIE_NAME);
            if (cookieToken) {
                return { token: cookieToken, authType: 'bearer', source: 'cookie' };
            }
        }

        this.debugLogger.verbose('No token found in request', 'AuthGuard');
        return { token: null, authType: null, source: null };
    }

    private resetAuth(request: any) {
        request.user = null;
        request.session = null;
        request.accessKey = null;
        request.authType = null;
    }

    private async handleJwtAuth(
        context: ExecutionContext,
        request: any,
        token: string,
        isOptional = false,
    ): Promise<boolean> {
        try {
            const payload = await this.jwtService.verifyToken(token);
            const config = this.authConfigService.getConfig();

            // Enforce token type: only ACCESS tokens authenticate a request. This
            // blocks a refresh token (or a password-reset token) presented as a
            // Bearer access token. Tokens minted before `type` existed (no claim)
            // are tolerated for backward compatibility.
            if (payload?.type !== undefined && payload.type !== 'access') {
                throw new UnauthorizedException({
                    message: 'Invalid or expired token',
                    code: ERROR_CODES.INVALID_TOKEN,
                });
            }

            if (config.guards?.beforeAuth) {
                const result = await config.guards.beforeAuth(request, payload);
                if (result && result.reject) {
                    throw new UnauthorizedException({
                        message: result.reason || 'Authentication rejected by custom guard',
                        code: ERROR_CODES.ACCESS_DENIED,
                    });
                }
            }

            request.user = payload;
            request.authType = 'jwt';

            const session = await this.sessionManager.getSession(payload.sessionId as string);
            if (!session) {
                if (isOptional) {
                    this.resetAuth(request);
                    return false;
                }
                throw new UnauthorizedException({
                    message: 'Session not found',
                    code: ERROR_CODES.SESSION_NOT_FOUND,
                });
            }

            if (config.session?.jwt?.validateToken) {
                const isValid = await config.session.jwt.validateToken(payload, session);
                if (!isValid) {
                    throw new UnauthorizedException({
                        message: 'Token validation failed',
                        code: ERROR_CODES.INVALID_TOKEN,
                    });
                }
            }

            request.session = session;

            // One cache round trip for everything below: the user state and,
            // when live session roles are on, the authz markers and this
            // session's cached grants.
            const liveRoles = this.liveRolesApply(session);
            const prefetched = await this.nestAuthCache.prefetchGuardState(session.userId, session.id, liveRoles);

            // Bring the session's authorization copy up to date BEFORE any
            // permission check (and before guards.afterAuth, so an app hook
            // still has the last word). See refreshSessionAuthz().
            if (liveRoles) {
                await this.refreshSessionAuthz(session, prefetched);
                this.flagChangedRoles(context, payload, session);
            }

            // The three user facts this guard enforces. Served from the
            // auth-state cache when it is enabled, which is what makes a warm
            // authenticated request cost NO database query; the entry is
            // dropped on every ORM write to the account (see
            // NestAuthUserCacheSubscriber), so a deactivation still takes
            // effect on the very next request.
            //
            // `null` means the account does not exist, which is never cached.
            const userState = await this.nestAuthCache.getUserState(session.userId, prefetched);

            // Surface the force-change-password flag to the request so
            // checkMustChangePassword() can enforce it (JWT auth only — API keys
            // are a separate credential and aren't subject to it).
            request.mustChangePassword = userState?.mustChangePassword === true;
            // Surface email-verified state for checkEmailVerified().
            request.emailVerified = !!userState?.emailVerified;
            // ...and the rest of what the contact-verification policy needs.
            request.contactVerification = contactSubjectOf(userState);

            if (!userState || userState.isActive === false) {
                if (isOptional) {
                    this.resetAuth(request);
                    return false;
                }
                throw new UnauthorizedException({
                    message: !userState ? 'User not found' : 'User is not active',
                    code: ERROR_CODES.ACCOUNT_INACTIVE,
                });
            }

            // On an optional route a session that has not passed its second step
            // is nobody: it must not read as the signed-in person.
            if (!(await this.checkMfa(context, payload, isOptional))) {
                this.resetAuth(request);
                // For a route that wants to say "finish signing in" instead of "sign in".
                request.mfaPending = true;
                return false;
            }

            if (config.guards?.afterAuth && session.data?.user) {
                await config.guards.afterAuth(request, session.data.user, session);
            }

            return true;
        } catch (error) {
            // An unreachable session store is INFRASTRUCTURE failure, not an
            // authentication failure. It must never be read as "no session":
            // on an optional-auth route that drops the caller to anonymous and
            // lets the request through, so a Redis outage would silently open
            // every optional route. Fail closed on every route.
            if (error instanceof SessionStoreUnavailableError) throw error;

            if (isOptional) {
                this.resetAuth(request);
                return false;
            }

            if (error instanceof UnauthorizedException || (error as any).status) throw error;

            // An expired access token is the normal "refresh now" signal, not
            // a bad credential: give it its own code so a client can tell it
            // from a forged or malformed token.
            if ((error as any)?.name === 'TokenExpiredError') {
                throw new UnauthorizedException({
                    message: 'Access token expired',
                    code: ERROR_CODES.TOKEN_EXPIRED,
                });
            }

            throw new UnauthorizedException({
                message: 'Invalid or expired token',
                code: ERROR_CODES.INVALID_TOKEN,
            });
        }
    }

    private async handleApiKeyAuth(request: any, token: string, isOptional: boolean = false): Promise<boolean> {
        // API-key sign-in can be switched off wholesale (accessKeys.enabled: false).
        // Checked before the key is even parsed, so a disabled deployment never
        // touches the key table for an ApiKey credential.
        if (this.authConfigService.getConfig().accessKeys?.enabled === false) {
            this.debugLogger.warn('API key authentication is disabled', 'AuthGuard');
            if (isOptional) {
                return true;
            }
            throw new UnauthorizedException({
                message: 'API key authentication is disabled',
                code: ERROR_CODES.API_KEY_AUTH_DISABLED,
            });
        }

        // Split the token into public and private parts
        const [publicKey, privateKey] = token.split('.');
        if (!publicKey || !privateKey) {
            this.debugLogger.warn('Invalid API key format', 'AuthGuard');
            if (isOptional) {
                // Invalid format but auth is optional - continue without user data
                return true;
            } else {
                throw new UnauthorizedException({
                    message: 'Invalid API key format',
                    code: ERROR_CODES.INVALID_API_KEY_FORMAT
                });
            }
        }

        try {
            // One call: cached (no database query when warm) or one read,
            // with a throttled lastUsedAt write. See authenticateAccessKey.
            const accessKey: any = await this.accessKeyService.authenticateAccessKey(publicKey, privateKey);
            if (!accessKey) {
                this.debugLogger.warn('Invalid API key', 'AuthGuard');
                if (isOptional) {
                    // Invalid API key but auth is optional - continue without user data
                    return true;
                } else {
                    throw new UnauthorizedException({
                        message: 'Invalid API key',
                        code: ERROR_CODES.INVALID_API_KEY
                    });
                }
            }

            // Same rule as the JWT path: a deactivated (or deleted) user cannot
            // authenticate. The live user state (cached and invalidated on every
            // write, like the JWT path) decides — not the key's snapshot.
            // A cached key carries a snapshot of its owner, so the live user
            // state (cached, invalidated on every write — the same source the
            // JWT path uses) decides whether the owner may still authenticate.
            const ownerState = accessKey.user ? await this.nestAuthCache.getUserState(accessKey.user.id) : null;
            if (!accessKey.user || !ownerState || ownerState.isActive === false) {
                this.debugLogger.warn('API key owner is missing or inactive', 'AuthGuard');
                if (isOptional) {
                    return true;
                }
                throw new UnauthorizedException({
                    message: !accessKey.user || !ownerState ? 'User not found' : 'User is not active',
                    code: ERROR_CODES.ACCOUNT_INACTIVE,
                });
            }

            // Attach user and access key to request
            request.user = accessKey.user;
            request.accessKey = accessKey;
            request.authType = 'api-key';
            // A key acts as its owner, so the owner's verification policy applies
            // (as `requireVerifiedEmail` always did for keys).
            request.emailVerified = ownerState.emailVerified === true;
            request.contactVerification = contactSubjectOf(ownerState);

            // Give the request a session for the key's user, so RequestContext
            // (currentTenantId / currentUserId / currentUserAccess) and app guards
            // can scope a key request exactly like a signed-in one.
            request.session = await this.buildAccessKeySession(accessKey);

            return true;
        } catch (error) {
            if (isOptional) {
                // A refused key is nobody on an optional route, not its owner.
                this.resetAuth(request);
                return false;
            } else {
                throw error;
            }
        }
    }


    /**
     * Build the per-request session for an API-key request.
     *
     * It is NOT persisted and has no `id` — it exists only for this request, is
     * rebuilt from live rows every time (so it can never go stale), and cannot be
     * refreshed, rotated, switched or logged out; the endpoints that mutate a
     * stored session treat it as "no session".
     *
     * Tenant: the key's own `tenantId` when it is pinned; otherwise the user's
     * only ACTIVE membership. A user with several active memberships and an
     * unpinned key gets no tenant (pin the key to choose one).
     *
     * Roles/permissions come from that one membership — the same rows sign-in
     * reads — and only from ACTIVE memberships. A pinned key whose membership
     * is gone or inactive is refused.
     */
    private async buildAccessKeySession(accessKey: any): Promise<any> {
        const user = accessKey.user;
        const activeAccesses: any[] = (user.userAccesses ?? []).filter(
            (access: any) => access.status === NestAuthUserAccessStatusEnum.ACTIVE,
        );

        let tenantId: string | null = null;
        let roles: any[] = [];

        if (accessKey.tenantId) {
            // A key pinned to a tenant works only while its owner is an active
            // member there, as a signed-in session does.
            const membership = activeAccesses.find((access) => access.tenantId === accessKey.tenantId);
            if (!membership) {
                throw new UnauthorizedException({
                    message: 'This API key no longer has access to its tenant',
                    code: ERROR_CODES.SESSION_REVOKED,
                });
            }
            tenantId = accessKey.tenantId;
            roles = membership.roles ?? [];
        } else if (activeAccesses.length === 1) {
            tenantId = activeAccesses[0].tenantId ?? null;
            roles = activeAccesses[0].roles ?? [];
        } else {
            // Ambiguous (several memberships, unpinned key): no tenant can be
            // chosen. Keep the long-standing union of roles so existing keys do
            // not lose access — but only across ACTIVE memberships.
            const byId = new Map<string, any>();
            for (const access of activeAccesses) {
                for (const role of access.roles ?? []) byId.set(role.id, role);
            }
            roles = Array.from(byId.values());
        }

        const permissions = new Set<string>();
        for (const role of roles) {
            for (const name of getGrantedPermissionNames(role)) permissions.add(name);
        }

        return {
            userId: user.id,
            lastActive: new Date(),
            data: {
                user,
                // A key is a single, already-complete credential; MFA is a
                // property of interactive sign-in and does not apply to it.
                isMfaVerified: true,
                roles: roles.map((role) => mapRoleToSessionSnapshot(role)),
                permissions: Array.from(permissions),
                tenantId,
                isPlatformAccess: false,
                authType: 'api-key',
                accessKeyId: accessKey.id,
            },
        };
    }

    private async checkMfa(context: ExecutionContext, payload: JWTTokenPayload, isOptional: boolean = false): Promise<boolean> {
        // Check if MFA should be skipped
        const skipMfa = this.reflector.getAllAndOverride<boolean>(SKIP_MFA_KEY, [
            context.getHandler(),
            context.getClass(),
        ]);

        // Get MFA status from token
        const isMfaEnabled = payload.isMfaEnabled;
        const isMfaVerified = payload.isMfaVerified;

        // If MFA is enabled and not verified, and route is not marked to skip MFA, require MFA verification
        if (isMfaEnabled && !isMfaVerified && !skipMfa) {
            this.debugLogger.warn('MFA verification required but not verified', 'AuthGuard');
            if (isOptional) {
                return false;
            } else {
                throw new UnauthorizedException({
                    message: 'Multi-factor authentication is required',
                    code: ERROR_CODES.MFA_REQUIRED
                });
            }
        }
        return true;
    }

    /** Live session roles apply to sessions createSessionFromUser shaped, unless switched off. */
    private liveRolesApply(session: any): boolean {
        if (this.authConfigService.getConfig().authorization?.liveSessionRoles === false) return false;
        const data = session?.data;
        if (!session?.id || !session?.userId || !data) return false;
        // Leave custom session payloads alone.
        return Array.isArray(data.roles) || Array.isArray(data.permissions);
    }

    /**
     * `session.data.roles` / `.permissions` are a SIGN-IN-TIME copy. Bring
     * them up to date from the rows sign-in reads.
     *
     * The resolved grants are cached per session in the auth-state cache,
     * together with two version markers (the user's and the role catalog's).
     * Every write that changes access moves a marker, so a cached entry is
     * used only while nothing relevant changed — and with the Redis store the
     * markers are shared, so instance B sees a change made on instance A on its
     * very next request. The entry's TTL is only the backstop for writes the
     * ORM cannot see.
     *
     * A session pinned to a tenant (or to platform access) whose access row
     * is gone or inactive is revoked: `401 SESSION_REVOKED`.
     */
    private async refreshSessionAuthz(session: any, prefetched: GuardPrefetch): Promise<void> {
        const data = session.data;
        const entry = prefetched.sessionAuthz;
        let hasAccess = true;

        if (
            entry &&
            prefetched.userVersion &&
            prefetched.roleVersion &&
            entry.uv === prefetched.userVersion &&
            entry.rv === prefetched.roleVersion
        ) {
            data.roles = entry.roles;
            data.permissions = entry.permissions;
            hasAccess = entry.hasAccess !== false;
        } else {
            try {
                // Markers are read BEFORE the rows, so a change racing this
                // resolve leaves the entry under the old marker and the next
                // request resolves again.
                const versions = await this.nestAuthCache.resolveAuthzVersions(session.userId, {
                    userVersion: prefetched.userVersion,
                    roleVersion: prefetched.roleVersion,
                });
                const authz = await resolveSessionAuthz(session.userId, data.tenantId, data.isPlatformAccess === true);
                data.roles = authz.roles;
                data.permissions = authz.permissions;
                hasAccess = authz.hasAccess !== false;
                await this.nestAuthCache.setSessionAuthz(session.id, {
                    uv: versions.userVersion,
                    rv: versions.roleVersion,
                    roles: authz.roles as any[],
                    permissions: authz.permissions,
                    hasAccess,
                    at: Date.now(),
                });
            } catch (error) {
                // A refresh must never break authentication: keep the sign-in copy.
                this.debugLogger.warn('Live session authz refresh failed - using sign-in copy', 'AuthGuard', {
                    sessionId: session.id,
                    error: (error as Error)?.message,
                });
                return;
            }
        }

        const scoped = !!data.tenantId || data.isPlatformAccess === true;
        if (!hasAccess && scoped) {
            await this.sessionManager.revokeSession(session.id, 'access_revoked');
            throw new UnauthorizedException({
                message: data.isPlatformAccess ? 'Platform access was removed' : 'Membership in this tenant was removed',
                code: ERROR_CODES.SESSION_REVOKED,
                reason: 'access_revoked',
            });
        }
    }

    /**
     * The access token carries the role list from when it was issued. When the
     * session's live roles differ, say so in a response header so a client
     * that reads roles from the token knows to refresh. The session, not the
     * token, is what the guard authorizes against.
     */
    private flagChangedRoles(context: ExecutionContext, payload: JWTTokenPayload, session: any): void {
        try {
            const tokenRoles = Array.isArray((payload as any)?.roles) ? (payload as any).roles : null;
            if (!tokenRoles) return;
            const ids = (list: any[]) => list.map((r) => r?.id ?? r?.name ?? r).filter(Boolean).map(String).sort().join(',');
            if (ids(tokenRoles) !== ids(session.data.roles ?? [])) {
                const res = context.switchToHttp().getResponse<Response>();
                res?.setHeader?.(ROLES_CHANGED_HEADER, '1');
            }
        } catch {
            /* advisory only */
        }
    }

    /**
     * Check authorization (roles, permissions) after successful authentication
     */
    private async checkAuthorization(context: ExecutionContext, request: Request): Promise<void> {
        // Get required permissions and roles from decorators
        const requiredPermissions = this.getRequiredPermissions(context);
        const requiredRoles = this.getRequiredRoles(context);
        const requiredGuard = this.getRequiredGuard(context);

        // If no authorization requirements, allow access
        if (!requiredPermissions.length && !requiredRoles.length) {
            this.debugLogger.debug('No authorization requirements - allowing access', 'AuthGuard');
            return;
        }

        const user = request.user;
        const session = request.session;

        // Check if user exists
        if (!user) {
            this.debugLogger.warn('Authorization check failed - no user', 'AuthGuard');
            throw new ForbiddenException({
                message: 'Access denied: User not authenticated',
                code: ERROR_CODES.UNAUTHORIZED,
            });
        }

        // Prefer session data for authorization checks as it has complete role/permission information
        // Token payload may have partial role data (permissions are removed for security)
        const rolesForAuth = session?.data?.roles || user.userAccesses?.map(access => access.roles).flat() || [];
        const permissionsForAuth = session?.data?.permissions;

        // Check roles if required (also checks guard if specified)
        if (requiredRoles.length > 0) {
            await this.checkRoles(user, rolesForAuth, requiredRoles, requiredGuard);
        }

        // Check permissions if required
        if (requiredPermissions.length > 0) {
            const requireAll = this.getPermissionsRequireAll(context);
            await this.checkPermissions(user, rolesForAuth, permissionsForAuth, requiredPermissions, requireAll);
        }
    }

    /**
     * Get required permissions from decorator
     */
    private getRequiredPermissions(context: ExecutionContext): string[] {
        const permissions = this.reflector.getAllAndOverride<string[] | string>(
            PERMISSIONS_KEY,
            [context.getHandler(), context.getClass()],
        );

        // If no decorator is set, return empty array (no authorization required)
        if (!permissions || permissions === undefined || permissions === null) {
            return [];
        }

        // Normalize to array
        if (typeof permissions === 'string') {
            return permissions.trim() ? [permissions] : [];
        }

        // Filter out empty strings and ensure it's an array
        if (Array.isArray(permissions)) {
            return permissions.filter(p => p && typeof p === 'string' && p.trim().length > 0);
        }

        return [];
    }

    /**
     * Get whether all permissions are required (true) or any one (false) from decorator.
     * Defaults to false for backward compatibility.
     */
    private getPermissionsRequireAll(context: ExecutionContext): boolean {
        const requireAll = this.reflector.getAllAndOverride<boolean>(
            PERMISSIONS_REQUIRE_ALL_KEY,
            [context.getHandler(), context.getClass()],
        );
        return requireAll !== false;
    }

    /**
     * Get required roles from decorator
     */
    private getRequiredRoles(context: ExecutionContext): string[] {
        const roles = this.reflector.getAllAndOverride<string[] | string>(
            ROLES_KEY,
            [context.getHandler(), context.getClass()],
        );

        // If no decorator is set, return empty array (no authorization required)
        if (!roles || roles === undefined || roles === null) {
            return [];
        }

        // Normalize to array
        if (typeof roles === 'string') {
            return roles.trim() ? [roles] : [];
        }

        // Filter out empty strings and ensure it's an array
        if (Array.isArray(roles)) {
            return roles.filter(r => r && typeof r === 'string' && r.trim().length > 0);
        }

        return [];
    }

    /**
     * Get required guard from decorator
     */
    private getRequiredGuard(context: ExecutionContext): string | undefined {
        return this.reflector.getAllAndOverride<string>(
            GUARD_KEY,
            [context.getHandler(), context.getClass()],
        );
    }

    /**
     * Helper to resolve user roles from roles array
     */
    private async resolveUserRoles(user: any, roles: any[]): Promise<string[]> {
        const config = this.authConfigService.getConfig();

        // Apply authorization.resolveRoles hook if configured
        if (config.authorization?.resolveRoles) {
            return await config.authorization.resolveRoles(user);
        }

        // Default behavior
        if (!roles || !Array.isArray(roles)) {
            // Return empty array instead of throwing, let the caller decide
            return [];
        }

        // Get active role names
        return roles
            .filter((role: any) => role?.isActive !== false) // Handle undefined/null as active
            .map((role: any) => role?.name)
            .filter((name: any) => name); // Remove undefined/null names
    }

    /**
     * Check if user has required roles
     * If a guard is specified, first verify the user's guard matches before checking roles
     */
    private async checkRoles(user: JWTTokenPayload, rolesForAuth: any[], requiredRoles: string[], requiredGuard?: string): Promise<void> {
        // If a guard is specified, check if user's guard matches first
        if (requiredGuard) {
            const userGuards = uniq(
                rolesForAuth
                    .filter((role: any) => role?.isActive !== false) // a switched-off role opens no guard
                    .map((role: any) => role?.guard)
                    .filter((guard: any) => guard) // Remove undefined/null guards
            );
            if (userGuards.length === 0 || !userGuards.includes(requiredGuard)) {
                throw new ForbiddenException({
                    message: this.forbiddenMessage(`Access denied: Guard mismatch. Required: ${requiredGuard}, Found: ${userGuards.length > 0 ? userGuards.join(', ') : 'none'}`),
                    code: ERROR_CODES.GUARD_MISMATCH,
                });
            }
        }

        const userRoleNames = await this.resolveUserRoles(user, rolesForAuth);

        if (userRoleNames.length === 0) {
            throw new ForbiddenException({
                message: 'Access denied: No roles assigned',
                code: ERROR_CODES.NO_ROLES_ASSIGNED,
            });
        }

        // Check if user has all required roles
        const hasAllRoles = requiredRoles.every(role => userRoleNames.includes(role));

        if (!hasAllRoles) {
            const missingRoles = requiredRoles.filter(role => !userRoleNames.includes(role));
            throw new ForbiddenException({
                message: this.forbiddenMessage(`Access denied: Missing required roles: ${missingRoles.join(', ')}`),
                code: ERROR_CODES.MISSING_REQUIRED_ROLES,
            });
        }
    }

    /**
     * Check if user has required permissions.
     * @param requireAll - If true, user must have ALL permissions; if false, user must have ANY ONE.
     */
    private async checkPermissions(
        user: any,
        rolesForAuth: any[],
        permissionsForAuth: string[] | undefined,
        requiredPermissions: string[],
        requireAll: boolean = true,
    ): Promise<void> {
        const config = this.authConfigService.getConfig();
        let userPermissions: string[] = [];

        // Apply authorization.resolvePermissions hook if configured
        if (config.authorization?.resolvePermissions) {
            // Resolve roles first as they are needed for the hook
            const roles = await this.resolveUserRoles(user, rolesForAuth);
            userPermissions = await config.authorization.resolvePermissions(user, roles);
        } else {
            // Prefer permissions from session data if available (more reliable)
            if (permissionsForAuth && Array.isArray(permissionsForAuth)) {
                userPermissions = permissionsForAuth;
            } else {
                // Fallback to extracting permissions from roles
                if (!rolesForAuth || !Array.isArray(rolesForAuth) || rolesForAuth.length === 0) {
                    throw new ForbiddenException({
                        message: 'Access denied: No roles assigned for permission check',
                        code: ERROR_CODES.NO_ROLES_ASSIGNED,
                    });
                }

                // Get all permissions from user's roles
                userPermissions = this.getUserPermissions(rolesForAuth);
            }
        }

        const hasRequired = requireAll
            ? requiredPermissions.every((p) => userPermissions.includes(p))
            : requiredPermissions.some((p) => userPermissions.includes(p));

        if (!hasRequired) {
            const missing = requiredPermissions.filter((p) => !userPermissions.includes(p));
            const message = requireAll
                ? `Access denied: Missing required permissions: ${missing.join(', ')}`
                : `Access denied: Requires at least one of: ${requiredPermissions.join(', ')}`;
            throw new ForbiddenException({
                message: this.forbiddenMessage(message),
                code: ERROR_CODES.MISSING_REQUIRED_PERMISSIONS,
            });
        }
    }

    /**
     * Extract all permissions from user's roles
     */
    private getUserPermissions(roles: any[]): string[] {
        const permissions = new Set<string>();

        roles.forEach(role => {
            // Skip inactive roles
            if (role?.isActive === false) return;

            getGrantedPermissionNames(role).forEach((permission) => permissions.add(permission));
        });

        return Array.from(permissions);
    }
}

/** What the contact-verification policy needs from the cached user state. */
function contactSubjectOf(userState: CachedUserState | null | undefined): VerificationSubject | undefined {
    if (!userState) return undefined;
    return {
        email: userState.hasEmail ? 'x' : null,
        phone: userState.hasPhone ? 'x' : null,
        emailVerified: userState.emailVerified === true,
        phoneVerified: userState.phoneVerified === true,
        createdAt: userState.createdAt,
    };
}
