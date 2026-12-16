import type { IVerificationState, VerificationContact, VerificationPolicy } from '@ackplus/nest-auth-contracts';
import type { IAuthModuleOptions } from '../../core/interfaces/auth-module-options.interface';
import { ERROR_CODES } from '../../auth.constants';

const POLICIES: VerificationPolicy[] = ['none', 'email', 'phone', 'any', 'all'];

/** The deployment's contact-verification policy, resolved once from the options. */
export interface ResolvedVerificationPolicy {
    policy: VerificationPolicy;
    /** Accounts created before this are not required to verify. */
    appliesFrom: Date | null;
    sendOnSignup: boolean;
}

/** What the policy needs to know about a user. */
export interface VerificationSubject {
    email?: string | null;
    phone?: string | null;
    emailVerified: boolean;
    phoneVerified: boolean;
    /** Account creation time; `undefined` = treat as new (not exempt). */
    createdAt?: Date | string | number | null;
}

/**
 * Resolve `registration.verification` (and the older
 * `registration.requireVerifiedEmail`) into one policy.
 *
 * - `requireVerifiedEmail: true` alone means `email`, as it always did.
 * - Combining `requireVerifiedEmail: true` with a policy that a verified phone
 *   could satisfy (`phone`, `any`) or with `none` is refused: an explicit email
 *   requirement is never silently weakened.
 *
 * @throws Error on an invalid or conflicting configuration.
 */
export function resolveVerificationPolicy(options: Pick<IAuthModuleOptions, 'registration'> | undefined): ResolvedVerificationPolicy {
    const registration = options?.registration;
    const block = registration?.verification;
    const legacyEmail = registration?.requireVerifiedEmail === true;

    let policy: VerificationPolicy = legacyEmail ? 'email' : 'none';
    if (block?.require !== undefined) {
        if (!POLICIES.includes(block.require)) {
            throw new Error(
                `registration.verification.require must be one of ${POLICIES.join(', ')} (got ${JSON.stringify(block.require)}).`,
            );
        }
        if (legacyEmail && block.require !== 'email' && block.require !== 'all') {
            throw new Error(
                `registration.requireVerifiedEmail: true cannot be combined with registration.verification.require: '${block.require}' ` +
                `(a verified phone would then satisfy an explicit email requirement). Use 'email' or 'all', or drop requireVerifiedEmail.`,
            );
        }
        policy = block.require;
    }

    let appliesFrom: Date | null = null;
    if (block?.appliesFrom !== undefined && block.appliesFrom !== null) {
        const parsed = new Date(block.appliesFrom as any);
        if (Number.isNaN(parsed.getTime())) {
            throw new Error(`registration.verification.appliesFrom is not a valid date (got ${JSON.stringify(block.appliesFrom)}).`);
        }
        appliesFrom = parsed;
    }

    return { policy, appliesFrom, sendOnSignup: block?.sendOnSignup === true };
}

/** Contacts a policy counts. */
export function policyContacts(policy: VerificationPolicy): VerificationContact[] {
    switch (policy) {
        case 'email': return ['email'];
        case 'phone': return ['phone'];
        case 'any':
        case 'all': return ['email', 'phone'];
        default: return [];
    }
}

/**
 * Where `subject` stands against the policy. `required` is true when the policy
 * applies to this account (not exempt by `appliesFrom`) and is not met.
 */
export function evaluateVerification(resolved: ResolvedVerificationPolicy, subject: VerificationSubject): IVerificationState {
    const { policy } = resolved;
    const has = { email: !!subject.email, phone: !!subject.phone };
    const verified = { email: subject.emailVerified === true, phone: subject.phoneVerified === true };

    const pending: VerificationContact[] = [];
    const missing: VerificationContact[] = [];
    for (const contact of policyContacts(policy)) {
        if (verified[contact]) continue;
        (has[contact] ? pending : missing).push(contact);
    }

    let met: boolean;
    switch (policy) {
        case 'email': met = verified.email; break;
        case 'phone': met = verified.phone; break;
        case 'all': met = verified.email && verified.phone; break;
        case 'any': met = verified.email || verified.phone; break;
        default: met = true;
    }

    if (policy === 'any') {
        if (met) {
            // Either one is enough: nothing is left to do.
            pending.length = 0;
            missing.length = 0;
        } else if (pending.length) {
            // Verifying a contact the user has is enough; don't ask for a new one.
            missing.length = 0;
        }
    }

    const exempt = isExempt(resolved, subject.createdAt);
    return { required: !met && !exempt, policy, pending, missing };
}

/** `appliesFrom`: an account created before the date is not required to verify. */
export function isExempt(resolved: ResolvedVerificationPolicy, createdAt: VerificationSubject['createdAt']): boolean {
    if (!resolved.appliesFrom || createdAt === undefined || createdAt === null) return false;
    const created = new Date(createdAt as any).getTime();
    return Number.isFinite(created) && created < resolved.appliesFrom.getTime();
}

/** The error code a blocked request gets: `EMAIL_NOT_VERIFIED` for the email policy (unchanged), else `VERIFICATION_REQUIRED`. */
export function verificationErrorCode(policy: VerificationPolicy): string {
    return policy === 'email' ? ERROR_CODES.EMAIL_NOT_VERIFIED : ERROR_CODES.VERIFICATION_REQUIRED;
}

const memo = new WeakMap<object, ResolvedVerificationPolicy>();
const NONE: ResolvedVerificationPolicy = { policy: 'none', appliesFrom: null, sendOnSignup: false };

/** {@link resolveVerificationPolicy}, memoised per options object (it runs on every guarded request). */
export function verificationPolicyOf(options: Pick<IAuthModuleOptions, 'registration'> | undefined): ResolvedVerificationPolicy {
    const key = options?.registration;
    if (!key) return NONE;
    let resolved = memo.get(key);
    if (!resolved) {
        resolved = resolveVerificationPolicy(options);
        memo.set(key, resolved);
    }
    return resolved;
}
