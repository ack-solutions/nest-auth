import {
    Injectable, UnauthorizedException, BadRequestException,
    ConflictException,
    ForbiddenException, InternalServerErrorException
} from '@nestjs/common';
import { Inject, Optional } from '@nestjs/common';
import { NestAuthCacheService } from '../../core/services/nest-auth-cache.service';
import { InjectRepository } from '@nestjs/typeorm';
import { Equal, IsNull, Repository } from 'typeorm';
import { NestAuthUser } from '../../user/entities/user.entity';
import { AccessRoleResolver } from '../../role/utils/access-role-resolver.util';
import {
    EMAIL_AUTH_PROVIDER,
    PHONE_AUTH_PROVIDER,
    ERROR_CODES,
    NestAuthEvents,
    NEST_AUTH_TRUST_DEVICE_KEY,
} from '../../auth.constants';
import { MfaService } from './mfa.service';
import { JwtService } from '../../core/services/jwt.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { SessionManagerService } from '../../session/services/session-manager.service';
import { RequestContext } from '../../request-context/request-context';
import { NestAuthSignupRequestDto } from '../dto/requests/signup.request.dto';
import { AuthResponseDto } from '../dto/responses/auth.response.dto';
import { NestAuthLoginRequestDto } from '../dto/requests/login.request.dto';
import { NestAuthVerify2faRequestDto } from '../dto/requests/verify-2fa.request.dto';
import { NestAuthVerifyRecoveryCodeRequestDto } from '../dto/requests/verify-recovery-code.request.dto';
import { INestAuthUser, ISessionUserData, NestAuthMFAMethodEnum, NestAuthOTPTypeEnum, TenantModeEnum } from '@ackplus/nest-auth-contracts';
import { JWTTokenPayload, SessionDataPayload, SessionPayload } from '../../core/interfaces/token-payload.interface';
import { UserRegisteredEvent } from '../events/user-registered.event';
import { UserCreatedEvent } from '../../user/events/user-created.event';
import { hmacSha256Hex, timingSafeEqualHex } from '../../utils/has-token';
import { parseStoredRefreshHash } from '../../utils/refresh-token-hash.util';
import { UserLoggedInEvent } from '../events/user-logged-in.event';
import { LoginFailedEvent } from '../events/login-failed.event';
import { User2faVerifiedEvent } from '../events/user-2fa-verified.event';
import { MfaRecoveryCodeUsedEvent } from '../events/mfa-recovery-code-used.event';
import { UserRefreshTokenEvent } from '../events/user-refresh-token.event';
import { LoggedOutEvent } from '../events/logged-out.event';
import { LoggedOutAllEvent } from '../events/logged-out-all.event';
import { AuthProviderUser, BaseAuthProvider } from '../../core/providers/base-auth.provider';
import { passwordlessBinding } from '../../core/providers/passwordless-auth.provider';
import { AuthProviderRegistryService } from '../../core/services/auth-provider-registry.service';
import { TenantService } from '../../tenant/services/tenant.service';
import { DebugLoggerService } from '../../core/services/debug-logger.service';
import { AuthConfigService } from '../../core/services/auth-config.service';
import { CookieHelper } from '../../utils/cookie.helper';
import { NestAuthSession } from '../../session/entities/session.entity';
import { AuthTokensResponseDto } from '../dto/responses/auth.response.dto';
import { UserService } from '../../user/services/user.service';
import { NEST_AUTH_TENANT_CONTEXT_SERVICE } from '../../auth.constants';
import { ITenantContextService } from '../../tenant/tenant-context/tenant-context.interface';
import { IAuthModuleOptions } from '../../core/interfaces/auth-module-options.interface';
import { getGrantedPermissionNames, mapRoleToSessionSnapshot } from '../../role/utils/role-mapper.util';
import { normalizedEmail, normalizedPhone } from '../../utils';
import { OtpFlowService } from './otp-flow.service';
import { LogoutService } from './logout.service';
import { SessionTokenService } from './session-token.service';
import { DisposableEmailService } from './disposable-email.service';
import { LoginTenantDiscoveryService, type TenantDiscoveryMatch } from './login-tenant-discovery.service';
import { VerificationService, verificationStateOf } from './verification.service';
import { PasswordlessCodeRequestedEvent } from '../events/passwordless-code-requested.event';
import { chain, omit, pick } from 'lodash';
import { NestAuthRole } from '../../role/entities/role.entity';
import { NestAuthUserAccess } from '../../user/entities/user-access.entity';
import { NestAuthPlatformAccess } from '../../user/entities/platform-access.entity';


@Injectable()
export class AuthService {

    /**
     * Live module options — read lazily, never captured. Under forRootAsync this
     * service is constructed before the async options factory runs setOptions(),
     * so a captured value is the package DEFAULTS (e.g. phoneAuth.enabled: false,
     * which made phone signup/login fail with PROVIDER_NOT_FOUND).
     */
    private get authConfig(): IAuthModuleOptions {
        return this.authConfigService.getConfig();
    }

    constructor(
        @InjectRepository(NestAuthUser)
        private readonly userRepository: Repository<NestAuthUser>,

        private readonly authProviderRegistry: AuthProviderRegistryService,

        private readonly mfaService: MfaService,

        private readonly sessionManager: SessionManagerService,

        private readonly jwtService: JwtService,

        private readonly eventEmitter: EventEmitter2,

        private readonly tenantService: TenantService,

        private readonly debugLogger: DebugLoggerService,

        private readonly authConfigService: AuthConfigService,

        private readonly userService: UserService,

        private readonly otpFlow: OtpFlowService,

        private readonly logoutService: LogoutService,

        private readonly sessionTokenService: SessionTokenService,

        private readonly disposableEmail: DisposableEmailService,

        private readonly tenantDiscovery: LoginTenantDiscoveryService,

        private readonly verificationService: VerificationService,

        @Inject(NEST_AUTH_TENANT_CONTEXT_SERVICE)
        private readonly tenantContext: ITenantContextService,

        @Optional() private readonly nestAuthCache?: NestAuthCacheService,
    ) {
    }

    // Shared user/token/response helpers extracted to SessionTokenService
    // (Phase-2 split, #11). Kept as thin facades — public API unchanged.
    getUserWithRoles(userId: string, relations: string[] = []): Promise<NestAuthUser> {
        return this.sessionTokenService.getUserWithRoles(userId, relations);
    }

    getUserWithAccess(userId: string, tenantId: string, isPlatformAccess = false): Promise<{ user: NestAuthUser, userAccess?: NestAuthUserAccess, platformAccess?: NestAuthPlatformAccess }> {
        return this.sessionTokenService.getUserWithAccess(userId, tenantId, isPlatformAccess);
    }

    async signup(input: NestAuthSignupRequestDto): Promise<AuthResponseDto> {
        this.debugLogger.logFunctionEntry('signup', 'AuthService', { email: input.email, phone: input.phone, hasPassword: !!input.password });

        try {
            this.assertSelfRegistrationOpen();

            // Resolve guard from config if available (Server-side enforcement)
            // Reject sign-ups from blocked/disposable email domains (opt-in).
            await this.disposableEmail.assertAllowed(input.email);

            if (this.authConfig.registrationHooks?.beforeSignup) {
                const req = RequestContext.currentRequest();
                input = await this.authConfig.registrationHooks.beforeSignup(input, { request: req });
            }

            const { email, phone, password, tenantId } = input;

            // Reject tenantId on a single-tenant deployment so misconfigured
            // clients fail loudly instead of silently writing wrong data.
            this.assertTenantIdAllowed(tenantId);

            // Resolve tenant ID
            await this.tenantService.resolveTenantId(tenantId);

            this.debugLogger.logAuthOperation('signup', 'email|phone', undefined, { email, phone, resolvedTenantId: tenantId });

            if (!email && !phone) {
                this.debugLogger.error('Signup failed: Neither email nor phone provided', 'AuthService');
                throw new BadRequestException({
                    message: 'Either email or phone must be provided',
                    code: ERROR_CODES.EMAIL_OR_PHONE_REQUIRED,
                });
            }

            const providersToLink: Array<{ provider: BaseAuthProvider; providerId: string; type: string }> = [];

            if (email && this.authConfig.emailAuth?.enabled !== false) {
                const provider = this.authProviderRegistry.getProvider(EMAIL_AUTH_PROVIDER);
                if (provider) {
                    providersToLink.push({ provider, providerId: email, type: 'email' });
                }
            }

            if (phone && this.authConfig.phoneAuth?.enabled === true) {
                const provider = this.authProviderRegistry.getProvider(PHONE_AUTH_PROVIDER);
                if (provider) {
                    providersToLink.push({ provider, providerId: phone, type: 'phone' });
                }
            }

            if (providersToLink.length === 0) {
                this.debugLogger.error('Provider not found for signup', 'AuthService', { email: !!email, phone: !!phone });
                throw new InternalServerErrorException({
                    message: 'Phone or email authentication is not enabled',
                    code: ERROR_CODES.PROVIDER_NOT_FOUND,
                });
            }

            // Contact-verification policy: refuse an account that could never
            // meet it (e.g. no email under `require: 'email'`), rather than
            // creating one that is blocked for good.
            const signupVerification = verificationStateOf(this.authConfig, {
                email: email ?? null,
                phone: phone ?? null,
                emailVerifiedAt: null,
                phoneVerifiedAt: null,
                createdAt: new Date(),
            } as NestAuthUser);
            if (signupVerification?.required && signupVerification.missing.length) {
                throw new BadRequestException({
                    message: `This sign-up needs ${signupVerification.missing.join(' and ')}.`,
                    code: ERROR_CODES.CONTACT_REQUIRED,
                    missing: signupVerification.missing,
                });
            }

            // Check for existing identities across all providers
            for (const item of providersToLink) {
                const requiredTenantId = this.tenantService.checkRequiredTenant(tenantId);
                const identity = await item.provider.findIdentity(item.providerId, requiredTenantId ? tenantId : undefined);

                if (identity) {
                    this.debugLogger.warn('Identity already exists', 'AuthService', { email: !!email, phone: !!phone, tenantId });
                    if (item.type === 'email') {
                        throw new BadRequestException({
                            message: 'Email already exists in this tenant',
                            code: ERROR_CODES.EMAIL_ALREADY_EXISTS,
                        });
                    }
                    if (item.type === 'phone') {
                        throw new BadRequestException({
                            message: 'Phone number already exists in this tenant',
                            code: ERROR_CODES.PHONE_ALREADY_EXISTS,
                        });
                    }
                }
            }

            this.debugLogger.debug('Creating new user via UserService', 'AuthService', { email: !!email, phone: !!phone, tenantId });

            // Create the user and run the onSignup hook inside ONE transaction so
            // any failure — a DB error or a throwing onSignup hook — rolls the
            // whole thing back. createUser also creates the email/phone identities
            // and default access within this same transaction, so there is no way
            // to end up with a half-created user. The USER_CREATED / REGISTERED
            // events are emitted only AFTER the transaction commits.
            //
            // Note: a hook that needs to do its own DB writes transactionally
            // should use `context.manager` (the same transactional EntityManager)
            // so its work commits or rolls back together with the user.
            const request = RequestContext.currentRequest();
            const user = await this.userService.runInTransaction(async (manager) => {
                const created = await this.userService.createUser({
                    email,
                    phone,
                    emailVerifiedAt: null,
                    phoneVerifiedAt: null,
                    password
                } as any, tenantId, input, manager);

                if (this.authConfig.registrationHooks?.onSignup) {
                    this.debugLogger.debug('Applying registrationHooks.onSignup hook', 'AuthService', { userId: created.id });
                    await this.authConfig.registrationHooks.onSignup(created, input, { request, manager });
                }

                return created;
            });

            this.debugLogger.info('User created successfully', 'AuthService', { userId: user.id, tenantId });

            // User row (+ access + identities) is committed — emit USER_CREATED now
            // (deferred from createUser because signup owned the transaction).
            await this.eventEmitter.emitAsync(
                NestAuthEvents.USER_CREATED,
                new UserCreatedEvent({ user, input, tenantId }),
            );

            const { user: authUser, userAccess } = await this.getUserWithAccess(user.id, tenantId);

            this.debugLogger.debug('Creating session for new user', 'AuthService', { userId: authUser.id });
            const session = await this.sessionManager.createSessionFromUser(authUser, userAccess, { tenantId });
            const tokens = await this.generateTokensFromSession(session);
            const isRequiresMfa = await this.mfaService.isRequiresMfa(authUser.id);
            this.debugLogger.debug('Signup tokens generated', 'AuthService', { userId: authUser.id, isRequiresMfa });

            // Emit registration event
            this.debugLogger.debug('Emitting user registration event', 'AuthService', { userId: authUser.id });
            const provider = providersToLink[0]?.provider;
            await this.eventEmitter.emitAsync(
                NestAuthEvents.REGISTERED,
                new UserRegisteredEvent({
                    user: authUser,
                    userAccess,
                    tenantId,
                    input,
                    provider,
                    session,
                    tokens,
                    isRequiresMfa
                })
            );

            this.debugLogger.logFunctionExit('signup', 'AuthService', { userId: user.id, isRequiresMfa });

            // `registration.verification.sendOnSignup`: the account is committed
            // first, so a delivery failure can't fail or repeat the signup.
            const sent = await this.verificationService.sendOnSignup(authUser, email ? 'email' : 'phone', tenantId);

            // Check if auto-login after signup is disabled
            const autoLoginAfterSignup = this.authConfig.registration?.autoLoginAfterSignup !== false; // default: true

            if (!autoLoginAfterSignup) {
                // Its tokens are not handed out, so the session made above must
                // not stay: it would sit in the person's session list unused.
                await this.sessionManager.revokeSession(session.id, 'logout').catch(() => undefined);
                // Return success message without tokens - user must login separately
                const response: any = {
                    message: 'Account created successfully. Please login.',
                    accessToken: '',
                    refreshToken: '',
                    isRequiresMfa: false,
                };
                const verification = this.verificationService.stateOf(authUser);
                if (verification) {
                    // No session to verify with: hand out a short-lived token for it.
                    if (verification.required && verification.pending.length) {
                        verification.verificationToken = await this.verificationService.issueVerificationToken(authUser.id, { tenantId });
                    }
                    response.verification = { ...verification, ...(sent.length ? { sent } : {}) };
                }
                return response;
            }

            // Build default response with tokens (auto-login enabled)
            const response = await this.generateAuthResponse(authUser, session, tokens, isRequiresMfa, undefined);
            if (response.verification && sent.length) {
                response.verification = { ...response.verification, sent };
            }
            return response;

        } catch (error) {
            this.debugLogger.logError(error, 'signup', { email: input.email, phone: input.phone });
            this.handleError(error, 'signup');
            throw error;
        }
    }

    async login(input: NestAuthLoginRequestDto): Promise<AuthResponseDto> {
        let { credentials, providerName, createUserIfNotExists = false, guard, tenantId } = input;

        const isPlatformAccess = await AccessRoleResolver.isPlatformAccess();

        this.debugLogger.logFunctionEntry('login', 'AuthService', { providerName, createUserIfNotExists, guard, tenantId });

        // Filled in by tenant discovery so a failed attempt's audit event lists
        // every tenant that was checked.
        const audit: { checkedTenantIds?: string[] } = {};

        try {
            // Platform-admin login is tenant-agnostic; nothing to validate.
            if (!isPlatformAccess) {
                this.assertTenantIdAllowed(tenantId);
            }

            // ISOLATED mode + `tenant.discoverOnLogin`: no tenant named, so find it.
            if (!isPlatformAccess && !tenantId && this.tenantDiscovery.options()) {
                return await this.loginWithTenantDiscovery(input, audit);
            }

            let resolvedTenantId: string | null = null;
            if (isPlatformAccess) {
                resolvedTenantId = null;
            } else {
                await this.tenantService.resolveTenantId(tenantId);
                resolvedTenantId = tenantId;
            }

            this.debugLogger.logAuthOperation('login', providerName, undefined, { tenantId, resolvedTenantId, createUserIfNotExists, isPlatformAccess });

            const provider = this.getLoginProvider(input);

            const authProviderUser = await provider.validate(credentials, resolvedTenantId);

            // Resolve the already-linked identity for this validated principal.
            // The lookup key differs by provider family, so we delegate to the
            // provider instead of guessing here: first-party providers
            // (email/phone/passwordless) resolve by our `userId`, while social /
            // external providers (Google, Apple, Facebook, GitHub, jwt, custom
            // SSO) resolve by the external subject (`providerId`) — their
            // `validate().userId` is the OAuth `sub`, not our UUID, and feeding
            // that to the `uuid` userId column 500s on Postgres. See
            // `BaseAuthProvider.findLinkedIdentity` / `SocialAuthProvider`.
            // Scoped to the tenant, so ISOLATED mode can't resolve another
            // tenant's account for the same provider account.
            const identity = await provider.findLinkedIdentity(authProviderUser, resolvedTenantId);

            let user: NestAuthUser | null = identity?.user || null;

            if (!user) {
                if (!createUserIfNotExists) {
                    throw new UnauthorizedException({
                        message: 'Invalid credentials',
                        code: ERROR_CODES.INVALID_CREDENTIALS,
                    });
                }
                // Create new user if not exists and link to provider
                user = await this.handleSocialLogin(provider, authProviderUser!, resolvedTenantId);
            } else {
                // Provider attests this email/phone belongs to the user (e.g. Google's
                // `email_verified` claim, GitHub's verified primary email). Lift the
                // matching `*VerifiedAt` field if it isn't set yet so this becomes a
                // canonical source of "this email/phone is real and reachable".
                user = await this.applyProviderVerification(user, authProviderUser);
            }

            return await this.completeLogin({
                input,
                provider,
                user,
                tenantId: resolvedTenantId,
                isPlatformAccess,
                allowAutoJoin: createUserIfNotExists,
            });
        } catch (error) {
            this.debugLogger.logError(error, 'login', { providerName, createUserIfNotExists });
            // HIPAA §164.312(b) — record failed access attempts. Emitted before
            // handleError so the audit trail captures it even if a custom
            // errorHandler transforms/re-throws.
            await this.emitLoginFailed(input, error, audit.checkedTenantIds);
            this.handleError(error, 'login');
            throw error;
        }
    }

    /**
     * Finish a login started without a tenant that matched several tenants
     * (`tenant.discoverOnLogin`). Redeems the single-use `selectionToken` for
     * the chosen tenant and signs in exactly as a login that named the tenant
     * would: same session, MFA challenge, `mustChangePassword`, hooks, events.
     */
    async selectLoginTenant(dto: { selectionToken: string; tenantId: string; rememberMe?: boolean }): Promise<AuthResponseDto> {
        const auditInput = { providerName: undefined, credentials: {}, tenantId: dto?.tenantId } as any as NestAuthLoginRequestDto;
        try {
            if (!this.tenantDiscovery.options()) {
                throw new BadRequestException({
                    message: 'Signing in without a tenant is not enabled on this deployment.',
                    code: ERROR_CODES.TENANT_SELECTION_INVALID,
                });
            }

            const redeemed = await this.tenantDiscovery.redeemSelectionToken(dto?.selectionToken, dto?.tenantId);
            if (!redeemed) {
                throw new UnauthorizedException({
                    message: 'This sign-in has expired or was already used. Please sign in again.',
                    code: ERROR_CODES.TENANT_SELECTION_INVALID,
                });
            }
            auditInput.providerName = redeemed.providerName;

            const provider = this.authProviderRegistry.getProvider(redeemed.providerName);
            if (!provider) {
                throw new UnauthorizedException({
                    message: 'Invalid authentication providerName or provider is not enabled',
                    code: ERROR_CODES.INVALID_PROVIDER,
                });
            }

            // An account matched by the provider's verified email
            // (`matchSocialByEmail`) gets the provider linked now that it was picked.
            // An account linked to ANOTHER account of this provider since the
            // token was issued is refused, never given a second link.
            if (redeemed.subject) {
                const existing = await provider.findIdentityByUserId(redeemed.user.id);
                if (!existing) {
                    await provider.linkToUser(redeemed.user.id, redeemed.subject, redeemed.subjectMetadata || {});
                } else if (existing.providerId !== redeemed.subject) {
                    throw new UnauthorizedException({
                        message: 'This sign-in has expired or was already used. Please sign in again.',
                        code: ERROR_CODES.TENANT_SELECTION_INVALID,
                    });
                }
            }

            const input = {
                providerName: redeemed.providerName,
                credentials: {},
                tenantId: redeemed.tenantId,
                ...(redeemed.guard ? { guard: redeemed.guard } : {}),
                ...(typeof dto.rememberMe === 'boolean' ? { rememberMe: dto.rememberMe } : {}),
            } as NestAuthLoginRequestDto;

            return await this.completeLogin({
                input,
                provider,
                user: redeemed.user,
                tenantId: redeemed.tenantId,
                isPlatformAccess: false,
                allowAutoJoin: false,
            });
        } catch (error) {
            this.debugLogger.logError(error, 'selectLoginTenant', { tenantId: dto?.tenantId });
            await this.emitLoginFailed(auditInput, error);
            this.handleError(error, 'login');
            throw error;
        }
    }

    /**
     * `tenant.discoverOnLogin`: an ISOLATED-mode login that names no tenant.
     *
     * - Password providers (email / phone): the password is checked against
     *   each tenant account for the identifier, up to `maxTenants`, within this
     *   ONE attempt (one rate-limit hit, one lockout decision).
     * - Social / external providers: the provider token is verified once, then
     *   every tenant account already linked to that provider account matches.
     *
     * One match signs in directly. Several return a selection response holding
     * only the matched tenants. None answers exactly like a wrong password
     * (password providers), or asks for a tenant (social: the provider account
     * isn't linked anywhere yet, so the client falls back to naming the tenant,
     * where first-time linking and sign-up work as before).
     */
    private async loginWithTenantDiscovery(
        input: NestAuthLoginRequestDto,
        audit: { checkedTenantIds?: string[] },
    ): Promise<AuthResponseDto> {
        const provider = this.getLoginProvider(input);

        // `resolveGuard`: the server decides the guard when the body names none
        // (and refuses a body guard that disagrees).
        const guard = await this.tenantDiscovery.resolveGuard(input.guard);
        if (guard) input = { ...input, guard } as NestAuthLoginRequestDto;

        if (!provider.tenantDiscovery) {
            // This provider can't find its tenant (e.g. passwordless codes are
            // issued per tenant): same answer as without the option.
            await this.tenantService.resolveTenantId(undefined);
        }

        let validated: AuthProviderUser | null = null;
        let matches: TenantDiscoveryMatch[];

        if (provider.tenantDiscovery === 'password') {
            const result = await this.tenantDiscovery.discoverByPassword(provider, input.credentials, guard);
            audit.checkedTenantIds = result.checkedTenantIds;
            matches = result.matches;
            if (!matches.length) {
                // `reportInactive`: the password was right, the account is off.
                if (result.inactive.length) this.tenantDiscovery.throwInactive(result.inactive);
                throw new UnauthorizedException({ message: 'Invalid credentials', code: ERROR_CODES.INVALID_CREDENTIALS });
            }
        } else {
            validated = await provider.validate(input.credentials, undefined);
            if (!validated?.userId) {
                throw new UnauthorizedException({ message: 'Invalid credentials', code: ERROR_CODES.INVALID_CREDENTIALS });
            }
            const result = await this.tenantDiscovery.discoverBySubject(provider, validated, guard);
            audit.checkedTenantIds = result.checkedTenantIds;
            matches = result.matches;
            if (!matches.length) {
                if (result.inactive.length) this.tenantDiscovery.throwInactive(result.inactive);
                throw new BadRequestException({
                    message: 'This sign-in is not linked to an account in any tenant yet. Choose your tenant to continue.',
                    code: ERROR_CODES.TENANT_ID_REQUIRED,
                });
            }
        }

        if (matches.length === 1) {
            const [{ user: matchedUser, tenant, via }] = matches;
            if (via === 'email' && validated) {
                // Matched by the provider's verified email: link the provider
                // to this account (never creates one).
                await provider.linkToUser(matchedUser.id, validated.userId, validated.metadata || {});
            }
            const user = validated ? await this.applyProviderVerification(matchedUser, validated) : matchedUser;
            return this.completeLogin({
                // Hooks and events see the tenant the login resolved to.
                input: { ...input, tenantId: tenant.id } as NestAuthLoginRequestDto,
                provider,
                user,
                tenantId: tenant.id,
                isPlatformAccess: false,
                allowAutoJoin: false,
            });
        }

        const linkOnPick = validated && matches.some((m) => m.via === 'email');
        const { selectionToken, expiresAt } = await this.tenantDiscovery.issueSelectionToken(matches, {
            p: provider.providerName,
            ...(guard ? { g: guard } : {}),
            ...(linkOnPick ? { s: validated!.userId, m: validated!.metadata || {} } : {}),
        });

        return {
            requiresTenantSelection: true,
            tenants: await this.tenantDiscovery.describe(matches.map((m) => m.tenant)),
            selectionToken,
            expiresAt: expiresAt.toISOString(),
        } as any as AuthResponseDto;
    }

    /** Look up the login's provider and check its required credential fields. */
    private getLoginProvider(input: NestAuthLoginRequestDto): BaseAuthProvider {
        const provider = this.authProviderRegistry.getProvider(input.providerName);

        if (!provider) {
            throw new UnauthorizedException({
                message: 'Invalid authentication providerName or provider is not enabled',
                code: ERROR_CODES.INVALID_PROVIDER,
            });
        }

        const requiredFields = provider.getRequiredFields();
        const credentials: any = input.credentials ?? {};

        if (!requiredFields.every(field => credentials[field])) {
            throw new BadRequestException({
                message: `Missing ${requiredFields.join(', ')} required fields`,
                code: ERROR_CODES.MISSING_REQUIRED_FIELDS,
            });
        }
        return provider;
    }

    /**
     * Everything after the account is known: active check, `onLogin` hook,
     * tenant membership, guard, MFA, session, tokens and the LOGGED_IN event.
     * Shared by a normal login, a discovered single-tenant login and a
     * tenant selection, so all three behave the same.
     */
    private async completeLogin(args: {
        input: NestAuthLoginRequestDto;
        provider: BaseAuthProvider;
        user: NestAuthUser;
        tenantId: string | null;
        isPlatformAccess: boolean;
        allowAutoJoin: boolean;
        /** Extra fields for the new session's data (e.g. the passkey it was created with). */
        sessionData?: Record<string, unknown>;
    }): Promise<AuthResponseDto> {
        const { input, provider, tenantId: resolvedTenantId, isPlatformAccess, allowAutoJoin } = args;
        const { guard, tenantId } = input;
        let user = args.user;

        if (user.isActive === false) {
            throw new UnauthorizedException({
                message: 'Your account is suspended, please contact support',
                code: ERROR_CODES.ACCOUNT_INACTIVE,
            });
        }

        const { user: authUser, userAccess, platformAccess } = await this.getUserWithAccess(user.id, resolvedTenantId, isPlatformAccess);
        // Apply onLogin hook if configured - BEFORE session creation
        // This allows role sync to be reflected in the session
        if (this.authConfig.loginHooks?.onLogin) {
            this.debugLogger.debug('Applying loginHooks.onLogin hook', 'AuthService', { userId: authUser.id });
            const request = RequestContext.currentRequest();
            await this.authConfig.loginHooks.onLogin(authUser, input, { userAccess, platformAccess, request, provider });
        }


        if (isPlatformAccess) {
            if (authUser && !platformAccess) {
                throw new ForbiddenException({
                    message: 'Only platform admins can login',
                    code: ERROR_CODES.ACCESS_DENIED,
                });
            }
        } else {
            await this.ensureTenantAccess(authUser, resolvedTenantId, allowAutoJoin);
        }


        let isRequiresMfa = false;
        let isTrusted = false;

        if (!provider.skipMfa) {
            isRequiresMfa = await this.mfaService.isRequiresMfa(authUser.id);
        } else {
            // A way in that skips the second step (social, passwordless) skips
            // the app-wide `mfa.required`, never the person's OWN switch: the
            // guard holds their session either way, so the answer must say so
            // (it said "no second step" and every request was then refused).
            isRequiresMfa = await this.mfaService.isMfaEnabled(authUser.id);
        }

        if (guard && (platformAccess || userAccess)) {
            let guardRoles: NestAuthRole[] = [];
            if (isPlatformAccess) {
                guardRoles = platformAccess?.roles ?? [];
            } else {
                guardRoles = userAccess?.roles ?? [];
            }

            const isExistsGuard = guardRoles.some(r => r.isActive !== false && r.guard === guard);
            if (!isExistsGuard) {
                throw new UnauthorizedException({
                    message: 'Invalid credentials',
                    code: ERROR_CODES.INVALID_CREDENTIALS,
                });
            }
        }

        let session = await this.sessionManager.createSessionFromUser(authUser, userAccess, {
            tenantId: resolvedTenantId,
            platformAccess: platformAccess,
            isPlatformAccess: isPlatformAccess ?? false
        });

        if (args.sessionData && Object.keys(args.sessionData).length) {
            session = await this.sessionManager.updateSession(session.id, {
                data: { ...session.data, ...args.sessionData },
            });
        }

        // A passkey the device verified has already marked the session complete.
        if (isRequiresMfa && session.data?.isMfaVerified === true) {
            isRequiresMfa = false;
        }

        if (isRequiresMfa) {
            isTrusted = await this.checkTrustedDevice(user);

            if (isTrusted) {
                isRequiresMfa = false;
            }

            // The session is held until the second step is passed. Someone with
            // no way to pass it (`mfa.required`, TOTP only, no device yet) is
            // not held: they could never get in to set one up.
            const canChallenge = isTrusted || (await this.mfaService.getEnabledMethods(authUser.id)).length > 0;
            // ...and the answer must not send them to a code screen with no
            // method on it. (Someone whose OWN switch is on stays held.)
            if (!canChallenge && !authUser.isMfaEnabled) {
                isRequiresMfa = false;
            }

            session = await this.sessionManager.updateSession(session.id, {
                data: { ...session.data, isMfaEnabled: canChallenge, isMfaVerified: isTrusted }
            });
        }

        const tokens = await this.generateTokensFromSession(session);

        // Emit login event
        await this.eventEmitter.emitAsync(
            NestAuthEvents.LOGGED_IN,
            new UserLoggedInEvent({
                user: authUser,
                userAccess,
                platformAccess,
                tenantId,
                input,
                provider,
                session,
                tokens,
                isRequiresMfa
            })
        );

        return this.generateAuthResponse(authUser, session, tokens, isRequiresMfa);
    }

    /**
     * Sign in the member who just accepted an invite (`InviteService`). The same
     * path as any login: active check, `onLogin` hook, tenant membership, MFA,
     * session, tokens and `LOGGED_IN`. An account that has MFA on still gets its
     * challenge.
     */
    async signInAcceptedInvite(user: NestAuthUser, tenantId: string | null): Promise<AuthResponseDto> {
        const provider = (this.authProviderRegistry.getProvider(user.email ? 'email' : 'phone')
            ?? this.authProviderRegistry.getProvider('email')
            ?? this.authProviderRegistry.getProvider('phone')
            ?? this.authProviderRegistry.getProvider('passwordless')
            // No password or OTP method is on (e.g. social-only): still a normal login.
            ?? ({ providerName: 'invite', skipMfa: false } as unknown as BaseAuthProvider));
        const input = { providerName: 'invite', credentials: {}, tenantId: tenantId ?? undefined } as any as NestAuthLoginRequestDto;
        return this.completeLogin({ input, provider, user, tenantId, isPlatformAccess: false, allowAutoJoin: false });
    }

    /**
     * Sign in with a verified passkey (`PasskeyService`). The normal login path.
     * When the device checked the user (`userVerified`), the passkey is itself a
     * second factor, so no further MFA challenge follows; otherwise MFA applies.
     * The session remembers the passkey, so removing it can end that session.
     */
    async signInWithPasskey(user: NestAuthUser, tenantId: string | null, opts: { userVerified: boolean; passkeyId: string }): Promise<AuthResponseDto> {
        const provider = { providerName: 'passkey', skipMfa: opts.userVerified } as unknown as BaseAuthProvider;
        const input = { providerName: 'passkey', credentials: {}, tenantId: tenantId ?? undefined } as any as NestAuthLoginRequestDto;
        return this.completeLogin({
            input, provider, user, tenantId, isPlatformAccess: false, allowAutoJoin: false,
            // A passkey the device verified is both factors: the session is
            // MFA-complete, so the guard doesn't hold it as MFA-pending.
            sessionData: { passkeyId: opts.passkeyId, ...(opts.userVerified ? { isMfaVerified: true } : {}) },
        });
    }

    /** Record a failed passkey sign-in on `LOGIN_FAILED` (audit kind `login_failed`). */
    async reportPasskeyLoginFailed(error: any, tenantId?: string | null): Promise<void> {
        await this.emitLoginFailed({ providerName: 'passkey', credentials: {}, tenantId: tenantId ?? undefined } as any as NestAuthLoginRequestDto, error);
    }

    /**
     * Refuse when people may not make an account by themselves: every
     * self-service way in (signup, a first passwordless or social sign-in) asks
     * here. Invitations do not: an invite is how an account is made when these
     * are closed.
     *
     * - `registration.enabled: false`        → `403 REGISTRATION_DISABLED`
     * - `registration.requireInvitation: true` → `403 INVITATION_REQUIRED`
     */
    private isSelfRegistrationOpen(): boolean {
        const registration = this.authConfigService.getConfig().registration;
        return registration?.enabled !== false && registration?.requireInvitation !== true;
    }

    private assertSelfRegistrationOpen(): void {
        const registration = this.authConfigService.getConfig().registration;
        if (registration?.enabled === false) {
            throw new ForbiddenException({
                message: 'Registration is disabled',
                code: ERROR_CODES.REGISTRATION_DISABLED,
            });
        }
        if (registration?.requireInvitation === true) {
            throw new ForbiddenException({
                message: 'An invitation is needed to create an account.',
                code: ERROR_CODES.INVITATION_REQUIRED,
            });
        }
    }

    /** Best-effort emit of LOGIN_FAILED for the audit trail / lockout monitoring. */
    private async emitLoginFailed(input: NestAuthLoginRequestDto, error: any, checkedTenantIds?: string[]): Promise<void> {
        try {
            const creds: any = input?.credentials ?? {};
            const identifier = creds.email ?? creds.phone ?? creds.identifier ?? undefined;
            const req: any = RequestContext.currentRequest?.();
            const resp = error?.getResponse?.();
            // Prefer an explicit error code; otherwise derive a stable code from
            // the HTTP status so the audit trail always has a non-empty reason
            // (some providers throw string-message exceptions without a `code`).
            const status = error?.getStatus?.();
            const reasonCode =
                (typeof resp === 'object' && resp?.code) ||
                error?.code ||
                (status ? `HTTP_${status}` : 'LOGIN_FAILED');
            await this.eventEmitter.emitAsync(
                NestAuthEvents.LOGIN_FAILED,
                new LoginFailedEvent({
                    identifier,
                    providerName: input?.providerName,
                    reasonCode,
                    reason: error?.message,
                    ip: req?.ip ?? req?.headers?.['x-forwarded-for'],
                    userAgent: req?.headers?.['user-agent'],
                    tenantId: input?.tenantId ?? null,
                    ...(checkedTenantIds ? { checkedTenantIds } : {}),
                    at: new Date(),
                }),
            );
        } catch {
            // Never let audit emission mask the original auth error.
        }
    }


    private async resolveOrCreateUserForSend(input: {
        channel: 'email' | 'sms';
        identifier: string;
        tenantId?: string;
    }): Promise<NestAuthUser | null> {

        const passwordlessConfig = this.authConfigService.getConfig().passwordless;

        const { channel, tenantId } = input;
        const raw = input.identifier?.trim();
        if (!raw) {
            throw new BadRequestException({
                message: 'Identifier is required',
                code: ERROR_CODES.MISSING_REQUIRED_FIELD,
            });
        }


        if (channel === 'email') {
            const emailNorm = normalizedEmail(raw);
            if (!emailNorm) {
                throw new BadRequestException({
                    message: 'A valid email is required',
                    code: ERROR_CODES.MISSING_REQUIRED_FIELD,
                });
            }
            const provider = this.authProviderRegistry.getProvider(EMAIL_AUTH_PROVIDER);
            if (!provider) {
                throw new BadRequestException({
                    message: 'Email authentication is not enabled',
                    code: ERROR_CODES.PROVIDER_NOT_FOUND,
                });
            }
            const identity = await provider.findIdentity(emailNorm, tenantId);
            if (identity?.user) {
                return identity.user;
            }
            if (!passwordlessConfig.allowSignUp) {
                return null;
            }
            // Signing up is closed: answer as for any address we do not know.
            // Throwing here told a caller which addresses have an account.
            if (!this.isSelfRegistrationOpen()) {
                return null;
            }
            return this.userService.createUser(
                { email: emailNorm },
                tenantId ?? undefined,
                { source: 'passwordless', channel: 'email' },
            );
        } else {
            const phoneNorm = normalizedPhone(raw);

            if (!phoneNorm) {
                throw new BadRequestException({
                    message: 'Phone is required',
                    code: ERROR_CODES.MISSING_REQUIRED_FIELD,
                });
            }
            const provider = this.authProviderRegistry.getProvider(PHONE_AUTH_PROVIDER);
            if (!provider) {
                throw new BadRequestException({
                    message: 'Phone authentication is not enabled',
                    code: ERROR_CODES.PROVIDER_NOT_FOUND,
                });
            }
            const identity = await provider.findIdentity(phoneNorm, tenantId);
            if (identity?.user) {
                return identity.user;
            }
            if (!passwordlessConfig.allowSignUp) {
                return null;
            }
            // Signing up is closed: answer as for any address we do not know.
            // Throwing here told a caller which addresses have an account.
            if (!this.isSelfRegistrationOpen()) {
                return null;
            }
            return this.userService.createUser(
                { phone: phoneNorm },
                tenantId ?? undefined,
                { source: 'passwordless', channel: 'sms' },
            );
        }
    }

    async passwordlessSend(input: {
        identifier: string;
        channel: 'email' | 'sms';
        tenantId?: string;
    }): Promise<{ message: string }> {
        const passwordlessConfig = this.authConfigService.getConfig().passwordless;
        if (!passwordlessConfig.enabled) {
            throw new ForbiddenException({
                message: 'Passwordless login is disabled',
                code: ERROR_CODES.PASSWORDLESS_DISABLED,
            });
        }
        this.debugLogger.logFunctionEntry('sendCode', 'AuthService', { channel: input.channel });

        try {
            await this.tenantService.resolveTenantId(input.tenantId);

            const user = await this.resolveOrCreateUserForSend(input);
            if (!user) {
                return { message: 'If an account exists, a login code has been sent' };
            }

            const { entity: otpEntity, plainCode: code } = await this.otpFlow.createOtp({
                userId: user.id,
                type: NestAuthOTPTypeEnum.PASSWORDLESS_LOGIN,
                replaceExisting: true,
                // Bound to where it is sent, so it only proves that contact.
                bindTo: passwordlessBinding(input.channel, input.identifier),
            });

            await this.eventEmitter.emitAsync(
                NestAuthEvents.PASSWORDLESS_CODE_REQUESTED,
                new PasswordlessCodeRequestedEvent({
                    user,
                    tenantId: input.tenantId,
                    channel: input.channel,
                    otp: otpEntity,
                    code,
                }),
            );

            this.debugLogger.logFunctionExit('sendCode', 'AuthService', { userId: user.id });
            return { message: 'If an account exists, a login code has been sent' };
        } catch (error) {
            this.debugLogger.logError(error, 'sendCode');
            throw error;
        }
    }

    async verify2fa(input: NestAuthVerify2faRequestDto) {
        this.debugLogger.logFunctionEntry('verify2fa', 'AuthService', { method: input.method });
        try {
            let user = await RequestContext.currentUser();
            const session = RequestContext.currentSession();

            if (!session?.id) {
                throw new UnauthorizedException({
                    message: 'Session not found',
                    code: ERROR_CODES.SESSION_NOT_FOUND,
                });
            }

            this.debugLogger.debug('Verifying MFA code', 'AuthService', { userId: session.userId, method: input.method });
            const isValid = await this.mfaService.verifyMfa(session.userId, input.otp, input.method!);
            if (!isValid) {
                throw new UnauthorizedException({
                    message: 'Invalid MFA code',
                    code: ERROR_CODES.MFA_CODE_INVALID,
                });
            }

            const payload = await this.sessionManager.updateSession(session.id!, {
                data: {
                    ...session.data!,
                    isMfaVerified: true,
                }
            });
            const tokens = await this.generateTokensFromSession(payload);

            let trustToken: string | undefined;
            if (input.trustDevice) {
                const req = RequestContext.currentRequest();
                if (req) {
                    const userAgent = (req.headers['user-agent'] || '') as string;
                    const ip = (req.ip || req.socket.remoteAddress || '') as string;
                    trustToken = await this.mfaService.createTrustedDevice(session.userId!, userAgent, ip);
                }
            }

            if (!user) {
                return null
            }

            // A correct email / SMS code also proved that contact (MfaService
            // stamps it): reflect it here so this response's `verification`
            // state is current, not the one loaded before the code was checked.
            if (input.method === NestAuthMFAMethodEnum.EMAIL && !user.emailVerifiedAt) {
                user.emailVerifiedAt = new Date();
            } else if (input.method === NestAuthMFAMethodEnum.SMS && !user.phoneVerifiedAt) {
                user.phoneVerifiedAt = new Date();
            }

            // Emit 2FA verified event
            this.debugLogger.debug('Emitting 2FA verified event', 'AuthService', { userId: user.id });
            await this.eventEmitter.emitAsync(
                NestAuthEvents.TWO_FACTOR_VERIFIED,
                new User2faVerifiedEvent({
                    user,
                    tenantId: payload.data?.tenantId ?? (user as any)?.tenantId,
                    input,
                    session: payload,
                    tokens
                })
            );

            this.debugLogger.logFunctionExit('verify2fa', 'AuthService', { userId: user.id });

            return this.generateAuthResponse(user, payload, tokens, false, trustToken);

        } catch (error) {
            this.debugLogger.logError(error, 'verify2fa', { method: input.method });
            this.handleError(error, 'mfa');
            throw error;
        }
    }

    /**
     * Complete a sign-in by redeeming a single-use MFA recovery (backup) code.
     * The recovery code IS a valid second factor, so this issues a full MFA-
     * verified session — exactly like {@link verify2fa} — and, crucially, LEAVES
     * `isMfaEnabled` and the enrolled factors untouched (unlike `reset-totp`,
     * which deletes them). The now-verified session can re-enrol a fresh
     * authenticator via `setup-totp` inline, without a second sign-in.
     */
    async verifyRecoveryCode(input: NestAuthVerifyRecoveryCodeRequestDto) {
        this.debugLogger.logFunctionEntry('verifyRecoveryCode', 'AuthService', {});
        try {
            const user = await RequestContext.currentUser();
            const session = RequestContext.currentSession();

            if (!session?.id) {
                throw new UnauthorizedException({
                    message: 'Session not found',
                    code: ERROR_CODES.SESSION_NOT_FOUND,
                });
            }

            // A recovery code is only meaningful while MFA is enabled for the user.
            const mfaEnabled = await this.mfaService.isRequiresMfa(session.userId!);
            if (!mfaEnabled) {
                throw new UnauthorizedException({
                    message: 'MFA is not enabled',
                    code: ERROR_CODES.MFA_NOT_ENABLED,
                });
            }

            const ok = await this.mfaService.verifyAndConsumeRecoveryCode(session.userId!, input.code);
            if (!ok) {
                throw new UnauthorizedException({
                    message: 'Invalid recovery code',
                    code: ERROR_CODES.MFA_RECOVERY_CODE_INVALID,
                });
            }

            // Recovery code proved the second factor → mark the session MFA-verified.
            const payload = await this.sessionManager.updateSession(session.id!, {
                data: {
                    ...session.data!,
                    isMfaVerified: true,
                },
            });
            const tokens = await this.generateTokensFromSession(payload);

            let trustToken: string | undefined;
            if (input.trustDevice) {
                const req = RequestContext.currentRequest();
                if (req) {
                    const userAgent = (req.headers['user-agent'] || '') as string;
                    const ip = (req.ip || req.socket.remoteAddress || '') as string;
                    trustToken = await this.mfaService.createTrustedDevice(session.userId!, userAgent, ip);
                }
            }

            if (!user) {
                return null;
            }

            await this.eventEmitter.emitAsync(
                NestAuthEvents.MFA_RECOVERY_CODE_USED,
                new MfaRecoveryCodeUsedEvent({
                    user,
                    tenantId: payload.data?.tenantId ?? null,
                    session: payload,
                    tokens,
                }),
            );

            this.debugLogger.logFunctionExit('verifyRecoveryCode', 'AuthService', { userId: user.id });
            return this.generateAuthResponse(user, payload, tokens, false, trustToken);

        } catch (error) {
            this.debugLogger.logError(error, 'verifyRecoveryCode', {});
            this.handleError(error, 'mfa');
            throw error;
        }
    }



    async switchTenant(tenantId?: string | null): Promise<AuthResponseDto> {
        const session = RequestContext.currentSession();
        if (!session?.id) {
            throw new UnauthorizedException({
                message: 'Session not found',
                code: ERROR_CODES.SESSION_NOT_FOUND,
            });
        }

        // Guard 1: refuse on single-tenant deployments — silently switching
        // (the previous behaviour) misled clients into thinking the call worked.
        if (!this.authConfig.tenant?.enabled) {
            throw new BadRequestException({
                message: 'Multi-tenancy is disabled on this deployment.',
                code: ERROR_CODES.TENANT_SWITCHING_DISABLED,
            });
        }

        // Guard 2: in ISOLATED mode each tenant has its own user identity, so
        // mid-session tenant switching is semantically wrong — the user should
        // sign in to the target tenant directly.
        const tenantMode = this.authConfig.tenant?.mode ?? TenantModeEnum.ISOLATED;
        if (tenantMode === TenantModeEnum.ISOLATED) {
            throw new BadRequestException({
                message: 'Tenant switching is not supported in isolated mode. Sign in to the target tenant directly.',
                code: ERROR_CODES.TENANT_SWITCHING_NOT_SUPPORTED,
            });
        }

        const resolvedTenantId = await this.tenantService.resolveTenantId(tenantId || null);
        const { user, userAccess } = await this.getUserWithAccess(session.userId!, resolvedTenantId);
        if (!user) {
            throw new UnauthorizedException({
                message: 'User not found',
                code: ERROR_CODES.USER_NOT_FOUND,
            });
        }

        // Guard 3: confirm the caller actually has access to the target tenant
        // before binding the session to it.
        if (resolvedTenantId && !userAccess) {
            const platformAccess = await NestAuthPlatformAccess.findOne({
                where: { userId: user.id, isActive: true },
            });
            if (!platformAccess) {
                throw new ForbiddenException({
                    message: 'You do not have access to that tenant.',
                    code: ERROR_CODES.NOT_A_MEMBER_OF_TENANT,
                });
            }
        }

        await this.ensureTenantAccess(user, resolvedTenantId, false);

        const rolesWithPermissions = userAccess?.roles ?? [];

        const permissions = chain(rolesWithPermissions)
            .map((role) => getGrantedPermissionNames(role))
            .flatten()
            .uniq()
            .value();
        const roles = rolesWithPermissions?.map((role) => mapRoleToSessionSnapshot(role));

        const updatedSession = await this.sessionManager.updateSession(session.id!, {
            data: {
                ...(session.data || {}),
                user,
                roles,
                permissions,
                tenantId: resolvedTenantId || undefined,
            }
        });

        const tokens = await this.generateTokensFromSession(updatedSession);
        return this.generateAuthResponse(user, updatedSession, tokens, false);
    }

    async getSessionUserData(): Promise<ISessionUserData<any>> {
        const session = RequestContext.currentSession();
        const tenantId = RequestContext.currentTenantId();

        const isPlatformAccess = await AccessRoleResolver.isPlatformAccess();
        const { user, userAccess, platformAccess } = await this.getUserWithAccess(session.userId!, tenantId, isPlatformAccess);

        let rolesWithPermissions = []
        if(isPlatformAccess) {
            rolesWithPermissions = platformAccess?.roles ?? [];
        } else {
            rolesWithPermissions = userAccess?.roles ?? [];
        }
        const permissions = chain(rolesWithPermissions)
            .map((role) => getGrantedPermissionNames(role))
            .flatten()
            .uniq()
            .value();

        const userRoles = rolesWithPermissions.map((role) => pick(role, ['id', 'name', 'guard']));

        const config = this.authConfigService.getConfig();

        let serializedUser = {};
        if (config.user?.getSessionUserData) {
            serializedUser = await config.user.getSessionUserData(user);
        } 
        
        const verification = verificationStateOf(config, user);
        return {
            ...pick(user, ['id', 'email', 'phone', 'emailVerifiedAt', 'phoneVerifiedAt','isMfaEnabled', 'metadata', 'mustChangePassword', 'passwordChangedAt']),
            ...(serializedUser || {}),
            roles: userRoles,
            permissions,
            ...(verification ? { verification } : {}),
        };
    }

    async send2faCode(userId: string, method: NestAuthMFAMethodEnum) {
        const user = await this.userRepository.findOne({ where: { id: userId } });

        if (!user) {
            throw new UnauthorizedException({
                message: 'User not found',
                code: ERROR_CODES.USER_NOT_FOUND,
            });
        }

        await this.mfaService.sendMfaCode(user.id, method);

        return true;
    }

    private async handleSocialLogin(
        provider: BaseAuthProvider,
        providerUser: AuthProviderUser,
        tenantId?: string | null,
    ): Promise<NestAuthUser> {

        // Check if identity exists
        let identity = await provider.findIdentity(providerUser.userId, tenantId);

        if (identity) {
            return identity.user;
        }

        const linkUserWith = provider.linkUserWith();
        const linkUserValue = providerUser?.[linkUserWith] || providerUser.userId;

        // Tenant-scope the lookup so a social login in one tenant can't resolve or
        // link a user owned by another tenant (matches findIdentity's scoping).
        const scopedWhere = {
            [linkUserWith]: linkUserValue,
            ...(tenantId ? { userAccesses: { tenantId: Equal(tenantId) } } : {}),
        };

        let user = await this.userRepository.findOne({ where: scopedWhere });

        if (user) {
            // Account-linking guard: attaching a NEW social identity to an EXISTING
            // account by email is an account-takeover vector unless the provider
            // actually verified the email — otherwise anyone who can make a provider
            // assert someone else's unverified address inherits their account.
            const config = this.authConfigService.getConfig();
            const requireVerifiedForLinking = config.social?.requireVerifiedEmailForLinking !== false;
            if (linkUserWith === 'email' && requireVerifiedForLinking && providerUser.emailVerified !== true) {
                throw new UnauthorizedException({
                    message:
                        'An account already exists for this email. Sign in with your existing method, ' +
                        'then link this provider from your account settings.',
                    code: ERROR_CODES.SOCIAL_EMAIL_NOT_VERIFIED,
                });
            }
        } else {
            // A first sign-in with a provider makes an account, which is signing
            // up. It follows the same switch as every other way to sign up: it
            // used to ignore `registration.enabled: false`, so a closed app with
            // Google configured still let anyone make an account.
            this.assertSelfRegistrationOpen();

            // Brand-new account. Only mark the contact verified when the provider
            // actually proved it — do NOT blanket-stamp emailVerifiedAt.
            const createData: Record<string, any> = {
                [linkUserWith]: linkUserValue,
                metadata: providerUser.metadata || {},
            };
            if (linkUserWith === 'email') {
                createData.emailVerifiedAt = providerUser.emailVerified === true ? new Date() : null;
            } else if (linkUserWith === 'phone') {
                createData.phoneVerifiedAt = providerUser.phoneVerified === true ? new Date() : null;
            }

            // Create new user via UserService to ensure hooks and events are triggered
            try {
                const meta = providerUser.metadata ?? {};
                user = await this.userService.createUser(
                    createData as any,
                    tenantId,
                    {
                        [linkUserWith]: linkUserValue,
                        // Prefer the frontend-supplied firstName/lastName (needed for
                        // Apple, which only returns the name on first sign-in); fall
                        // back to splitting a full `name` from the provider token.
                        firstName: meta.firstName ?? (meta.name ?? '').split(' ')[0],
                        lastName: meta.lastName ?? (meta.name ?? '').split(' ').slice(1).join(' '),
                        // Explicit avatarUrl wins; Google exposes `picture` as a fallback.
                        avatarUrl: meta.avatarUrl ?? meta.picture,
                        ...providerUser,
                        provider: provider.providerName,
                        description: 'Social login auto-creation'
                    }
                );
            } catch (error) {
                // Handle race condition: user might have been created by another process
                if (error instanceof ConflictException || error.status === 409) {
                    user = await this.userRepository.findOne({ where: scopedWhere });
                    if (!user) {
                        // If still not found, rethrow
                        throw error;
                    }
                } else {
                    throw error;
                }
            }
        }

        await provider.linkToUser(user.id, providerUser.userId, providerUser.metadata || {});

        return user;
    }

    async refreshToken(refreshToken: string) {
        this.debugLogger.logFunctionEntry('refreshToken', 'AuthService', { hasRefreshToken: !!refreshToken });

        try {
            if (!refreshToken) {
                this.debugLogger.error('No refresh token provided', 'AuthService');
                throw new UnauthorizedException({
                    message: 'No refresh token provided',
                    code: ERROR_CODES.REFRESH_TOKEN_INVALID,
                });
            }

            const isPlatformAccess = await AccessRoleResolver.isPlatformAccess();

            this.debugLogger.debug('Verifying refresh token', 'AuthService');
            let payload: JWTTokenPayload;
            try {
                payload = await this.jwtService.verifyToken(refreshToken);
            } catch (error) {
                this.debugLogger.warn('Invalid or expired refresh token', 'AuthService');
                throw new UnauthorizedException({
                    message: 'Invalid or expired refresh token',
                    code: ERROR_CODES.REFRESH_TOKEN_EXPIRED,
                });
            }

            if (!payload.sessionId) {
                throw new UnauthorizedException({
                    message: 'Invalid refresh token payload',
                    code: ERROR_CODES.REFRESH_TOKEN_INVALID,
                });
            }

            const session = await this.sessionManager.getSession(payload.sessionId);
            if (!session) {
                throw new UnauthorizedException({
                    message: 'Invalid refresh token',
                    code: ERROR_CODES.REFRESH_TOKEN_INVALID,
                });
            }

            // Rotation / reuse detection: the session stores a hash of the
            // CURRENT refresh token. A token that doesn't match has already been
            // rotated (replayed) and is rejected. Legacy sessions created before
            // rotation have an empty hash — we skip the check and this refresh
            // populates it going forward.
            //
            // With `refreshTokenReuse.graceSeconds`, the token the last rotation
            // replaced is also accepted ONCE within that window: a client whose
            // refresh reply was lost (dropped signal, timeout, cut connection)
            // still holds it and retries. That retry rotates again without
            // recording a previous hash, so neither the retried token nor the
            // pair whose reply was lost can be used after it.
            const storedRefreshHash = parseStoredRefreshHash((session as any).refreshToken as string | undefined);
            const graceSeconds = this.refreshTokenGraceSeconds();
            /** Recorded by this rotation as the replaced token, when grace is on. */
            let previousRefreshHash: string | undefined;
            let graceUsed = false;
            if (storedRefreshHash) {
                const secret = this.authConfig.session?.jwt?.secret ?? '';
                const presentedHash = hmacSha256Hex(secret, refreshToken);
                if (timingSafeEqualHex(storedRefreshHash.current, presentedHash)) {
                    if (graceSeconds > 0) previousRefreshHash = storedRefreshHash.current;
                } else if (
                    graceSeconds > 0 &&
                    storedRefreshHash.previous &&
                    storedRefreshHash.rotatedAt !== undefined &&
                    Date.now() - storedRefreshHash.rotatedAt < graceSeconds * 1000 &&
                    timingSafeEqualHex(storedRefreshHash.previous, presentedHash)
                ) {
                    graceUsed = true;
                } else {
                    // REUSE DETECTED: an already-rotated refresh token is being
                    // replayed — a strong theft signal. We can't tell the attacker
                    // from the victim, so by default we revoke the whole session
                    // (kill the token family): this ejects a thief holding a stolen
                    // token, at the cost of the legitimate user re-authenticating.
                    // Only that one session is revoked (other devices are untouched).
                    const revoke = this.authConfig.session?.refreshTokenReuse?.revokeSession !== false;
                    if (revoke) {
                        await this.sessionManager.revokeSession(session.id, 'security');
                    }
                    // Emit for alerting/audit; never let a listener break the flow.
                    await this.eventEmitter
                        .emitAsync(NestAuthEvents.REFRESH_TOKEN_REUSE_DETECTED, {
                            sessionId: session.id,
                            userId: session.userId,
                            revoked: revoke,
                        })
                        .catch(() => undefined);
                    throw new UnauthorizedException({
                        message: 'Refresh token is no longer valid (rotated or replayed)',
                        code: ERROR_CODES.REFRESH_TOKEN_INVALID,
                    });
                }
            }

            const { user, userAccess, platformAccess } = await this.getUserWithAccess(session.userId!, session.data?.tenantId ?? null, isPlatformAccess);

            if (!user) {
                await this.sessionManager.revokeSession(session.id, 'security');
                throw new UnauthorizedException({
                    message: 'User not found',
                    code: ERROR_CODES.USER_NOT_FOUND,
                });
            }

            if (user.isActive === false) {
                await this.sessionManager.revokeSession(session.id, 'security');
                throw new UnauthorizedException({
                    message: 'Your account is suspended, please contact support',
                    code: ERROR_CODES.ACCOUNT_INACTIVE,
                });
            }

            // Refresh session snapshot (roles/permissions/tenant) before generating new tokens
            const tenantId = session.data?.tenantId ?? null;
            if (!isPlatformAccess && !userAccess) {
                try {
                    await this.ensureTenantAccess(user, tenantId, false);
                } catch (error) {
                    await this.sessionManager.revokeSession(session.id, 'security');
                    throw error;
                }
            }
            if (isPlatformAccess && !platformAccess) {
                await this.sessionManager.revokeSession(session.id, 'security');
                throw new UnauthorizedException({
                    message: 'You are not authorized to platform access',
                    code: ERROR_CODES.ACCESS_DENIED,
                });
            }


            // Build session data and update 
            const isMfaVerified = !!session.data?.isMfaVerified;
            let roles: NestAuthRole[] = [];
            if (isPlatformAccess) {
                roles = platformAccess?.roles ?? [];
            } else {
                roles = userAccess?.roles ?? [];
            }
            const permissions = chain(roles)
                .map((role: any) => getGrantedPermissionNames(role))
                .flatten()
                .uniq()
                .value();

            let freshSessionData: SessionDataPayload = {
                user,
                isMfaVerified,
                roles: roles.map((role) => mapRoleToSessionSnapshot(role)),
                permissions,
                tenantId,
                isPlatformAccess: isPlatformAccess ?? false,
            };

            // Keep behavior aligned with SessionManagerService.createSessionFromUser
            const customize = AuthConfigService.getOptions().session?.customizeSessionData;
            if (customize) {
                freshSessionData = await customize(freshSessionData, user);
            }


            // Refresh existing session (expiry/lastActive) and then persist refreshed snapshot
            const refreshedSession = await this.sessionManager.refreshSession(session);
            const updatedSession = await this.sessionManager.updateSession(refreshedSession.id, {
                data: {
                    ...(refreshedSession.data ?? {}),
                    ...freshSessionData,
                },
            });

            // Generate new tokens
            this.debugLogger.debug('Generating new tokens from refreshed session', 'AuthService', { sessionId: updatedSession.id });
            const tokens = await this.generateTokensFromSession(updatedSession, { previousRefreshHash });

            if (graceUsed) {
                // Not reuse: the retry of a refresh whose reply was lost. Emitted so
                // apps can see how often it happens; never let a listener break it.
                await this.eventEmitter
                    .emitAsync(NestAuthEvents.REFRESH_TOKEN_GRACE_USED, {
                        sessionId: updatedSession.id,
                        userId: updatedSession.userId,
                    })
                    .catch(() => undefined);
            }

            // Emit refresh token event
            this.debugLogger.debug('Emitting refresh token event', 'AuthService', { sessionId: updatedSession.id });
            await this.eventEmitter.emitAsync(
                NestAuthEvents.REFRESH_TOKEN,
                new UserRefreshTokenEvent({
                    oldRefreshToken: refreshToken,
                    session: updatedSession,
                    tokens,
                })
            );

            this.debugLogger.logFunctionExit('refreshToken', 'AuthService', { sessionId: updatedSession.id });

            // Return the same shape as login/signup: tokens + up-to-date user/roles/permissions snapshot
            return this.generateAuthResponse(user, updatedSession, tokens, false);

        } catch (error) {
            this.debugLogger.logError(error, 'refreshToken', { hasRefreshToken: !!refreshToken });
            this.handleError(error, 'refresh');
            throw error;
        }
    }


    /** `session.refreshTokenReuse.graceSeconds`, as a non-negative number (0 = off). */
    private refreshTokenGraceSeconds(): number {
        const value = Number(this.authConfig.session?.refreshTokenReuse?.graceSeconds ?? 0);
        return Number.isFinite(value) && value > 0 ? value : 0;
    }

    // changePassword moved to PasswordService

    // forgotPassword, verifyForgotPasswordOtp, resetPassword, resetPasswordWithToken moved to PasswordService

    // Logout logic extracted to LogoutService (Phase-2 god-service split).
    // These remain as thin facades so the public AuthService API is unchanged.
    async logout(logoutType: 'user' | 'admin' | 'system' = 'user', reason?: string) {
        return this.logoutService.logout(logoutType, reason);
    }

    /** The signed-in person's own sessions, for a "your devices" page. */
    listOwnSessions(userId: string, currentSessionId?: string | null) {
        return this.logoutService.listSessions(userId, currentSessionId);
    }

    /** End one of the person's own sessions; `false` when it is not theirs or not there. */
    revokeOwnSession(userId: string, sessionId: string) {
        return this.logoutService.revokeOwnSession(userId, sessionId);
    }

    /** End every session of the person but the current one. */
    revokeOtherSessions(userId: string, currentSessionId: string) {
        return this.logoutService.revokeOtherSessions(userId, currentSessionId);
    }

    /** End the session a refresh token belongs to (a logout after the access token expired). */
    async logoutByRefreshToken(refreshToken: string): Promise<boolean> {
        return this.logoutService.logoutByRefreshToken(refreshToken);
    }

    async logoutAll(userId: string, logoutType: 'user' | 'admin' | 'system' = 'user', reason?: string) {
        return this.logoutService.logoutAll(userId, logoutType, reason);
    }

    // sendEmailVerification, verifyEmail moved to VerificationServi
    private async ensureTenantAccess(
        user: NestAuthUser,
        tenantId: string | null,
        allowAutoJoin = false
    ): Promise<void> {
        if (!tenantId || !this.tenantContext.isEnabled()) {
            return;
        }
        const isMember = await this.userService.isUserInTenant(user.id, tenantId);
        if (!isMember) {
            // `allowAutoJoin` comes from the client (`createUserIfNotExists`), so it
            // may only do what signing up would: make a NEW membership, and only
            // while people may sign up by themselves. It must never switch a
            // membership back on. A member an admin made inactive could otherwise
            // let themselves in again by adding that flag to their sign-in.
            const existing = await NestAuthUserAccess.findOne({ where: { userId: user.id, tenantId: Equal(tenantId) } });
            if (allowAutoJoin && !existing) {
                this.assertSelfRegistrationOpen();
                await this.userService.ensureUserAccess(user.id, tenantId);
                return;
            }
            throw new ForbiddenException({
                message: 'User does not belong to this tenant',
                code: ERROR_CODES.ACCESS_DENIED,
            });
        }
    }

    // generateTokensPayload moved to SessionTokenService (#11).

    /**
     * Handle errors using the errorHandler hook if configured
     */
    private handleError(error: Error, context: 'login' | 'signup' | 'refresh' | 'mfa' | 'password_reset' | 'password_change') {
        const config = this.authConfigService.getConfig();
        if (config.errorHandler) {
            // The hook can throw a new error or return a modified one
            // If it returns, we throw that. If it throws, it propagates.
            const result = config.errorHandler(error, context as any);
            if (result) {
                throw result;
            }
        }
    }

    // generateTokensFromSession + generateAuthResponse moved to SessionTokenService
    // (#11). Kept as thin facades — public API unchanged.
    async generateTokensFromSession(
        session: NestAuthSession,
        options?: { previousRefreshHash?: string },
    ): Promise<AuthTokensResponseDto> {
        return this.sessionTokenService.generateTokensFromSession(session, options);
    }

    async generateAuthResponse(
        user: NestAuthUser,
        session: any, // NestAuthSession
        tokens: { accessToken: string; refreshToken: string },
        isRequiresMfa: boolean,
        trustToken?: string,
    ): Promise<AuthResponseDto> {
        return this.sessionTokenService.generateAuthResponse(user, session, tokens, isRequiresMfa, trustToken);
    }

    /**
     * Lift `emailVerifiedAt` / `phoneVerifiedAt` on an existing user when the
     * provider attests that the contact channel belongs to them, but only if
     * the matching value on the user matches what the provider returned and
     * isn't already verified. Skips silently when nothing to do.
     *
     * Returns the (possibly updated) user. The reload is needed because the
     * cached `identity.user` may not have the freshest fields.
     */
    private async applyProviderVerification(
        user: NestAuthUser,
        providerUser: AuthProviderUser,
    ): Promise<NestAuthUser> {
        const updates: Partial<NestAuthUser> = {};

        if (
            providerUser.emailVerified === true &&
            !user.emailVerifiedAt &&
            user.email &&
            providerUser.email &&
            user.email.toLowerCase() === providerUser.email.toLowerCase()
        ) {
            updates.emailVerifiedAt = new Date();
        }

        if (
            providerUser.phoneVerified === true &&
            !user.phoneVerifiedAt &&
            user.phone &&
            providerUser.phone &&
            user.phone === providerUser.phone
        ) {
            updates.phoneVerifiedAt = new Date();
        }

        if (Object.keys(updates).length === 0) {
            return user;
        }

        await this.userRepository.update({ id: user.id }, updates);
        // `update()` doesn't reach the cache subscriber; refresh the cached state.
        await this.nestAuthCache?.invalidateUser(user.id);
        return (await this.userRepository.findOne({ where: { id: user.id } })) ?? user;
    }

    /**
     * Reject a request that supplies a `tenantId` on a deployment where
     * multi-tenancy is disabled. Without this, the value is silently dropped
     * — clients built against a multi-tenant deployment that get repointed
     * at a single-tenant one would think their tenant scoping was working.
     */
    private assertTenantIdAllowed(tenantId?: string | null): void {
        if (!this.authConfig.tenant?.enabled && tenantId) {
            throw new BadRequestException({
                message: 'tenantId provided but multi-tenancy is disabled on this deployment.',
                code: ERROR_CODES.TENANT_NOT_ENABLED,
            });
        }
    }

    private async checkTrustedDevice(user: NestAuthUser): Promise<boolean> {
        const trustCookieName = AuthConfigService.getOptions().mfa?.trustDeviceStorageName || NEST_AUTH_TRUST_DEVICE_KEY;
        const req = RequestContext.currentRequest();

        if (req) {
            let trustToken = CookieHelper.get(req, trustCookieName);
            if (!trustToken) {
                trustToken = req.headers[trustCookieName] as string;
            }

            if (trustToken) {
                return await this.mfaService.validateTrustedDevice(user.id, trustToken);
            }
        }
        return false;
    }
}
