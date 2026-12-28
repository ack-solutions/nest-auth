/**
 * The browser side of a passkey ceremony: turn the server's JSON options into
 * what `navigator.credentials` takes, and its answer back into JSON.
 *
 * No dependency. In an app without `navigator.credentials` (React Native, a
 * test), pass your own `create` / `get` to `client.passkey.register` / `.login`.
 */

function toBuffer(value: string): ArrayBuffer {
    const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes.buffer;
}

function toBase64Url(buffer: ArrayBuffer | ArrayBufferView | null | undefined): string | undefined {
    if (!buffer) return undefined;
    const bytes = buffer instanceof ArrayBuffer ? new Uint8Array(buffer) : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** `true` when this environment can run a passkey ceremony itself. */
export function isPasskeySupported(): boolean {
    const g = globalThis as any;
    return typeof g.PublicKeyCredential !== 'undefined' && typeof g.navigator?.credentials?.create === 'function';
}

function requireSupport(): any {
    if (!isPasskeySupported()) {
        throw new Error('Passkeys are not available here. Pass your own create/get function, or check isPasskeySupported() first.');
    }
    return (globalThis as any).navigator.credentials;
}

/** `navigator.credentials.create` for server options JSON; returns `RegistrationResponseJSON`. */
export async function createPasskeyCredential(options: Record<string, any>): Promise<Record<string, any>> {
    const credentials = requireSupport();
    const publicKey = {
        ...options,
        challenge: toBuffer(options.challenge),
        user: { ...options.user, id: toBuffer(options.user.id) },
        excludeCredentials: (options.excludeCredentials ?? []).map((c: any) => ({ ...c, id: toBuffer(c.id) })),
    };
    const credential: any = await credentials.create({ publicKey });
    if (!credential) throw new Error('No passkey was created.');
    const response = credential.response;
    return {
        id: credential.id,
        rawId: toBase64Url(credential.rawId),
        type: credential.type,
        authenticatorAttachment: credential.authenticatorAttachment ?? undefined,
        clientExtensionResults: credential.getClientExtensionResults?.() ?? {},
        response: {
            clientDataJSON: toBase64Url(response.clientDataJSON),
            attestationObject: toBase64Url(response.attestationObject),
            transports: response.getTransports?.() ?? [],
        },
    };
}

/** `navigator.credentials.get` for server options JSON; returns `AuthenticationResponseJSON`. */
export async function getPasskeyCredential(options: Record<string, any>): Promise<Record<string, any>> {
    const credentials = requireSupport();
    const publicKey = {
        ...options,
        challenge: toBuffer(options.challenge),
        allowCredentials: (options.allowCredentials ?? []).map((c: any) => ({ ...c, id: toBuffer(c.id) })),
    };
    const credential: any = await credentials.get({ publicKey });
    if (!credential) throw new Error('No passkey was chosen.');
    const response = credential.response;
    return {
        id: credential.id,
        rawId: toBase64Url(credential.rawId),
        type: credential.type,
        authenticatorAttachment: credential.authenticatorAttachment ?? undefined,
        clientExtensionResults: credential.getClientExtensionResults?.() ?? {},
        response: {
            clientDataJSON: toBase64Url(response.clientDataJSON),
            authenticatorData: toBase64Url(response.authenticatorData),
            signature: toBase64Url(response.signature),
            userHandle: toBase64Url(response.userHandle),
        },
    };
}
