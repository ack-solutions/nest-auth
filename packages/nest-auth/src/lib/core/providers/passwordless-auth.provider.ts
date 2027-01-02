import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Equal, Repository } from 'typeorm';
import { NestAuthUser } from '../../user/entities/user.entity';
import { NestAuthIdentity } from '../../user/entities/identity.entity';
import { AuthProviderUser, BaseAuthProvider } from './base-auth.provider';
import {
    EMAIL_AUTH_PROVIDER,
    ERROR_CODES,
    PASSWORDLESS_AUTH_PROVIDER,
    PHONE_AUTH_PROVIDER,
} from '../../auth.constants';
import { normalizedEmail, normalizedPhone } from '../../utils';
import { NestAuthOTP } from '../../auth/entities/otp.entity';
import { NestAuthOTPTypeEnum } from '@ackplus/nest-auth-contracts';
import { validateAndConsumeOtp } from '../../auth/services/otp-flow.service';
import { PasswordlessOtpCredentialsDto } from '../../auth/dto/credentials/passwordless-otp-credentials.dto';

/** What a passwordless code is bound to: the channel and the contact it was sent to. */
export function passwordlessBinding(channel: 'email' | 'sms', identifier: string): string {
    const contact = channel === 'email' ? normalizedEmail(identifier.trim()) : normalizedPhone(identifier.trim());
    return `${channel}:${contact}`;
}

/**
 * Passwordless login (email/SMS OTP or magic link). Registered from AuthModule when
 * `passwordless.enabled` is true; use `POST /auth/login` with `providerName: 'passwordless'`.
 */
@Injectable()
export class PasswordlessAuthProvider extends BaseAuthProvider {
    providerName = PASSWORDLESS_AUTH_PROVIDER;

    protected resolveEnabled(): boolean {
        return this.options.passwordless?.enabled === true;
    }
    skipMfa = true;
    otpRepository: Repository<NestAuthOTP>;

    constructor(
        @InjectRepository(NestAuthUser)
        protected readonly userRepository: Repository<NestAuthUser>,
        @InjectRepository(NestAuthIdentity)
        protected readonly authIdentityRepository: Repository<NestAuthIdentity>,
    ) {
        super(userRepository, authIdentityRepository);

        this.otpRepository = NestAuthOTP.getRepository();
    }

    async validate(
        credentials: PasswordlessOtpCredentialsDto,
        tenantId?: string,
    ): Promise<AuthProviderUser> {
        const identifier = credentials.identifier;
        const code = credentials.code;
        if (typeof identifier !== 'string' || typeof code !== 'string') {
            throw new BadRequestException({
                message: 'identifier and code are required for passwordless OTP login',
            });
        }

        for (const ch of credentials.channels) {
            const found = await this.findIdentityForChannel(ch, identifier, tenantId);
            if (!found?.identity.user) {
                continue;
            }
            const { identity, providerUserId } = found;

            // Expiry, the wrong-try limit and the contact binding all apply: the
            // code is bound to the channel and contact it was sent to, so a code
            // sent by email cannot be presented as proof of a phone number.
            await validateAndConsumeOtp(this.otpRepository, {
                userId: identity.userId,
                type: NestAuthOTPTypeEnum.PASSWORDLESS_LOGIN,
                code,
                bindTo: passwordlessBinding(ch, providerUserId),
                maxAttempts: this.options.otp?.maxAttempts,
            });

            const user = identity.user;
            // Entering an OTP delivered to email/SMS proves channel ownership.
            // `userId` must be the user's UUID, not the email/phone.
            return {
                userId: user.id,
                email: user.email,
                phone: user.phone,
                emailVerified: ch === 'email',
                phoneVerified: ch === 'sms',
                metadata: user,
            };
        }

        throw new BadRequestException({
            message: 'Invalid verification code',
            code: ERROR_CODES.VERIFICATION_CODE_INVALID,
        });
    }


    private async findIdentityForChannel(
        channel: 'email' | 'sms',
        identifier: string,
        tenantId?: string,
    ): Promise<{ identity: NestAuthIdentity; providerUserId: string } | null> {
        if (channel === 'email') {
            const providerUserId = normalizedEmail(identifier.trim());
            if (!providerUserId) {
                return null;
            }
            const identity = await this.authIdentityRepository.findOne({
                where: {
                    provider: EMAIL_AUTH_PROVIDER,
                    providerId: providerUserId,
                    ...(tenantId ? { user: { userAccesses: { tenantId: Equal(tenantId) } } } : {}),
                },
                relations: ['user'],
            });
            return identity ? { identity, providerUserId } : null;
        }

        const providerUserId = normalizedPhone(identifier.trim());
        if (!providerUserId) {
            return null;
        }
        const identity = await this.authIdentityRepository.findOne({
            where: {
                provider: PHONE_AUTH_PROVIDER,
                providerId: providerUserId,
                ...(tenantId ? { user: { userAccesses: { tenantId: Equal(tenantId) } } } : {}),
            },
            relations: ['user'],
        });
        return identity ? { identity, providerUserId } : null;
    }


    async findIdentity(providerUserId: string, tenantId?: string): Promise<NestAuthIdentity | null> {

        let found = await this.findIdentityForChannel('email', providerUserId, tenantId);

        if (found?.identity) {
            return found.identity;
        }

        found = await this.findIdentityForChannel('sms', providerUserId, tenantId);
        if (found?.identity) {
            return found.identity;
        }
        return null;
    }

    /**
     * BUG FIX (B-11): passwordless users authenticate via their underlying
     * `email`/`phone` identities — there is no `passwordless` provider identity
     * row. The base `findIdentityByUserId` filters by `provider: this.providerName`
     * ('passwordless'), which finds nothing, so `AuthService.login`'s post-validate
     * lookup (via `findLinkedIdentity`) returned null → 401 on every passwordless
     * login. This still resolves by our real `userId` (`validate()` returns
     * `user.id`) — it only drops the provider filter — so the method stays honest
     * to its name; overriding `findIdentityByUserId` (not `findLinkedIdentity`)
     * is enough because the base `findLinkedIdentity` delegates here.
     */
    override async findIdentityByUserId(userId: string): Promise<NestAuthIdentity | null> {
        return this.authIdentityRepository.findOne({
            where: { userId },
            relations: ['user'],
            order: { createdAt: 'ASC' },
        });
    }

    getRequiredFields(): string[] {
        return ['identifier', 'code', 'channels'];
    }
}
