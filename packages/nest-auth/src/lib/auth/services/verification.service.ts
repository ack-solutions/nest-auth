import { Injectable, UnauthorizedException, BadRequestException, Logger, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { NestAuthUser } from '../../user/entities/user.entity';
import { NestAuthOTPTypeEnum, type IVerificationState, type VerificationContact } from '@ackplus/nest-auth-contracts';
import { ERROR_CODES, NestAuthEvents } from '../../auth.constants';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContext } from '../../request-context/request-context';
import { DebugLoggerService } from '../../core/services/debug-logger.service';
import { OtpFlowService } from './otp-flow.service';
import { NestAuthSendEmailVerificationRequestDto } from '../dto/requests/send-email-verification.request.dto';
import { NestAuthVerifyEmailRequestDto } from '../dto/requests/verify-email.request.dto';
import { NestAuthSendPhoneVerificationRequestDto } from '../dto/requests/send-phone-verification.request.dto';
import { NestAuthVerifyPhoneRequestDto } from '../dto/requests/verify-phone.request.dto';
import { AuthConfigService } from '../../core/services/auth-config.service';
import { JwtService } from '../../core/services/jwt.service';
import { EmailVerificationRequestedEvent } from '../events/email-verification-requested.event';
import { PhoneVerificationRequestedEvent } from '../events/phone-verification-requested.event';
import { hmacSha256Hex, timingSafeEqualHex } from '../../utils/has-token';
import { evaluateVerification, verificationPolicyOf } from './verification-policy';

type VerificationErrorContext = 'signup';

/** `type` of a verification token, so no other token is ever accepted as one. */
const VERIFICATION_TOKEN_TYPE = 'contact-verification';
const DEFAULT_VERIFICATION_TOKEN_TTL = '1h';

interface VerificationTokenClaims extends Record<string, unknown> {
    sub: string;
    tid?: string | null;
    /** HMAC of the email / phone at issue time; a change voids the token. */
    e?: string | null;
    p?: string | null;
}

/** Per-contact wording, codes, OTP type and events — everything else is shared. */
const CONTACTS = {
    email: {
        otpType: NestAuthOTPTypeEnum.EMAIL_VERIFICATION,
        missing: { message: 'User does not have an email address', code: ERROR_CODES.NO_EMAIL_ADDRESS },
        already: { message: 'Email is already verified', code: ERROR_CODES.EMAIL_ALREADY_VERIFIED },
        requested: NestAuthEvents.EMAIL_VERIFICATION_REQUESTED,
        verified: NestAuthEvents.EMAIL_VERIFIED,
        sent: 'Verification email sent successfully',
        done: 'Email verified successfully',
    },
    phone: {
        otpType: NestAuthOTPTypeEnum.PHONE_VERIFICATION,
        missing: { message: 'User does not have a phone number', code: ERROR_CODES.NO_PHONE_NUMBER },
        already: { message: 'Phone number is already verified', code: ERROR_CODES.PHONE_ALREADY_VERIFIED },
        requested: NestAuthEvents.PHONE_VERIFICATION_REQUESTED,
        verified: NestAuthEvents.PHONE_VERIFIED,
        sent: 'Verification SMS sent successfully',
        done: 'Phone verified successfully',
    },
} as const;

/**
 * Email and phone verification — one engine for both contacts.
 *
 * Who is verifying is decided by the CALLER, never by an id in a request body:
 * - the HTTP routes use the signed-in user, or a short-lived
 *   `verificationToken` (from signup, or {@link issueVerificationToken}) when
 *   there is no session;
 * - {@link sendVerificationCode} / {@link confirmVerificationCode} take a user id
 *   for server code that has already decided the user may verify (e.g. after
 *   its own registration or invitation check).
 *
 * Codes reuse the OTP engine (hashed, expiring, attempt-capped, single use) and
 * are bound to the email / phone they were sent to, so changing the contact
 * voids every code and token issued for the old one.
 */
@Injectable()
export class VerificationService implements OnModuleInit {
    private static readonly logger = new Logger('VerificationService');

    constructor(
        @InjectRepository(NestAuthUser)
        private readonly userRepository: Repository<NestAuthUser>,

        private readonly eventEmitter: EventEmitter2,

        private readonly debugLogger: DebugLoggerService,

        private readonly authConfigService: AuthConfigService,

        private readonly otpFlow: OtpFlowService,

        private readonly jwtService: JwtService,
    ) { }

    /** Fail fast on a conflicting policy, and warn about one that can strand users. */
    onModuleInit(): void {
        const config = this.authConfigService.getConfig();
        const { policy } = verificationPolicyOf(config);
        const emailOn = config.emailAuth?.enabled !== false;
        const phoneOn = config.phoneAuth?.enabled === true;
        if ((policy === 'email' || policy === 'all') && !emailOn) {
            VerificationService.logger.warn(
                `registration.verification requires a verified email, but emailAuth is disabled: users without an email ` +
                `can't meet it until your app collects one (see verification.missing).`,
            );
        }
        if ((policy === 'phone' || policy === 'all') && !phoneOn) {
            VerificationService.logger.warn(
                `registration.verification requires a verified phone, but phoneAuth is not enabled: users without a phone ` +
                `can't meet it until your app collects one (see verification.missing).`,
            );
        }
    }

    private handleError(error: Error, context: VerificationErrorContext) {
        const config = this.authConfigService.getConfig();
        if (config.errorHandler) {
            const result = config.errorHandler(error, context);
            if (result) {
                throw result;
            }
        }
    }

    // ------------------------------------------------------------------
    // Shared engine
    // ------------------------------------------------------------------

    /**
     * Send a verification code to the user's email or phone. Server-side
     * entry point: your code is the authorization — call it only for a user
     * your own registration / invitation check has accepted.
     */
    async sendVerificationCode(userId: string, contact: VerificationContact, tenantId?: string | null): Promise<{ message: string }> {
        const user = await this.loadUser(userId);
        return this.send(user, contact, tenantId ?? RequestContext.currentTenantId());
    }

    /**
     * Check a verification code and mark the contact verified (sets
     * `emailVerifiedAt` / `phoneVerifiedAt`, emits `EMAIL_VERIFIED` /
     * `PHONE_VERIFIED`). Same rules as the routes: expiry, attempt cap,
     * single use, bound to the current email / phone.
     */
    async confirmVerificationCode(userId: string, contact: VerificationContact, code: string, tenantId?: string | null): Promise<{ message: string }> {
        const user = await this.loadUser(userId);
        return this.confirm(user, contact, code, tenantId ?? RequestContext.currentTenantId());
    }

    /**
     * A short-lived token that lets the holder send and check verification
     * codes for THIS user without a session — hand it to the client after your
     * own check (signup returns one itself when it issues no session). Bound to
     * the user's current email and phone: changing either voids it.
     */
    async issueVerificationToken(userId: string, options?: { tenantId?: string | null; expiresIn?: string | number }): Promise<string> {
        const user = await this.loadUser(userId);
        const claims: VerificationTokenClaims = {
            sub: user.id,
            tid: options?.tenantId ?? RequestContext.currentTenantId() ?? null,
            e: user.email ? this.contactHash(user.email) : null,
            p: user.phone ? this.contactHash(user.phone) : null,
        };
        return this.jwtService.generatePurposeToken({ type: VERIFICATION_TOKEN_TYPE, ...claims }, options?.expiresIn ?? DEFAULT_VERIFICATION_TOKEN_TTL);
    }

    /**
     * The user's verification state against the policy, or `undefined` when
     * the deployment has none.
     */
    stateOf(user: Pick<NestAuthUser, 'email' | 'phone' | 'emailVerifiedAt' | 'phoneVerifiedAt' | 'createdAt'>): IVerificationState | undefined {
        return verificationStateOf(this.authConfigService.getConfig(), user);
    }

    /**
     * `registration.verification.sendOnSignup`: send the code(s) the new user
     * still needs. Never throws — a delivery failure is logged and the user can
     * request a new code. Returns the contacts a code went to.
     */
    async sendOnSignup(user: NestAuthUser, preferred: VerificationContact | undefined, tenantId?: string | null): Promise<VerificationContact[]> {
        const config = this.authConfigService.getConfig();
        const resolved = verificationPolicyOf(config);
        if (!resolved.sendOnSignup || resolved.policy === 'none') return [];
        const state = this.stateOf(user);
        if (!state?.required || !state.pending.length) return [];

        // `any` needs one contact: send to the one the user signed up with.
        let targets = state.pending;
        if (resolved.policy === 'any') {
            targets = [preferred && state.pending.includes(preferred) ? preferred : state.pending[0]];
        }

        const sent: VerificationContact[] = [];
        for (const contact of targets) {
            try {
                await this.send(user, contact, tenantId ?? null);
                sent.push(contact);
            } catch (error) {
                VerificationService.logger.warn(
                    `Signup verification ${contact} code for user ${user.id} was not delivered; the user can request a new one. ` +
                    `${(error as Error)?.message ?? error}`,
                );
            }
        }
        return sent;
    }

    private async send(user: NestAuthUser, contact: VerificationContact, tenantId: string | null | undefined): Promise<{ message: string }> {
        const spec = CONTACTS[contact];
        const value = this.contactValue(user, contact);
        if (!value) throw new BadRequestException(spec.missing);
        if (this.isVerified(user, contact)) throw new BadRequestException(spec.already);

        const { entity: otp, plainCode: code } = await this.otpFlow.createOtp({
            userId: user.id,
            type: spec.otpType,
            replaceExisting: true,
            bindTo: this.contactBinding(contact, value),
        });

        const payload = { user, tenantId: tenantId ?? undefined, otp, code };
        await this.eventEmitter.emitAsync(
            spec.requested,
            contact === 'email' ? new EmailVerificationRequestedEvent(payload) : new PhoneVerificationRequestedEvent(payload),
        );
        return { message: spec.sent };
    }

    private async confirm(user: NestAuthUser, contact: VerificationContact, code: string, tenantId: string | null | undefined): Promise<{ message: string }> {
        const spec = CONTACTS[contact];
        const value = this.contactValue(user, contact);
        if (!value) throw new BadRequestException(spec.missing);
        if (this.isVerified(user, contact)) throw new BadRequestException(spec.already);

        await this.otpFlow.validateAndConsume({
            userId: user.id,
            type: spec.otpType,
            code,
            bindTo: this.contactBinding(contact, value),
        });

        if (contact === 'email') user.emailVerifiedAt = new Date();
        else user.phoneVerifiedAt = new Date();
        await this.userRepository.save(user);

        await this.eventEmitter.emitAsync(spec.verified, { user, tenantId: tenantId ?? undefined });
        return { message: spec.done };
    }

    // ------------------------------------------------------------------
    // HTTP routes (session or verificationToken)
    // ------------------------------------------------------------------

    async sendEmailVerification(input: NestAuthSendEmailVerificationRequestDto): Promise<{ message: string }> {
        return this.route('sendEmailVerification', input, 'email', (user, tenantId) => this.send(user, 'email', tenantId));
    }

    async verifyEmail(input: NestAuthVerifyEmailRequestDto): Promise<{ message: string }> {
        return this.route('verifyEmail', input, 'email', (user, tenantId) => this.confirm(user, 'email', input?.code, tenantId));
    }

    async sendPhoneVerification(input: NestAuthSendPhoneVerificationRequestDto): Promise<{ message: string }> {
        return this.route('sendPhoneVerification', input, 'phone', (user, tenantId) => this.send(user, 'phone', tenantId));
    }

    async verifyPhone(input: NestAuthVerifyPhoneRequestDto): Promise<{ message: string }> {
        return this.route('verifyPhone', input, 'phone', (user, tenantId) => this.confirm(user, 'phone', input?.code, tenantId));
    }

    private async route(
        name: string,
        input: { verificationToken?: string } | undefined,
        contact: VerificationContact,
        run: (user: NestAuthUser, tenantId: string | null) => Promise<{ message: string }>,
    ): Promise<{ message: string }> {
        this.debugLogger.logFunctionEntry(name, 'VerificationService');
        try {
            const { user, tenantId } = await this.resolveSubject(input?.verificationToken, contact);
            const result = await run(user, tenantId);
            this.debugLogger.logFunctionExit(name, 'VerificationService');
            return result;
        } catch (error) {
            this.debugLogger.logError(error, name);
            this.handleError(error as Error, 'signup');
            throw error;
        }
    }

    /**
     * The user a route acts for: the signed-in user, else the holder of a valid
     * `verificationToken`. Both present must agree. Never an id from the body.
     */
    private async resolveSubject(
        verificationToken: string | undefined,
        contact: VerificationContact,
    ): Promise<{ user: NestAuthUser; tenantId: string | null }> {
        const sessionUserId = RequestContext.currentUserId();
        const token = typeof verificationToken === 'string' && verificationToken ? verificationToken : undefined;

        if (!sessionUserId && !token) {
            throw new UnauthorizedException({ message: 'User not authenticated', code: ERROR_CODES.UNAUTHORIZED });
        }

        if (!token) {
            const user = await this.userRepository.findOne({ where: { id: sessionUserId! } });
            if (!user) throw new UnauthorizedException({ message: 'User not found', code: ERROR_CODES.USER_NOT_FOUND });
            return { user, tenantId: RequestContext.currentTenantId() };
        }

        const invalid = () => new UnauthorizedException({
            message: 'This verification link has expired. Please request a new one.',
            code: ERROR_CODES.VERIFICATION_TOKEN_INVALID,
        });
        const claims = await this.jwtService.verifyPurposeToken<VerificationTokenClaims>(token, VERIFICATION_TOKEN_TYPE);
        if (!claims?.sub || typeof claims.sub !== 'string') throw invalid();
        if (sessionUserId && sessionUserId !== claims.sub) throw invalid();

        const user = await this.userRepository.findOne({ where: { id: claims.sub } });
        if (!user || user.isActive === false) throw invalid();

        // Bound to the contact it was issued for: a changed email / phone voids it.
        const issued = contact === 'email' ? claims.e : claims.p;
        const value = this.contactValue(user, contact);
        if (!issued || !value || !timingSafeEqualHex(issued, this.contactHash(value))) throw invalid();

        return { user, tenantId: (claims.tid as string | null) ?? RequestContext.currentTenantId() };
    }

    // ------------------------------------------------------------------

    private async loadUser(userId: string): Promise<NestAuthUser> {
        const user = userId ? await this.userRepository.findOne({ where: { id: userId } }) : null;
        if (!user) {
            throw new BadRequestException({ message: 'User not found', code: ERROR_CODES.USER_NOT_FOUND });
        }
        return user;
    }

    private contactValue(user: NestAuthUser, contact: VerificationContact): string | null {
        const value = contact === 'email' ? user.email : user.phone;
        return value ? String(value).trim() : null;
    }

    private isVerified(user: NestAuthUser, contact: VerificationContact): boolean {
        return contact === 'email' ? !!user.emailVerifiedAt : !!user.phoneVerifiedAt;
    }

    /** What an OTP is bound to: the contact kind and its normalised value. */
    private contactBinding(contact: VerificationContact, value: string): string {
        return `${contact}:${value.toLowerCase()}`;
    }

    private contactHash(value: string): string {
        const opts = AuthConfigService.getOptions();
        const secret = opts.otp?.secret || opts.session?.jwt?.secret || '';
        return hmacSha256Hex(secret, `verification-contact:${String(value).trim().toLowerCase()}`);
    }
}

/**
 * A user's verification state against the deployment's policy (or `undefined`
 * when there is none). Pure — used by responses, `/me` and the guard's 403.
 */
export function verificationStateOf(
    options: ReturnType<AuthConfigService['getConfig']>,
    user: Pick<NestAuthUser, 'email' | 'phone' | 'emailVerifiedAt' | 'phoneVerifiedAt' | 'createdAt'> | null | undefined,
): IVerificationState | undefined {
    const resolved = verificationPolicyOf(options);
    if (resolved.policy === 'none' || !user) return undefined;
    return evaluateVerification(resolved, {
        email: user.email,
        phone: user.phone,
        emailVerified: !!user.emailVerifiedAt,
        phoneVerified: !!user.phoneVerifiedAt,
        createdAt: user.createdAt,
    });
}
