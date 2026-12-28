"use client";

/**
 * usePasskey — passkey (WebAuthn) sign-in and management (backend `passkey.enabled`).
 */

import { useCallback, useContext } from 'react';
import type { IAuthResponse, IPasskey } from '@ackplus/nest-auth-client';
import { AuthContext } from '../context/auth-context';

type Create = (options: Record<string, any>) => Promise<Record<string, any>>;

export interface UsePasskeyResult {
    /** `true` when this browser can show the passkey prompt. */
    isSupported: boolean;
    /** Sign in with a passkey. No email needed. */
    login: (input?: { tenantId?: string; get?: Create }) => Promise<IAuthResponse>;
    /** Add a passkey to the signed-in user. */
    register: (input?: { label?: string; create?: Create }) => Promise<IPasskey>;
    /** Accept an invite by registering a passkey (`invite.acceptWith: 'passkey'`); signs the member in. */
    acceptInvite: (input: { acceptanceToken: string; label?: string; create?: Create }) => Promise<IAuthResponse>;
    list: () => Promise<IPasskey[]>;
    rename: (passkeyId: string, label: string) => Promise<IPasskey>;
    remove: (passkeyId: string) => Promise<{ revokedSessions: number }>;
}

/**
 * @example
 * ```tsx
 * function PasskeyButton() {
 *   const { isSupported, login } = usePasskey();
 *   if (!isSupported) return null;
 *   return <button onClick={() => login()}>Sign in with a passkey</button>;
 * }
 * ```
 */
export function usePasskey(): UsePasskeyResult {
    const { client, getSessionData } = useContext(AuthContext);

    const login = useCallback(async (input?: { tenantId?: string; get?: Create }) => {
        const response = await client.passkey.login(input);
        if (!response.isRequiresMfa) await getSessionData();
        return response;
    }, [client, getSessionData]);

    const register = useCallback(
        async (input?: { label?: string; create?: Create }) => (await client.passkey.register({ label: input?.label, create: input?.create })) as IPasskey,
        [client],
    );

    const acceptInvite = useCallback(async (input: { acceptanceToken: string; label?: string; create?: Create }) => {
        const response = (await client.passkey.register(input)) as IAuthResponse;
        if (!response.isRequiresMfa) await getSessionData();
        return response;
    }, [client, getSessionData]);

    const list = useCallback(() => client.passkey.list(), [client]);
    const rename = useCallback((passkeyId: string, label: string) => client.passkey.rename(passkeyId, label), [client]);
    const remove = useCallback((passkeyId: string) => client.passkey.remove(passkeyId), [client]);

    return { isSupported: client.passkey.isSupported(), login, register, acceptInvite, list, rename, remove };
}
