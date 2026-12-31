"use client";

/**
 * RequireVerification — keeps a signed-in user on your verification screen
 * until the backend's contact-verification policy is met.
 */

import React, { useEffect } from 'react';
import { useAuthStatus } from '../hooks/use-auth-status';
import { useVerification } from '../hooks/use-verification';
import { decideVerificationGuard } from './guard-decision';

export interface RequireVerificationProps {
    /**
     * Shown while the session state is `unknown`: the server could not be
     * reached, so nobody knows whether the visitor is signed in. Use it to say
     * so and offer a retry (`useNestAuth().verifySession`). Defaults to
     * `loadingFallback`.
     */
    unknownFallback?: React.ReactNode;
    /** Content for a user who has nothing left to verify. */
    children: React.ReactNode;
    /** Your verification screen (read `useVerification()` inside it). */
    fallback?: React.ReactNode;
    /** Content while the auth state loads. */
    loadingFallback?: React.ReactNode;
    /** Called when verification is required — use it to navigate instead of `fallback`. */
    onVerificationRequired?: () => void;
}

/**
 * One guard for every policy (email, phone, either, both). The server still
 * enforces it (`403`); this only keeps the UI in step.
 *
 * @example
 * ```tsx
 * <AuthGuard fallback={<Login />}>
 *   <RequireVerification fallback={<VerifyScreen />}>
 *     <App />
 *   </RequireVerification>
 * </AuthGuard>
 * ```
 */
export function RequireVerification({
    children,
    fallback = null,
    loadingFallback = null,
    unknownFallback,
    onVerificationRequired,
}: RequireVerificationProps): React.ReactElement | null {
    const { status, isLoading } = useAuthStatus();
    const { required } = useVerification();
    const { outcome, fireCallback } = decideVerificationGuard({ status, isLoading }, required);

    useEffect(() => {
        if (fireCallback && onVerificationRequired) onVerificationRequired();
    }, [fireCallback, onVerificationRequired]);

    if (outcome === 'loading') return <>{status === 'unknown' && unknownFallback !== undefined ? unknownFallback : loadingFallback}</>;
    if (outcome === 'deny') return <>{fallback}</>;
    return <>{children}</>;
}
