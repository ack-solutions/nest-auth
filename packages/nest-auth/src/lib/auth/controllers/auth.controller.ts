import { Controller, Post, Body, Get, Delete, UseGuards, Res, HttpCode, Query, Param, UnauthorizedException, Req, BadRequestException, NotFoundException, ForbiddenException, ParseUUIDPipe } from '@nestjs/common';
import { verificationPolicyOf } from '../services/verification-policy';
import { AuthService } from '../services/auth.service';
import { NestAuthVerify2faRequestDto } from '../dto/requests/verify-2fa.request.dto';
import { NestAuthVerifyRecoveryCodeRequestDto } from '../dto/requests/verify-recovery-code.request.dto';
import { NestAuthRefreshTokenRequestDto } from '../dto/requests/refresh-token.request.dto';
import { Request, Response } from 'express';
import { ApiResponse, ApiOperation, ApiTags, ApiBearerAuth, ApiBody } from '@nestjs/swagger';
import { AuthWithTokensResponseDto, UserResponseDto, Verify2faWithTokensResponseDto } from '../dto/responses/auth.response.dto';
import { AuthCookieResponseDto } from '../dto/responses/auth-cookie.response.dto';
import { NestAuthSignupRequestDto } from '../dto/requests/signup.request.dto';
import {
    NestAuthLogoutResponseDto,
    NestAuthLogoutAllResponseDto,
    NestAuthPasswordResetLinkSentResponseDto,
    NestAuthPasswordResetResponseDto,
    NestAuthEmailVerificationSentResponseDto,
    NestAuthEmailVerifiedResponseDto,
    NestAuthPhoneVerificationSentResponseDto,
    NestAuthPhoneVerifiedResponseDto,
    NestAuthMfaCodeSentResponseDto
} from '../dto/responses/auth-messages.response.dto';
import { NestAuthLoginRequestDto } from '../dto/requests/login.request.dto';
import { NestAuthSelectLoginTenantRequestDto } from '../dto/requests/select-login-tenant.request.dto';
import { LoginTenantDiscoveryService } from '../services/login-tenant-discovery.service';
import { RequestContext } from '../../request-context/request-context';
import { MessageResponseDto, SkipMfa, Public, NestAuthPermissions, SkipMustChangePassword, SkipEmailVerification, ApiValidationError, ApiUnauthorized, ApiConflictError } from '../../core';
import { InviteService } from '../services/invite.service';
import { NestAuthInviteRequestDto, NestAuthInviteCheckRequestDto, NestAuthInviteAcceptRequestDto } from '../dto/requests/invite.request.dto';
import { NestAuthInviteDto, NestAuthInviteCheckResponseDto } from '../dto/responses/invite.response.dto';
import { NestAuthSessionInfoDto, NestAuthSessionsRevokedDto } from '../dto/responses/session.response.dto';
import { IClientConfig, ISessionUserData, NestAuthMFAMethodEnum, TenantModeEnum } from '@ackplus/nest-auth-contracts';
import { NestAuthForgotPasswordRequestDto } from '../dto/requests/forgot-password.request.dto';
import { NestAuthAuthGuard } from '../guards/auth.guard';
import { NestAuthVerifyForgotPasswordOtpRequestDto } from '../dto/requests/verify-forgot-password-otp-request-dto';
import { NestAuthResetPasswordWithTokenRequestDto } from '../dto/requests/reset-password-with-token.request.dto';
import { VerifyOtpResponseDto } from '../dto/responses/verify-otp.response.dto';
import { NestAuthChangePasswordRequestDto } from '../dto/requests/change-password.request.dto';
import { NestAuthSendEmailVerificationRequestDto } from '../dto/requests/send-email-verification.request.dto';
import { NestAuthVerifyEmailRequestDto } from '../dto/requests/verify-email.request.dto';
import { NestAuthSendPhoneVerificationRequestDto } from '../dto/requests/send-phone-verification.request.dto';
import { NestAuthVerifyPhoneRequestDto } from '../dto/requests/verify-phone.request.dto';
import { NestAuthSwitchTenantRequestDto } from '../dto/requests/switch-tenant.request.dto';
import { ACCESS_TOKEN_COOKIE_NAME, REFRESH_TOKEN_COOKIE_NAME, ACTIVE_ACCOUNT_COOKIE_NAME, accountAccessCookieName, accountRefreshCookieName, jwtPayload, ERROR_CODES } from '../../auth.constants';

import { UseInterceptors, UseFilters } from '@nestjs/common';
import { PasswordService } from '../services/password.service';
import { VerificationService } from '../services/verification.service';
import { TokenResponseInterceptor } from '../interceptors/token-response.interceptor';
import { AuthExceptionFilter } from '../filters/auth-exception.filter';

import { Auth } from '../../core/decorators/auth.decorator';
import { RateLimit } from '../../core/decorators/rate-limit.decorator';
import { Lockout } from '../../core/decorators/lockout.decorator';
import { Captcha } from '../../core/decorators/captcha.decorator';
import { AuthConfigService } from '../../core/services/auth-config.service';
import { CsrfService } from '../../core/services/csrf.service';
import { TenantService } from '../../tenant/services/tenant.service';
import { NestAuthPasswordlessSendRequestDto } from '../dto/requests/passwordless-send.request.dto';
import { CookieHelper } from '../../utils/cookie.helper';
import { ClientConfigResponseDto } from '../dto/responses/client-config.response.dto';

@ApiTags('Authentication')
@ApiBearerAuth('access-token')
@ApiValidationError() // 400 — applies to every route in this controller
@ApiUnauthorized() //   401 — applies to every route in this controller
@Controller()
@UseFilters(AuthExceptionFilter)
export class AuthController {
    constructor(
        private readonly authService: AuthService,
        private readonly passwordService: PasswordService,
        private readonly verificationService: VerificationService,
        private readonly authConfigService: AuthConfigService,
        private readonly tenantService: TenantService,
        private readonly inviteService: InviteService,
        private readonly csrfService: CsrfService,
        private readonly tenantDiscovery: LoginTenantDiscoveryService,
    ) { }

    // Helper methods for response handling are now handled by TokenResponseInterceptor

    @ApiOperation({
        summary: 'Get a CSRF token',
        description:
            'Cookie mode: sets/rotates the double-submit CSRF cookie and returns the token to echo in the ' +
            'CSRF header (default `x-csrf-token`) on state-changing requests. Call with credentials so the ' +
            'cookie is stored. Returns `{ enabled: false }` when CSRF is not configured.',
    })
    @Get('csrf')
    @Public()
    getCsrfToken(@Res({ passthrough: true }) res: Response) {
        if (!this.csrfService.isEnabled()) {
            return { enabled: false };
        }
        const cookieOptions = this.authConfigService.getConfig().session?.cookieOptions;
        const token = this.csrfService.issue(res, {
            secure: cookieOptions?.secure ?? true,
            sameSite: (cookieOptions?.sameSite ?? 'lax') as 'lax' | 'strict' | 'none',
            ...(cookieOptions?.domain ? { domain: cookieOptions.domain } : {}),
            path: '/',
        });
        return {
            enabled: true,
            csrfToken: token,
            headerName: this.csrfService.headerName(),
            cookieName: this.csrfService.cookieName(),
        };
    }

    @ApiOperation({
        summary: 'Signup',
        description: 'Register a new user. Response format depends on accessTokenType configuration:\n' +
            '- Header mode (default): Returns tokens in response body\n' +
            '- Cookie mode: Sets tokens in HTTP-only cookies and returns success message'
    })
    @ApiResponse({ status: 200, type: AuthWithTokensResponseDto, description: 'Header mode: Returns message + tokens in body' })
    @ApiResponse({ status: 200, type: AuthCookieResponseDto, description: 'Cookie mode: Returns message only, tokens in cookies' })
    @ApiConflictError('A user with this email or phone already exists.')
    @HttpCode(200)
    @Public()
    @Post('signup')
    @RateLimit('signup')
    @Captcha()
    @UseInterceptors(TokenResponseInterceptor)
    async signup(@Body() input: NestAuthSignupRequestDto): Promise<AuthWithTokensResponseDto> {
        const response = await this.authService.signup(input);
        return {
            ...response,
            message: 'Signup successful',
        };
    }

    @ApiOperation({
        summary: 'Invite a member (admin)',
        description:
            'Create-or-link a user in the tenant and emit a `nest_auth.user_invited` event carrying a single-use set-password token, so YOUR listener can email the invite link (the token is intentionally NEVER returned in the response — that would leak a working credential). The member sets their password via POST /auth/reset-password { token, newPassword }, then signs in. Guarded by the `users.invite` permission — assign it to your admin roles, or call InviteService.inviteUser() directly from your own guarded controller.',
    })
    @ApiResponse({ status: 201, description: 'Invitation issued: { message, userId, isNewUser }' })
    @Auth()
    @NestAuthPermissions(['users.invite'])
    @Post('invite')
    async invite(@Body() input: NestAuthInviteRequestDto) {
        const invitedBy = await RequestContext.currentUserId();
        // Granting roles through an invite is its own permission: `users.invite`
        // alone must not let someone hand out an admin role.
        // `users.invite` was checked in the caller's own tenant, so that is the
        // only tenant this route invites into. A body `tenantId` naming another
        // tenant is refused: it would create a membership (and, with invite
        // records, a session) in a tenant the caller has no say in. A platform
        // session may name any tenant; other cross-tenant invites go through
        // `InviteService` from your own code.
        const sessionTenantId = RequestContext.currentTenantId();
        const isPlatformSession = RequestContext.currentSession()?.data?.isPlatformAccess === true;
        if (input.tenantId && input.tenantId !== sessionTenantId && !isPlatformSession) {
            throw new ForbiddenException({
                message: 'You can only invite into the tenant you are signed in to.',
                code: ERROR_CODES.ACCESS_DENIED,
            });
        }
        if (!isPlatformSession) {
            input.tenantId = sessionTenantId ?? input.tenantId;
        }
        if (input.roleIds?.length) {
            const held: string[] = RequestContext.currentSession()?.data?.permissions ?? [];
            if (!held.includes('users.invite.roles')) {
                throw new ForbiddenException({
                    message: 'Inviting with roles needs the users.invite.roles permission.',
                    code: ERROR_CODES.MISSING_REQUIRED_PERMISSIONS,
                });
            }
        }
        const { user, isNewUser, invite } = await this.inviteService.inviteUser({
            email: input.email,
            phone: input.phone,
            tenantId: input.tenantId,
            metadata: input.metadata,
            invitedBy: invitedBy ?? undefined,
            roleIds: input.roleIds,
        });
        return {
            message: 'Invitation sent',
            userId: user?.id,
            isNewUser,
            ...(invite ? { inviteId: invite.id, expiresAt: invite.expiresAt } : {}),
        };
    }

    @ApiOperation({
        summary: 'List invites (admin)',
        description: '`invite.enabled` only. Invites of the current tenant, newest first, without their keys. Filter with `?status=pending|expired|locked|accepted|revoked`.',
    })
    @ApiResponse({ status: 200, type: [NestAuthInviteDto] })
    @Auth()
    @NestAuthPermissions(['users.invite'])
    @Get('invites')
    async listInvites(@Query('status') status?: string) {
        const allowed = ['pending', 'expired', 'locked', 'accepted', 'revoked'];
        return this.inviteService.listInvites({
            tenantId: RequestContext.currentTenantId(),
            status: allowed.includes(status as string) ? (status as any) : undefined,
        });
    }

    @ApiOperation({
        summary: 'Send an invite again (admin)',
        description: '`invite.enabled` only. Issues a new key and expiry on the same invite and emits `nest_auth.user_invited` with `resent: true`. The old key stops working at once.',
    })
    @ApiResponse({ status: 200, type: NestAuthInviteDto })
    @HttpCode(200)
    @Auth()
    @NestAuthPermissions(['users.invite'])
    @Post('invites/:id/resend')
    async resendInvite(@Param('id', new ParseUUIDPipe()) id: string) {
        return this.inviteService.resendInvite(id, { tenantId: RequestContext.currentTenantId() });
    }

    @ApiOperation({
        summary: 'Revoke an invite (admin)',
        description: '`invite.enabled` only. The key and any acceptance token stop working.',
    })
    @ApiResponse({ status: 200, type: NestAuthInviteDto })
    @HttpCode(200)
    @Auth()
    @NestAuthPermissions(['users.invite'])
    @Post('invites/:id/revoke')
    async revokeInvite(@Param('id', new ParseUUIDPipe()) id: string) {
        return this.inviteService.revokeInvite(id, {
            tenantId: RequestContext.currentTenantId(),
            actorId: RequestContext.currentUserId() ?? undefined,
        });
    }

    @ApiOperation({
        summary: 'Check an invite key',
        description: '`invite.enabled` only. Proves the key for the email / phone it was sent to and returns a short-lived `acceptanceToken`. A wrong key answers `INVITE_INVALID` and counts as a wrong try; after `invite.maxAttempts` the invite locks. With the right key: `INVITE_EXPIRED`, `INVITE_USED`, `INVITE_REVOKED` or `INVITE_LOCKED` when it can no longer be accepted.',
    })
    @ApiResponse({ status: 200, type: NestAuthInviteCheckResponseDto })
    @HttpCode(200)
    @Public()
    @RateLimit('verifyOtp')
    @Post('invite/check')
    async checkInvite(@Body() input: NestAuthInviteCheckRequestDto) {
        return this.inviteService.checkInvite(input);
    }

    @ApiOperation({
        summary: 'Accept an invite',
        description: '`invite.enabled` only. Finishes the invite with the `acceptanceToken`: creates the account if needed, marks the invited address verified, sets the `password` when `requiresPassword` was true, adds the invite roles, and signs the member in (same response as login).',
    })
    @ApiResponse({ status: 200, type: AuthWithTokensResponseDto })
    @HttpCode(200)
    @Public()
    @RateLimit('verifyOtp')
    @UseInterceptors(TokenResponseInterceptor)
    @Post('invite/accept')
    async acceptInvite(@Body() input: NestAuthInviteAcceptRequestDto) {
        const response = await this.inviteService.acceptInvite(input);
        return { ...response, message: 'Invitation accepted' };
    }

    @ApiOperation({
        summary: 'Login',
        description: 'Authenticate user. Response format depends on accessTokenType configuration:\n' +
            '- Header mode (default): Returns tokens in response body\n' +
            '- Cookie mode: Sets tokens in HTTP-only cookies and returns success message'
    })
    @ApiResponse({ status: 200, type: AuthWithTokensResponseDto, description: 'Header mode: Returns message + tokens in body' })
    @ApiResponse({ status: 200, type: AuthCookieResponseDto, description: 'Cookie mode: Returns message only, tokens in cookies' })
    @HttpCode(200)
    @Public()
    @Post('login')
    @RateLimit('login')
    @Lockout()
    @UseInterceptors(TokenResponseInterceptor)
    async login(@Body() input: NestAuthLoginRequestDto): Promise<AuthWithTokensResponseDto> {
        const response = await this.authService.login(input);
        return {
            ...response,
            message: response.requiresTenantSelection ? 'Choose a tenant to continue' : 'Login successful',
        };
    }

    @ApiOperation({
        summary: 'Login — finish by choosing a tenant',
        description: 'With `tenant.discoverOnLogin` (ISOLATED mode), a login without a `tenantId` that matched several tenants returns `{ requiresTenantSelection, tenants, selectionToken }` instead of a session. Send the token back with one of the listed tenant ids to sign in to that tenant. The token is single use and short-lived. The response is the same as a login\'s (MFA challenge included).',
    })
    @ApiBody({ type: NestAuthSelectLoginTenantRequestDto })
    @ApiResponse({ status: 200, type: AuthWithTokensResponseDto })
    @HttpCode(200)
    @Public()
    @Post('login/select-tenant')
    @RateLimit('login')
    @UseInterceptors(TokenResponseInterceptor)
    async selectLoginTenant(@Body() input: NestAuthSelectLoginTenantRequestDto): Promise<AuthWithTokensResponseDto> {
        const response = await this.authService.selectLoginTenant(input);
        return {
            ...response,
            message: 'Login successful',
        };
    }

    @ApiOperation({ summary: 'Passwordless — send login code (email or SMS)' })
    @ApiResponse({ status: 200, type: MessageResponseDto })
    @HttpCode(200)
    @Public()
    @Post('passwordless/send')
    @RateLimit('passwordlessSend')
    @SkipMfa()
    async passwordlessSend(@Body() input: NestAuthPasswordlessSendRequestDto): Promise<MessageResponseDto> {
        return this.authService.passwordlessSend(input);
    }

    @ApiOperation({
        summary: 'Refresh Token',
        description: 'Refresh access token. Response format depends on accessTokenType configuration:\n' +
            '- Header mode (default): Returns new tokens in response body\n' +
            '- Cookie mode: Sets new tokens in HTTP-only cookies and returns success message'
    })
    @ApiResponse({ status: 200, type: AuthWithTokensResponseDto, description: 'Header mode: Returns message + tokens in body' })
    @ApiResponse({ status: 200, type: AuthCookieResponseDto, description: 'Cookie mode: Returns message only, tokens in cookies' })
    @HttpCode(200)
    @Public()
    @Post('refresh-token')
    @UseInterceptors(TokenResponseInterceptor)
    async refreshToken(
        @Body() input: NestAuthRefreshTokenRequestDto,
        @Req() req: Request,
    ): Promise<AuthWithTokensResponseDto> {
        const headerTokenType = req.headers['x-access-token-type'];
        const accessTokenType = AuthConfigService.getOptions().session?.accessTokenType ?? null;
        const isCookieMode = accessTokenType === 'cookie' || (!accessTokenType && headerTokenType === 'cookie');


        let refreshToken = input.refreshToken;
        if (!refreshToken && isCookieMode) {
            // Multi-account: refresh the ACTIVE account (named by the selector cookie).
            if (AuthConfigService.getOptions().session?.allowMultipleAccounts === true) {
                const activeAccount = CookieHelper.get(req, ACTIVE_ACCOUNT_COOKIE_NAME);
                if (activeAccount) {
                    refreshToken = CookieHelper.get(req, accountRefreshCookieName(activeAccount));
                }
            }
            refreshToken = refreshToken || CookieHelper.get(req, REFRESH_TOKEN_COOKIE_NAME);
        }

        if (!refreshToken) {
            // No refresh token presented (header mode: none in body; cookie mode:
            // no refresh cookie) means the caller has no session credential — that
            // is UNAUTHENTICATED (401), not a malformed request (400). Returning
            // 400 made a fresh/cleared visitor look "indeterminate" to the SDK
            // (only 401/403 are a definitive logout), so the app got stuck on load
            // instead of showing login. Consistent with an invalid refresh token,
            // which already 401s.
            throw new UnauthorizedException({
                message: 'refreshToken is required',
                code: ERROR_CODES.REFRESH_TOKEN_INVALID,
            });
        }

        const response = await this.authService.refreshToken(refreshToken);
        return {
            ...response,
            isRequiresMfa: false,
            message: 'Token refreshed successfully',
        };
    }


    @ApiOperation({ summary: 'Send MFA Code' })
    @ApiResponse({ status: 200, type: NestAuthMfaCodeSentResponseDto })
    @HttpCode(200)
    @SkipMustChangePassword()
    @SkipEmailVerification()
    @Post('mfa/challenge')
    @RateLimit('verificationSend')
    @SkipMfa()
    @UseGuards(NestAuthAuthGuard)
    async send2faCode(@Body('method') method: NestAuthMFAMethodEnum): Promise<NestAuthMfaCodeSentResponseDto> {
        const user = await RequestContext.currentUser();
        if (!user) {
            throw new UnauthorizedException('User not found');
        }
        await this.authService.send2faCode(user.id, method!);
        return { message: 'MFA code sent successfully' }
    }

    @ApiOperation({
        summary: 'Verify MFA',
        description: 'Verify multi-factor authentication. Response format depends on accessTokenType configuration:\n' +
            '- Header mode (default): Returns tokens in response body\n' +
            '- Cookie mode: Sets tokens in HTTP-only cookies and returns success message'
    })
    @ApiResponse({ status: 200, type: Verify2faWithTokensResponseDto, description: 'Header mode: Returns message + tokens in body' })
    @ApiResponse({ status: 200, type: AuthCookieResponseDto, description: 'Cookie mode: Returns message only, tokens in cookies' })
    @HttpCode(200)
    @SkipMustChangePassword()
    @SkipEmailVerification()
    @Post('mfa/verify')
    @RateLimit('mfaVerify')
    @SkipMfa()
    @UseGuards(NestAuthAuthGuard)
    @UseInterceptors(TokenResponseInterceptor)
    async verify2fa(@Body() input: NestAuthVerify2faRequestDto): Promise<Verify2faWithTokensResponseDto> {
        const response = await this.authService.verify2fa(input);
        return {
            ...response,
            message: '2FA verification successful',
        };
    }

    @ApiOperation({
        summary: 'Verify MFA recovery code',
        description:
            'Redeem a single-use recovery (backup) code to COMPLETE the sign-in. Unlike ' +
            'reset-totp, MFA stays enabled and the enrolled factors are untouched — the ' +
            'code acts as a backup authenticator. Returns a full session; the now-verified ' +
            'session can re-enrol a new authenticator via setup-totp inline.',
    })
    @ApiResponse({ status: 200, type: Verify2faWithTokensResponseDto, description: 'Header mode: message + tokens in body' })
    @ApiResponse({ status: 200, type: AuthCookieResponseDto, description: 'Cookie mode: message only, tokens in cookies' })
    @HttpCode(200)
    @SkipMustChangePassword()
    @SkipEmailVerification()
    @Post('mfa/verify-recovery-code')
    @RateLimit('mfaVerify')
    @SkipMfa()
    @UseGuards(NestAuthAuthGuard)
    @UseInterceptors(TokenResponseInterceptor)
    async verifyRecoveryCode(@Body() input: NestAuthVerifyRecoveryCodeRequestDto): Promise<Verify2faWithTokensResponseDto> {
        const response = await this.authService.verifyRecoveryCode(input);
        return {
            ...response,
            message: 'Recovery code verification successful',
        };
    }

    @ApiOperation({ summary: 'Logout' })
    @ApiResponse({ status: 200, type: NestAuthLogoutResponseDto })
    @HttpCode(200)
    @Post('logout')
    @SkipMfa()
    @SkipMustChangePassword()
    @SkipEmailVerification()
    @Auth(true)
    async logout(
        @Res({ passthrough: true }) res: Response,
        @Req() req: Request,
        @Body() input?: NestAuthRefreshTokenRequestDto,
    ): Promise<NestAuthLogoutResponseDto> {
        // `sessionEnded` says whether a session was really ended on the server.
        let sessionEnded = false;
        try {
            if ((req as any).user) {
                await this.authService.logout();
                sessionEnded = true;
            } else {
                // The access token is missing or expired, so the guard found no
                // user. The refresh token (body, or cookie) still names the
                // session: end it, instead of answering "logged out" while the
                // session lives on until its refresh token runs out.
                let refreshToken = input?.refreshToken;
                if (!refreshToken) {
                    refreshToken = this.refreshTokenFromCookies(req);
                    // A cookie is sent by the browser on its own, so the same
                    // CSRF check as any cookie-authenticated write applies
                    // (a no-op unless `security.csrf` is on). It throws for a
                    // cross-site request, and nothing is ended.
                    if (refreshToken) this.csrfService.assertValidForCookieAuth(req);
                }
                if (refreshToken) {
                    sessionEnded = await this.authService.logoutByRefreshToken(refreshToken);
                }
            }
        } catch (e) {
            // Ignore session revocation errors if user not found/invalid
        }

        // Multi-account (cookie mode): clear just the active account's cookies and
        // promote another logged-in account, so logging out of one account doesn't
        // sign the others out. No-op in single-account mode.
        this.clearActiveAccountCookies(req, res);

        // Clear cookies with the same options they were set with (especially path)
        // Cookies must be cleared with matching path option, otherwise browser won't remove them
        res.clearCookie(ACCESS_TOKEN_COOKIE_NAME, { path: '/' });
        res.clearCookie(REFRESH_TOKEN_COOKIE_NAME, { path: '/' });

        return { message: 'Logged out successfully', sessionEnded };
    }

    /** The refresh token cookie of the active account (multi-account) or the plain one. */
    private refreshTokenFromCookies(req: Request): string | undefined {
        if (AuthConfigService.getOptions().session?.allowMultipleAccounts === true) {
            const activeAccount = CookieHelper.get(req, ACTIVE_ACCOUNT_COOKIE_NAME);
            const perAccount = activeAccount ? CookieHelper.get(req, accountRefreshCookieName(activeAccount)) : undefined;
            if (perAccount) return perAccount;
        }
        return CookieHelper.get(req, REFRESH_TOKEN_COOKIE_NAME) || undefined;
    }

    /**
     * Multi-account cookie cleanup for logout: clears the active account's
     * per-account cookies and repoints the selector to another logged-in account
     * (or drops it). No-op unless `session.allowMultipleAccounts` and a selector
     * cookie are present.
     */
    private clearActiveAccountCookies(req: Request, res: Response): void {
        if (this.authConfigService.getConfig().session?.allowMultipleAccounts !== true) return;
        const activeAccount = CookieHelper.get(req, ACTIVE_ACCOUNT_COOKIE_NAME);
        if (!activeAccount) return;

        res.clearCookie(accountAccessCookieName(activeAccount), { path: '/' });
        res.clearCookie(accountRefreshCookieName(activeAccount), { path: '/' });

        const prefix = `${REFRESH_TOKEN_COOKIE_NAME}_`;
        const others = Object.keys(CookieHelper.getAll(req))
            .filter((n) => n.startsWith(prefix))
            .map((n) => n.slice(prefix.length))
            .filter((k) => k && k !== activeAccount);

        if (others.length > 0) {
            res.cookie(ACTIVE_ACCOUNT_COOKIE_NAME, others[0], { path: '/', httpOnly: false, sameSite: 'lax' });
        } else {
            res.clearCookie(ACTIVE_ACCOUNT_COOKIE_NAME, { path: '/' });
        }
    }

    /**
     * The person whose sessions these routes work on: fully signed in, in
     * person. An API key is refused (it has no session of its own to list, and
     * must not end a person's devices). A session still waiting for its MFA
     * code never gets here: the guard refuses it.
     */
    private sessionOwner(req: Request): { userId: string; sessionId: string } {
        const session = RequestContext.currentSession();
        if ((req as any).authType === 'api-key' || (req as any).accessKey || !session?.id || !session.userId) {
            throw new ForbiddenException({ message: 'Sign in to manage your sessions.', code: ERROR_CODES.ACCESS_DENIED });
        }
        return { userId: session.userId, sessionId: session.id };
    }

    @ApiOperation({
        summary: 'List my sessions',
        description: 'The signed-in person\'s own live sessions, for a "your devices" page: device, address, when it was created and last used, and which one is this request\'s (`current`). Never a token.',
    })
    @ApiResponse({ status: 200, type: [NestAuthSessionInfoDto] })
    @Auth()
    @Get('sessions')
    async listSessions(@Req() req: Request) {
        const { userId, sessionId } = this.sessionOwner(req);
        return this.authService.listOwnSessions(userId, sessionId);
    }

    @ApiOperation({
        summary: 'End all my other sessions',
        description: 'Ends every session of the signed-in person except the one this request was made with.',
    })
    @ApiResponse({ status: 200, type: NestAuthSessionsRevokedDto })
    @HttpCode(200)
    @Auth()
    @Post('sessions/revoke-others')
    async revokeOtherSessions(@Req() req: Request) {
        const { userId, sessionId } = this.sessionOwner(req);
        const revoked = await this.authService.revokeOtherSessions(userId, sessionId);
        return { message: 'Other sessions ended', revoked };
    }

    @ApiOperation({
        summary: 'End one of my sessions',
        description: 'Ends one session of the signed-in person, for example a lost phone. `404 SESSION_NOT_FOUND` for a session that is not theirs or not there. Ending the current one signs this device out.',
    })
    @ApiResponse({ status: 200, type: NestAuthSessionsRevokedDto })
    @Auth()
    @Delete('sessions/:id')
    async revokeSession(@Param('id') id: string, @Req() req: Request) {
        const { userId } = this.sessionOwner(req);
        const ended = await this.authService.revokeOwnSession(userId, id);
        if (!ended) {
            throw new NotFoundException({ message: 'Session not found', code: ERROR_CODES.SESSION_NOT_FOUND });
        }
        return { message: 'Session ended', revoked: 1 };
    }

    @ApiOperation({ summary: 'Logout All' })
    @ApiResponse({ status: 200, type: NestAuthLogoutAllResponseDto })
    @HttpCode(200)
    @Post('logout-all')
    @SkipEmailVerification()
    @SkipMfa()
    @UseGuards(NestAuthAuthGuard)
    async logoutAll(@Res({ passthrough: true }) res: Response, @Req() req: Request): Promise<NestAuthLogoutAllResponseDto> {
        const user = await RequestContext.currentUser();
        if (!user) {
            throw new UnauthorizedException('User not found');
        }
        await this.authService.logoutAll(user.id!);

        // Multi-account: this revokes the active account's sessions everywhere;
        // on THIS device clear just that account's cookies (other accounts stay).
        this.clearActiveAccountCookies(req, res);

        // Clear cookies for the current device as well
        res.clearCookie(ACCESS_TOKEN_COOKIE_NAME, { path: '/' });
        res.clearCookie(REFRESH_TOKEN_COOKIE_NAME, { path: '/' });

        return { message: 'Logged out from all devices successfully' };
    }

    @ApiOperation({ summary: 'Switch Active Tenant' })
    @ApiResponse({ status: 200, type: AuthWithTokensResponseDto })
    @HttpCode(200)
    @Post('switch-tenant')
    @SkipMfa()
    @UseGuards(NestAuthAuthGuard)
    @UseInterceptors(TokenResponseInterceptor)
    async switchTenant(@Body() input: NestAuthSwitchTenantRequestDto): Promise<AuthWithTokensResponseDto> {
        const response = await this.authService.switchTenant(input.tenantId);
        return {
            ...response,
            message: 'Tenant switched successfully',
        };
    }

    @ApiOperation({ summary: 'Get Session User Data and menage extra user data from config' })
    @ApiResponse({ status: 200, description: 'Current user data' })
    @HttpCode(200)
    @Get('me')
    @SkipMustChangePassword() // a restored session must be able to learn that a password has to be chosen
    @SkipEmailVerification()
    @SkipMfa()
    @UseGuards(NestAuthAuthGuard)
    @UseInterceptors(TokenResponseInterceptor)
    sessionUserData(): Promise<ISessionUserData> {
        return this.authService.getSessionUserData();
    }

    @ApiOperation({ summary: 'Change Password' })
    @ApiResponse({ status: 200, type: MessageResponseDto })
    @HttpCode(200)
    @SkipMustChangePassword()
    @SkipEmailVerification()
    @Post('change-password')
    // No @SkipMfa: someone holding only the password must not be able to
    // change it (and sign the owner out everywhere) before the second step.
    @UseGuards(NestAuthAuthGuard)
    @UseInterceptors(TokenResponseInterceptor)
    changePassword(@Body() input: NestAuthChangePasswordRequestDto): Promise<MessageResponseDto> {
        return this.passwordService.changePassword(input);
    }

    @ApiOperation({ summary: 'Forgot password' })
    @ApiResponse({ status: 200, type: NestAuthPasswordResetLinkSentResponseDto })
    @HttpCode(200)
    @Public()
    @Post('forgot-password')
    @RateLimit('forgotPassword')
    @Captcha()
    @SkipMfa()
    async forgotPassword(@Body() input: NestAuthForgotPasswordRequestDto): Promise<NestAuthPasswordResetLinkSentResponseDto> {
        await this.passwordService.forgotPassword(input);
        return { message: 'If your email is registered, you will receive a password reset link' };
    }

    @ApiOperation({ summary: 'Verify Forgot Password OTP and get reset token' })
    @ApiResponse({ status: 200, type: VerifyOtpResponseDto })
    @HttpCode(200)
    @Public()
    @Post('verify-forgot-password-otp')
    @RateLimit('verifyOtp')
    @SkipMfa()
    async verifyForgotPasswordOtp(@Body() input: NestAuthVerifyForgotPasswordOtpRequestDto): Promise<VerifyOtpResponseDto> {
        return await this.passwordService.verifyForgotPasswordOtp(input);
    }

    @ApiOperation({ summary: 'Reset password' })
    @ApiResponse({ status: 200, type: NestAuthPasswordResetResponseDto })
    @HttpCode(200)
    @Public()
    @Post('reset-password')
    @SkipMfa()
    async resetPassword(@Body() input: NestAuthResetPasswordWithTokenRequestDto): Promise<NestAuthPasswordResetResponseDto> {
        await this.passwordService.resetPasswordWithToken(input);
        return { message: 'Password has been reset successfully' };
    }

    @ApiOperation({
        summary: 'Client config',
        description:
            'Public configuration for clients (tenant mode, email/phone/passwordless, OAuth client ids, registration, MFA, platform access, token mode). No auth required. Never includes secrets.',
    })
    @ApiResponse({ status: 200, type: ClientConfigResponseDto, description: 'Client configuration' })
    @Public()
    @Get('client-config')
    async getClientConfig() {
        const config = this.authConfigService.getConfig();
        const verificationPolicy = verificationPolicyOf(config);

        const defaultResponse: IClientConfig = {
            tenants: {
                enabled: config.tenant?.enabled,
                mode: config.tenant?.mode ?? TenantModeEnum.ISOLATED,
                discoverOnLogin: this.tenantDiscovery.options() !== null,
            },
            // Opt-in capability flag so clients enable their account switcher
            // only when the backend intends to support multiple concurrent logins.
            multipleAccounts: {
                enabled: config.session?.allowMultipleAccounts === true,
            },
            roleGuards: this.authConfigService.getRoleGuards(),
            emailAuth: { enabled: config.emailAuth?.enabled !== false },
            phoneAuth: { enabled: config.phoneAuth?.enabled === true },
            passwordless: {
                enabled: config.passwordless?.enabled === true,
                allowSignUp: config.passwordless?.allowSignUp === true,
            },
            // Only when on, so an app without passkeys sees no new field.
            ...(config.passkey?.enabled === true ? { passkey: { enabled: true } } : {}),
            // OAuth — public client/app ids only (never secrets / private keys).
            google: config.google
                ? { enabled: true, clientId: config.google.clientId }
                : { enabled: false },
            facebook: config.facebook
                ? { enabled: true, appId: config.facebook.appId }
                : { enabled: false },
            apple: config.apple
                ? { enabled: true, clientId: config.apple.clientId }
                : { enabled: false },
            github: config.github
                ? { enabled: true, clientId: config.github.clientId }
                : { enabled: false },
            customProviders: (config.customAuthProviders ?? []).map((p) => p.providerName),
            registration: {
                enabled: config.registration?.enabled !== false,
                requireInvitation: config.registration?.requireInvitation ?? false,
                collectProfileFields: config.registration?.collectProfileFields,
                ...(verificationPolicy.policy !== 'none'
                    ? { verification: { policy: verificationPolicy.policy, sendOnSignup: verificationPolicy.sendOnSignup } }
                    : {}),
            },
            mfa: config.mfa
                ? {
                    enabled: config.mfa.enabled ?? false,
                    methods: config.mfa.methods,
                    allowUserToggle: config.mfa.allowUserToggle,
                    allowMethodSelection: config.mfa.allowMethodSelection,
                }
                : { enabled: false },
            platformAccess: {
                enabled: config.platformAccess?.enabled === true,
            },
            accessTokenType: config.session?.accessTokenType ?? 'header',
        };

        if (config.clientConfig?.factory) {
            return config.clientConfig.factory(defaultResponse, {
                configService: this.authConfigService,
                tenantService: this.tenantService,
            });
        }
        return defaultResponse;
    }

    @ApiOperation({
        summary: 'List logged-in accounts (cookie multi-account)',
        description:
            'Cookie-mode account switcher: lists the accounts this browser is logged into, derived from the per-account token cookies it holds (httpOnly tokens are never returned — only id/email/tenant + which is active). Empty unless session.allowMultipleAccounts is enabled.',
    })
    @ApiResponse({ status: 200, description: 'Logged-in accounts for this browser' })
    @Public()
    @Get('accounts')
    async listAccounts(@Req() req: Request) {
        if (this.authConfigService.getConfig().session?.allowMultipleAccounts !== true) {
            return { accounts: [] };
        }
        const all = CookieHelper.getAll(req);
        const prefix = `${REFRESH_TOKEN_COOKIE_NAME}_`;
        const active = CookieHelper.get(req, ACTIVE_ACCOUNT_COOKIE_NAME) || undefined;

        const accounts = Object.keys(all)
            .filter((name) => name.startsWith(prefix))
            .map((name) => {
                const accountId = name.slice(prefix.length);
                const payload = jwtPayload(all[name]) || {};
                return {
                    accountId,
                    email: payload.email,
                    phone: payload.phone,
                    tenantId: payload.tenantId,
                    isActive: accountId === active,
                };
            });

        return { accounts };
    }

    @ApiOperation({
        summary: 'Resolve a tenant by slug (public)',
        description:
            'ISOLATED-mode login helper: resolve a tenant slug to its id so the login form can supply the right tenantId (the same email is a distinct account per tenant). Returns minimal public fields; 404 if not found. Broader name search/autocomplete is intentionally left to your app to avoid tenant enumeration.',
    })
    @ApiResponse({ status: 200, description: 'The resolved tenant: { id, slug, name }' })
    @Public()
    @Get('tenants/lookup')
    async lookupTenant(@Query('slug') slug?: string) {
        const config = this.authConfigService.getConfig();
        if (!config.tenant?.enabled || !slug) {
            throw new NotFoundException({ message: 'Tenant not found', code: 'TENANT_NOT_FOUND' });
        }
        const tenant = await this.tenantService.getTenantBySlug(slug);
        if (!tenant || tenant.isActive === false) {
            throw new NotFoundException({ message: 'Tenant not found', code: 'TENANT_NOT_FOUND' });
        }
        return { id: tenant.id, slug: tenant.slug, name: tenant.name };
    }

    @ApiOperation({ summary: 'Get Logged In User' })
    @ApiResponse({ status: 200, type: UserResponseDto })
    @UseGuards(NestAuthAuthGuard)
    @SkipMustChangePassword()
    @SkipEmailVerification()
    @Get('user')
    async getUser() {
        const user = await RequestContext.currentUser();
        if (!user) {
            throw new UnauthorizedException('User not found');
        }
        return user
    }

    @ApiOperation({
        summary: 'Verify Session',
        description: 'Lightweight endpoint to verify if the current session is valid. Returns minimal information without fetching full user data.'
    })
    @ApiResponse({
        status: 200,
        schema: {
            properties: {
                valid: { type: 'boolean', example: true },
                userId: { type: 'string', example: '123e4567-e89b-12d3-a456-426614174000' },
                expiresAt: { type: 'string', example: '2024-01-01T12:00:00.000Z' }
            }
        }
    })
    @UseGuards(NestAuthAuthGuard)
    @SkipMfa()
    @SkipMustChangePassword()
    @SkipEmailVerification()
    @Get('verify-session')
    async verifySession() {
        const userId = await RequestContext.currentUserId();
        const session = RequestContext.currentSession();
        const data: any = session?.data ?? {};
        const mfaPending = !!((data.isMfaEnabled === true || data.user?.isMfaEnabled) && !data.isMfaVerified);
        return {
            valid: true,
            userId: userId,
            expiresAt: session?.expiresAt?.toISOString(),
            // The sign-in stopped at the second step: the session exists but is
            // refused on guarded routes. Server-side checks (the Next.js
            // helpers) must not read it as signed in.
            ...(mfaPending ? { mfaPending: true } : {}),
        };
    }

    @ApiOperation({ summary: 'Send email verification' })
    @ApiResponse({ status: 200, type: NestAuthEmailVerificationSentResponseDto })
    @HttpCode(200)
    @Post('send-email-verification')
    @SkipMfa()
    @SkipMustChangePassword()
    @SkipEmailVerification()
    @RateLimit('verificationSend')
    // Signed in, or `verificationToken` in the body (no session).
    @Auth(true)
    async sendEmailVerification(@Body() input: NestAuthSendEmailVerificationRequestDto): Promise<NestAuthEmailVerificationSentResponseDto> {
        await this.verificationService.sendEmailVerification(input);
        return { message: 'Verification email sent' };
    }

    @ApiOperation({ summary: 'Verify Email' })
    @ApiResponse({ status: 200, type: NestAuthEmailVerifiedResponseDto })
    @HttpCode(200)
    @Post('verify-email')
    @SkipMfa()
    @SkipMustChangePassword()
    @SkipEmailVerification()
    @RateLimit('verifyOtp')
    // Signed in, or `verificationToken` in the body (no session).
    @Auth(true)
    async verifyEmail(@Body() input: NestAuthVerifyEmailRequestDto): Promise<NestAuthEmailVerifiedResponseDto> {
        await this.verificationService.verifyEmail(input);
        return { message: 'Email verified successfully' };
    }

    @ApiOperation({ summary: 'Send phone verification (SMS OTP)' })
    @ApiResponse({ status: 200, type: NestAuthPhoneVerificationSentResponseDto })
    @HttpCode(200)
    @Post('send-phone-verification')
    @SkipMfa()
    @SkipMustChangePassword()
    @SkipEmailVerification()
    @RateLimit('verificationSend')
    // Signed in, or `verificationToken` in the body (no session).
    @Auth(true)
    async sendPhoneVerification(@Body() input: NestAuthSendPhoneVerificationRequestDto): Promise<NestAuthPhoneVerificationSentResponseDto> {
        await this.verificationService.sendPhoneVerification(input);
        return { message: 'Verification SMS sent' };
    }

    @ApiOperation({ summary: 'Verify phone number with OTP' })
    @ApiResponse({ status: 200, type: NestAuthPhoneVerifiedResponseDto })
    @HttpCode(200)
    @Post('verify-phone')
    @SkipMfa()
    @SkipMustChangePassword()
    @SkipEmailVerification()
    @RateLimit('verifyOtp')
    // Signed in, or `verificationToken` in the body (no session).
    @Auth(true)
    async verifyPhone(@Body() input: NestAuthVerifyPhoneRequestDto): Promise<NestAuthPhoneVerifiedResponseDto> {
        await this.verificationService.verifyPhone(input);
        return { message: 'Phone verified successfully' };
    }

    @ApiOperation({
        summary: 'SSO Callback',
        description: 'OAuth callback endpoint for SSO providers. Exchanges authorization code for access token and returns raw SSO user info. Returns HTML page that posts SSO data to parent window and auto-closes.',
    })
    @Public()
    @Get('callback/:provider')
    async ssoCallback(
        @Param('provider') provider: string,
        @Query() data: any,
        @Res() res: Response,
    ) {

        const jsonData = JSON.stringify(data);
        const escapedData = jsonData.replace(/</g, '\\u003c').replace(/>/g, '\\u003e');

        const html = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>SSO Callback</title>
    <style>
        body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, Cantarell, sans-serif;
            display: flex;
            justify-content: center;
            align-items: center;
            min-height: 100vh;
            margin: 0;
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
        }
        .container {
            background: white;
            padding: 2rem;
            border-radius: 8px;
            box-shadow: 0 4px 6px rgba(0, 0, 0, 0.1);
            text-align: center;
            max-width: 400px;
        }
        .spinner {
            border: 3px solid #f3f3f3;
            border-top: 3px solid #667eea;
            border-radius: 50%;
            width: 40px;
            height: 40px;
            animation: spin 1s linear infinite;
            margin: 0 auto 1rem;
        }
        @keyframes spin {
            0% { transform: rotate(0deg); }
            100% { transform: rotate(360deg); }
        }
        .message {
            color: #333;
            margin-top: 1rem;
        }
        .error {
            color: #dc3545;
        }
    </style>
</head>
<body>
    <div class="container">
        <div class="spinner"></div>
        <div class="message" id="message">Processing...</div>
    </div>
    <script>
        (function() {
            const data = ${escapedData};

            // Post message to parent window
            if (window.opener) {
                window.opener.postMessage({
                    type: 'nest-auth-sso-callback',
                    ...data
                }, '*');

                // Auto-close immediately
                window.close();
            } else if (window.parent && window.parent !== window) {
                // Iframe context
                window.parent.postMessage({
                    type: 'nest-auth-sso-callback',
                    ...data
                }, '*');
                // Note: Can't close iframe from inside
            } else {
                // No parent window, show message
                document.getElementById('message').textContent = data.success
                    ? 'Success! You can close this window.'
                    : 'Error: ' + (data.errorDescription || data.error);
                document.getElementById('message').className = data.success ? 'message' : 'message error';
            }
        })();
    </script>
</body>
</html>`;

        res.setHeader('Content-Type', 'text/html');
        res.status(200).send(html);
    }

}
