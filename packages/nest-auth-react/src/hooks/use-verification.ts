"use client";

/**
 * useVerification — the signed-in user's contact-verification state
 * (backend `registration.verification`) and the actions to complete it.
 */

import { useCallback, useContext } from 'react';
import type { IMessageResponse, IVerificationState, VerificationContact } from '@ackplus/nest-auth-client';
import { AuthContext } from '../context/auth-context';

export interface UseVerificationResult {
    /** The state from `/auth/me`, or `null` (signed out, or the backend has no policy). */
    state: IVerificationState | null;
    /** The user must verify before using the app: show your verification screen. */
    required: boolean;
    /** Contacts the user has but hasn't verified. */
    pending: VerificationContact[];
    /** Contacts the policy needs that the user doesn't have: ask for them. */
    missing: VerificationContact[];
    /** Send a code. Pass `verificationToken` when there is no session (signup without auto-login). */
    send: (contact: VerificationContact, options?: { verificationToken?: string }) => Promise<IMessageResponse>;
    /** Check a code; the session data (and so this state) refreshes afterwards. */
    verify: (contact: VerificationContact, code: string, options?: { verificationToken?: string }) => Promise<IMessageResponse>;
}

/**
 * @example
 * ```tsx
 * function VerifyScreen() {
 *   const { required, pending, send, verify } = useVerification();
 *   if (!required) return null;
 *   const contact = pending[0]; // 'email' | 'phone'
 *   return <CodeForm onResend={() => send(contact)} onSubmit={(code) => verify(contact, code)} />;
 * }
 * ```
 */
export function useVerification(): UseVerificationResult {
    const context = useContext(AuthContext);
    const state = context.sessionData?.verification ?? null;

    const send = useCallback(
        (contact: VerificationContact, options?: { verificationToken?: string }) =>
            contact === 'email' ? context.sendEmailVerification({ ...options }) : context.sendPhoneVerification({ ...options }),
        [context],
    );
    const verify = useCallback(
        (contact: VerificationContact, code: string, options?: { verificationToken?: string }) =>
            contact === 'email' ? context.verifyEmail({ code, ...options }) : context.verifyPhone({ code, ...options }),
        [context],
    );

    return {
        state,
        required: state?.required === true,
        pending: state?.pending ?? [],
        missing: state?.missing ?? [],
        send,
        verify,
    };
}
