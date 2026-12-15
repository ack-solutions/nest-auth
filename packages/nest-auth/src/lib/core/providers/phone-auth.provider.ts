import { Injectable, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { NestAuthUser } from '../../user/entities/user.entity';
import { NestAuthIdentity } from '../../user/entities/identity.entity';
import { burnPasswordCheck } from '../../utils/password-timing.util';
import { BaseAuthProvider, LinkUserWith } from './base-auth.provider';
import { PHONE_AUTH_PROVIDER, ERROR_CODES } from '../../auth.constants';
import { PhoneCredentialsDto } from '../../auth/dto/credentials/phone-credentials.dto';
import { normalizedPhone } from '../../utils';

@Injectable()
export class PhoneAuthProvider extends BaseAuthProvider {
    providerName = PHONE_AUTH_PROVIDER;

    /** `tenant.discoverOnLogin`: the password is checked against each tenant account. */
    override readonly tenantDiscovery = 'password' as const;

    /** The identity `providerId` values this login identifier may be stored under. */
    override discoveryProviderIds(credentials: any): string[] {
        const raw = typeof credentials?.phone === 'string' ? credentials.phone.trim() : '';
        const norm = normalizedPhone(raw);
        return Array.from(new Set([norm, raw].filter((v): v is string => !!v)));
    }

    protected resolveEnabled(): boolean {
        return this.options.phoneAuth?.enabled === true;
    }

    constructor(
        @InjectRepository(NestAuthUser)
        protected readonly userRepository: Repository<NestAuthUser>,
        @InjectRepository(NestAuthIdentity)
        protected readonly authIdentityRepository: Repository<NestAuthIdentity>,
    ) {
        super(userRepository, authIdentityRepository);

    }

    async findIdentity(providerUserId: string, tenantId?: string): Promise<NestAuthIdentity | null> {
        const phoneNorm = normalizedPhone(providerUserId);
        if (phoneNorm) {
            const normalizedIdentity = await super.findIdentity(phoneNorm, tenantId);
            if (normalizedIdentity) return normalizedIdentity;
        }
        return super.findIdentity(providerUserId, tenantId);
    }

    async validate(credentials: PhoneCredentialsDto, tenantId?: string) {
        // Scope by tenant (parity with EmailAuthProvider) so ISOLATED-mode logins
        // resolve the correct per-tenant account when the same phone exists in
        // more than one tenant.
        const identity = await this.findIdentity(credentials.phone, tenantId);

        if (!identity?.user) {
            // Pay for a password check anyway, so a missing account answers as
            // slowly as a wrong password (no account enumeration by timing).
            await burnPasswordCheck(credentials.password);
            throw new UnauthorizedException({ message: 'Invalid credentials', code: ERROR_CODES.INVALID_CREDENTIALS });
        }

        // `passwordHash` is `select: false` on NestAuthUser, so the relation
        // loaded by findIdentity doesn't include it. Load explicitly here.
        // (Mirrors the fix in email-auth.provider.ts.)
        const userWithHash = await this.userRepository.findOne({
            where: { id: identity.user.id },
            select: { id: true, passwordHash: true },
        });

        if (!userWithHash?.passwordHash) {
            await burnPasswordCheck(credentials.password);
            throw new UnauthorizedException({ message: 'Invalid credentials', code: ERROR_CODES.INVALID_CREDENTIALS });
        }
        identity.user.passwordHash = userWithHash.passwordHash;

        if (!(await identity.user.validatePassword(credentials.password))) {
            throw new UnauthorizedException({ message: 'Invalid credentials', code: ERROR_CODES.INVALID_CREDENTIALS });
        }

        return {
            userId: identity.user?.id,
            phone: identity.user?.phone || '',
            metadata: identity.user,
        };
    }

    getRequiredFields(): string[] {
        return ['phone', 'password'];
    }

    async linkToUser(userId: string, providerUserId: string, metadata?: Record<string, any>): Promise<void> {
        const phoneNorm = normalizedPhone(providerUserId);
        return super.linkToUser(userId, phoneNorm || providerUserId, metadata);
    }

    override linkUserWith(): LinkUserWith {
        return 'phone';
    }
}
