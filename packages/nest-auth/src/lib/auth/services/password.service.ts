import { Injectable, UnauthorizedException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { NestAuthUser } from '../../user/entities/user.entity';
import { NestAuthOTPTypeEnum } from '@ackplus/nest-auth-contracts';
import {
    EMAIL_AUTH_PROVIDER,
    PHONE_AUTH_PROVIDER,
    ERROR_CODES,
    NestAuthEvents,
} from '../../auth.constants';
import { JwtService } from '../../core/services/jwt.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { SessionManagerService } from '../../session/services/session-manager.service';
import { RequestContext } from '../../request-context/request-context';
import { NestAuthForgotPasswordRequestDto } from '../dto/requests/forgot-password.request.dto';
import { UserPasswordChangedEvent } from '../events/user-password-changed.event';
import { PasswordResetRequestedEvent } from '../events/password-reset-requested.event';
import { PasswordResetEvent } from '../events/password-reset.event';
import { AuthProviderRegistryService } from '../../core/services/auth-provider-registry.service';
import { TenantService } from '../../tenant/services/tenant.service';
import { DebugLoggerService } from '../../core/services/debug-logger.service';
import { NestAuthVerifyForgotPasswordOtpRequestDto } from '../dto/requests/verify-forgot-password-otp-request-dto';
import { NestAuthResetPasswordWithTokenRequestDto } from '../dto/requests/reset-password-with-token.request.dto';
import { NestAuthChangePasswordRequestDto } from '../dto/requests/change-password.request.dto';
import { VerifyOtpResponseDto } from '../dto/responses/verify-otp.response.dto';
import { AuthConfigService } from '../../core/services/auth-config.service';
import { BaseAuthProvider } from '../../core/providers/base-auth.provider';
import { OtpFlowService } from './otp-flow.service';
import type { MessageResponseDto } from '../../core/dto/message.response.dto';
import { hmacSha256Hex, timingSafeEqualHex } from '../../utils/has-token';
import { LoginTenantDiscoveryService, type TenantDiscoveryMatch } from './login-tenant-discovery.service';
import type { NestAuthUser as NestAuthUserEntity } from '../../user/entities/user.entity';

@Injectable()
export class PasswordService {

    constructor(
        @InjectRepository(NestAuthUser)
        private readonly userRepository: Repository<NestAuthUser>,

        private readonly authProviderRegistry: AuthProviderRegistryService,

        private readonly sessionManager: SessionManagerService,

        private readonly jwtService: JwtService,

        private readonly eventEmitter: EventEmitter2,

        private readonly tenantService: TenantService,

        private readonly debugLogger: DebugLoggerService,

        private readonly authConfigService: AuthConfigService,

        private readonly otpFlow: OtpFlowService,

        private readonly tenantDiscovery: LoginTenantDiscoveryService,
    ) { }

    /** Forgot password without a tenant (`tenant.discoverOnLogin.passwordReset`) applies to this request. */
    private resetWithoutTenant(tenantId?: string | null): boolean {
        return !tenantId && this.tenantDiscovery.options()?.passwordReset === true;
    }

    private resetProvider(email?: string, phone?: string): BaseAuthProvider {
        let provider: BaseAuthProvider | null = null;
        if (phone) provider = this.authProviderRegistry.getProvider(PHONE_AUTH_PROVIDER);
        else if (email) provider = this.authProviderRegistry.getProvider(EMAIL_AUTH_PROVIDER);
        else {
            throw new BadRequestException({
                message: 'Either email or phone must be provided',
                code: ERROR_CODES.EMAIL_OR_PHONE_REQUIRED,
            });
        }
        if (!provider || !provider.enabled) {
            throw new BadRequestException({
                message: 'Phone or email authentication is not enabled',
                code: ERROR_CODES.PROVIDER_NOT_FOUND,
            });
        }
        return provider;
    }

    /** Distinct accounts of the matches, in match order. */
    private distinctUsers(matches: TenantDiscoveryMatch[]): NestAuthUserEntity[] {
        const seen = new Set<string>();
        return matches.map((m) => m.user).filter((u) => (seen.has(u.id) ? false : (seen.add(u.id), true)));
    }

    /**
     * `forgot-password` with no tenant: ONE code, valid for every account of the
     * email / phone, and ONE `PASSWORD_RESET_REQUESTED` event (so one message).
     * Answers the same whether or not any account exists.
     */
    private async forgotPasswordWithoutTenant(input: NestAuthForgotPasswordRequestDto) {
        const generic = { message: 'If the account exists, a password reset code has been sent' };
        const { email, phone } = input;
        const provider = this.resetProvider(email, phone);
        const guard = await this.tenantDiscovery.resolveGuard(undefined);
        const matches = await this.tenantDiscovery.discoverForPasswordReset(provider, (email || phone)!, guard);
        const users = this.distinctUsers(matches);
        if (!users.length) return generic;

        const options = AuthConfigService.getOptions();
        let plainCode: string | undefined;
        let firstOtp: any;
        for (const user of users) {
            const created = await this.otpFlow.createOtp({
                userId: user.id,
                type: NestAuthOTPTypeEnum.PASSWORD_RESET,
                otpOptions: options.otp,
                replaceExisting: true,
                plainCode,
            });
            plainCode ??= created.plainCode;
            firstOtp ??= created.entity;
        }

        await this.eventEmitter.emitAsync(
            NestAuthEvents.PASSWORD_RESET_REQUESTED,
            new PasswordResetRequestedEvent({
                user: users[0],
                tenantId: undefined,
                input,
                otp: firstOtp,
                code: plainCode!,
                provider,
                users,
                tenantIds: matches.map((m) => m.tenant.id),
            }),
        );
        return generic;
    }

    /**
     * `verify-forgot-password-otp` with no tenant: prove the code for every
     * account of the email / phone. One tenant answers a reset token as usual;
     * several answer `requiresTenantSelection` with a reset token per tenant —
     * shown only to someone who could read the code.
     */
    private async verifyForgotPasswordOtpWithoutTenant(
        input: NestAuthVerifyForgotPasswordOtpRequestDto,
    ): Promise<VerifyOtpResponseDto> {
        const { email, phone, code } = input;
        const provider = this.resetProvider(email, phone);
        const guard = await this.tenantDiscovery.resolveGuard(undefined);
        const matches = await this.tenantDiscovery.discoverForPasswordReset(provider, (email || phone)!, guard);
        const users = this.distinctUsers(matches);

        const proven = new Set<string>();
        let firstError: unknown;
        for (const user of users) {
            try {
                await this.otpFlow.validateAndConsume({ userId: user.id, type: NestAuthOTPTypeEnum.PASSWORD_RESET, code });
                proven.add(user.id);
            } catch (error) {
                firstError ??= error;
            }
        }
        if (!proven.size) {
            if (firstError) throw firstError;
            throw new BadRequestException({
                message: 'Invalid reset request',
                code: ERROR_CODES.PASSWORD_RESET_INVALID_REQUEST,
            });
        }

        const provenMatches = matches.filter((m) => proven.has(m.user.id));
        const tokens = new Map<string, string>();
        for (const m of provenMatches) {
            if (!tokens.has(m.tenant.id)) tokens.set(m.tenant.id, await this.issueResetToken(m.user.id, m.tenant.id));
        }

        if (provenMatches.length === 1) {
            return { message: 'OTP verified successfully', resetToken: tokens.get(provenMatches[0].tenant.id) };
        }
        const options = await this.tenantDiscovery.describe(provenMatches.map((m) => m.tenant));
        return {
            message: 'Choose the account to reset',
            requiresTenantSelection: true,
            tenants: options.map((o) => ({ ...o, resetToken: tokens.get(o.id)! })),
        };
    }

    /** A reset token for one account, bound to its current password hash (single use). */
    private async issueResetToken(userId: string, tenantId: string | null): Promise<string> {
        const user = await this.userRepository.findOne({ where: { id: userId }, select: { id: true, passwordHash: true } });
        if (!user) {
            throw new BadRequestException({
                message: 'User not found',
                code: ERROR_CODES.USER_NOT_FOUND,
            });
        }
        const passwordHashPrefix = user.passwordHash ? this.resetSignature(user.passwordHash) : '';
        return this.jwtService.generatePasswordResetToken({
            userId: user.id,
            passwordHashPrefix,
            tenantId,
            type: 'password-reset',
        });
    }

    get mfaConfig() {
        return AuthConfigService.getOptions().mfa || {};
    }

    private handleError(error: Error, context: 'password_reset' | 'password_change') {
        const config = this.authConfigService.getConfig();
        if (config.errorHandler) {
            const result = config.errorHandler(error, context);
            if (result) {
                throw result;
            }
        }
    }

    /**
     * Single-use signature for a password-reset token: HMAC over the FULL current
     * password hash. Because the hash changes when the password is reset, any
     * previously-issued reset token (which carries the old signature) is
     * automatically invalidated — making the token effectively single-use.
     */
    private resetSignature(passwordHash: string): string {
        const secret = AuthConfigService.getOptions().session?.jwt?.secret;
        if (!secret) {
            throw new Error('Missing session.jwt.secret');
        }
        return hmacSha256Hex(secret, passwordHash || '');
    }


    async changePassword(input: NestAuthChangePasswordRequestDto): Promise<MessageResponseDto> {
        this.debugLogger.logFunctionEntry('changePassword', 'PasswordService');

        try {
            const currentUser = await RequestContext.currentUser();

            if (!currentUser?.id) {
                throw new UnauthorizedException({
                    message: 'User not found',
                    code: ERROR_CODES.USER_NOT_FOUND,
                });
            }

            // Note: 'roles' is NOT a relation on NestAuthUser (access is via
            // userAccesses) — requesting it threw "Relation not found" → 500.
            // We also must explicitly select `passwordHash` (select: false) so
            // validatePassword can verify the current password without relying
            // on the brittle BaseEntity.createQueryBuilder fallback.
            const user = await this.userRepository.findOne({
                where: { id: currentUser.id },
                select: { id: true, email: true, phone: true, passwordHash: true },
            });

            if (!user) {
                throw new UnauthorizedException({
                    message: 'User not found',
                    code: ERROR_CODES.USER_NOT_FOUND,
                });
            }

            // An account without a password (passkey, one-time code or social
            // sign-in only) has no current password to check: say so plainly.
            if (!user.passwordHash) {
                throw new BadRequestException({
                    message: 'This account has no password. Use "forgot password" to set one.',
                    code: ERROR_CODES.PASSWORD_NOT_SET,
                });
            }

            const isValid = await user.validatePassword(input.currentPassword);
            if (!isValid) {
                throw new BadRequestException({
                    message: 'Current password is incorrect',
                    code: ERROR_CODES.CURRENT_PASSWORD_INCORRECT,
                });
            }

            if (input.currentPassword === input.newPassword) {
                throw new BadRequestException({
                    message: 'New password must be different from the current password',
                    code: ERROR_CODES.NEW_PASSWORD_SAME_AS_CURRENT,
                });
            }

            await user.setPassword(input.newPassword);
            user.mustChangePassword = false; // a successful change clears the force-change flag
            await this.userRepository.save(user);

            // Default: sign out every OTHER device; the one that changed the
            // password stays signed in (password.revokeSessionsOnChange).
            const mode = this.authConfigService.getConfig().password?.revokeSessionsOnChange ?? 'others';
            const currentSessionId = RequestContext.currentSession()?.id;
            if (mode === 'all' || (mode === 'others' && !currentSessionId)) {
                await this.sessionManager.revokeAllUserSessions(user.id, 'password_change');
            } else if (mode === 'others') {
                await this.sessionManager.revokeOtherSessions(user.id, currentSessionId!, 'password_change');
            }


            await this.eventEmitter.emitAsync(
                NestAuthEvents.PASSWORD_CHANGED,
                new UserPasswordChangedEvent({
                    user,
                    initiatedBy: 'user'
                })
            );

            return { message: 'Password changed successfully' };

        } catch (error) {
            this.debugLogger.logError(error, 'changePassword');
            this.handleError(error, 'password_change');
            throw error;
        }
    }

    async forgotPassword(input: NestAuthForgotPasswordRequestDto) {
        this.debugLogger.logFunctionEntry('forgotPassword', 'PasswordService', { email: input.email, phone: input.phone });

        try {
            if (this.resetWithoutTenant(input?.tenantId)) {
                const result = await this.forgotPasswordWithoutTenant(input);
                this.debugLogger.logFunctionExit('forgotPassword', 'PasswordService');
                return result;
            }

            const { email, phone } = input;
            let { tenantId = null } = input;

            tenantId = await this.tenantService.resolveTenantId(tenantId);
            let provider: BaseAuthProvider | null = null;

            if (phone) {
                provider = this.authProviderRegistry.getProvider(PHONE_AUTH_PROVIDER);
            } else if (email) {
                provider = this.authProviderRegistry.getProvider(EMAIL_AUTH_PROVIDER);
            } else {
                throw new BadRequestException({
                    message: 'Either email or phone must be provided',
                    code: ERROR_CODES.EMAIL_OR_PHONE_REQUIRED,
                });
            }

            if (!provider) {
                throw new BadRequestException({
                    message: 'Phone or email authentication is not enabled',
                    code: ERROR_CODES.PROVIDER_NOT_FOUND,
                });
            }

            if (!provider.enabled) {
                const type = email ? 'Email' : 'Phone';
                throw new BadRequestException({
                    message: `${type} authentication is not enabled`,
                    code: ERROR_CODES.PROVIDER_NOT_FOUND,
                });
            }

            // Scope by the resolved tenant — in ISOLATED mode the same email is a
            // distinct account per tenant, so an unscoped lookup could target the
            // wrong account.
            const identity = await provider.findIdentity(email || phone, tenantId ?? undefined);

            if (!identity) {
                return { message: 'If the account exists, a password reset code has been sent' };
            }

            const options = AuthConfigService.getOptions();

            const { entity: otpEntity, plainCode } = await this.otpFlow.createOtp({
                userId: identity.user!.id,
                type: NestAuthOTPTypeEnum.PASSWORD_RESET,
                otpOptions: options.otp,
                replaceExisting: true,
            });

            await this.eventEmitter.emitAsync(
                NestAuthEvents.PASSWORD_RESET_REQUESTED,
                new PasswordResetRequestedEvent({
                    user: identity.user,
                    tenantId,
                    input,
                    otp: otpEntity,
                    code: plainCode,
                    provider,
                })
            );

            this.debugLogger.logFunctionExit('forgotPassword', 'PasswordService');
            // Return the SAME generic message as the "account not found" branch
            // above so the response shape can't be used to enumerate accounts.
            return { message: 'If the account exists, a password reset code has been sent' };

        } catch (error) {
            this.debugLogger.logError(error, 'forgotPassword');
            this.handleError(error, 'password_reset');
            throw error;
        }
    }

    async verifyForgotPasswordOtp(input: NestAuthVerifyForgotPasswordOtpRequestDto): Promise<VerifyOtpResponseDto> {
        this.debugLogger.logFunctionEntry('verifyForgotPasswordOtp', 'PasswordService');
        try {
            if (this.resetWithoutTenant(input?.tenantId)) {
                const result = await this.verifyForgotPasswordOtpWithoutTenant(input);
                this.debugLogger.logFunctionExit('verifyForgotPasswordOtp', 'PasswordService');
                return result;
            }

            const { email, phone, code, tenantId } = input;
            // Resolve to the concrete tenant so the lookup is correct in ISOLATED
            // mode (same email = distinct account per tenant) and so the reset
            // token carries the right tenantId.
            const resolvedTenantId = await this.tenantService.resolveTenantId(tenantId ?? null);

            if (!email && !phone) {
                throw new BadRequestException({
                    message: 'Either email or phone must be provided',
                    code: ERROR_CODES.EMAIL_OR_PHONE_REQUIRED,
                });
            }

            let provider: BaseAuthProvider | null = null;
            if (phone) provider = this.authProviderRegistry.getProvider(PHONE_AUTH_PROVIDER);
            else if (email) provider = this.authProviderRegistry.getProvider(EMAIL_AUTH_PROVIDER);

            if (!provider) {
                throw new BadRequestException({
                    message: 'Phone or email authentication is not enabled',
                    code: ERROR_CODES.PROVIDER_NOT_FOUND,
                });
            }

            const identity = await provider.findIdentity((email || phone)!, resolvedTenantId ?? undefined);

            if (!identity) {
                throw new BadRequestException({
                    message: 'Invalid reset request',
                    code: ERROR_CODES.PASSWORD_RESET_INVALID_REQUEST,
                });
            }

            const userId = identity.user?.id;
            if (!userId) {
                throw new BadRequestException({
                    message: 'Invalid reset request',
                    code: ERROR_CODES.PASSWORD_RESET_INVALID_REQUEST,
                });
            }

            await this.otpFlow.validateAndConsume({
                userId,
                type: NestAuthOTPTypeEnum.PASSWORD_RESET,
                code,
            });

            // Signed over the FULL password hash, so the token is single use.
            const resetToken = await this.issueResetToken(userId, resolvedTenantId);

            this.debugLogger.logFunctionExit('verifyForgotPasswordOtp', 'PasswordService');
            return {
                message: 'OTP verified successfully',
                resetToken
            };
        } catch (error) {
            this.debugLogger.logError(error, 'verifyForgotPasswordOtp');
            this.handleError(error, 'password_reset');
            throw error;
        }
    }

    async resetPasswordWithToken(input: NestAuthResetPasswordWithTokenRequestDto) {
        this.debugLogger.logFunctionEntry('resetPasswordWithToken', 'PasswordService', { token: '***' });

        try {
            const { token, newPassword } = input;

            let decoded: any;
            try {
                decoded = await this.jwtService.verifyPasswordResetToken(token);
            } catch (error) {
                throw new BadRequestException({
                    message: 'Invalid or expired reset token',
                    code: ERROR_CODES.PASSWORD_RESET_TOKEN_INVALID,
                });
            }

            if (decoded.type !== 'password-reset') {
                throw new BadRequestException({
                    message: 'Invalid token type',
                    code: ERROR_CODES.PASSWORD_RESET_TOKEN_INVALID,
                });
            }

            const user = await this.userRepository.findOne({
                where: { id: decoded.userId }
            });

            if (!user) {
                throw new BadRequestException({
                    message: 'User not found',
                    code: ERROR_CODES.USER_NOT_FOUND,
                });
            }

            // passwordHash is select:false — fetch it explicitly to verify the
            // single-use signature embedded in the reset token.
            const withHash = await this.userRepository.findOne({
                where: { id: decoded.userId },
                select: { id: true, passwordHash: true },
            });
            const currentSignature = withHash?.passwordHash ? this.resetSignature(withHash.passwordHash) : '';
            if (!timingSafeEqualHex(String(decoded.passwordHashPrefix || ''), currentSignature)) {
                throw new BadRequestException({
                    message: 'Reset token is no longer valid',
                    code: ERROR_CODES.PASSWORD_RESET_TOKEN_INVALID,
                });
            }

            await user.setPassword(newPassword);
            user.mustChangePassword = false; // setting a new password clears the force-change flag
            await this.userRepository.save(user);

            // Invalidate all existing sessions after a password reset — account
            // recovery must log out any attacker holding a live session.
            await this.sessionManager.revokeAllUserSessions(user.id, 'password_change');

            await this.eventEmitter.emitAsync(
                NestAuthEvents.PASSWORD_RESET,
                new PasswordResetEvent({
                    user,
                    tenantId: RequestContext.currentTenantId(),
                    input: { token, newPassword } as any,
                })
            );

            this.debugLogger.logFunctionExit('resetPasswordWithToken', 'PasswordService');
            return true;
        } catch (error) {
            this.debugLogger.logError(error, 'resetPasswordWithToken');
            this.handleError(error, 'password_reset');
            throw error;
        }
    }
}
