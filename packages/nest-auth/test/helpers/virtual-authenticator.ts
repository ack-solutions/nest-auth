/**
 * A software WebAuthn authenticator for tests: real ES256 keys, real
 * attestation objects and real assertion signatures, built with node:crypto.
 * Nothing in the library is mocked — it verifies what a browser would send.
 */
import { createHash, createSign, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';

const b64u = (buf: Buffer | Uint8Array) => Buffer.from(buf).toString('base64url');
const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest();

// ── Minimal CBOR (only what an attestation object needs) ─────────────────────
function head(major: number, n: number): Buffer {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    if (n < 65536) return Buffer.from([(major << 5) | 25, n >> 8, n & 0xff]);
    const b = Buffer.alloc(5);
    b[0] = (major << 5) | 26;
    b.writeUInt32BE(n, 1);
    return b;
}
function cbor(value: unknown): Buffer {
    if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value);
    if (typeof value === 'string') return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
    if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
    if (value instanceof Map) {
        return Buffer.concat([head(5, value.size), ...Array.from(value.entries()).flatMap(([k, v]) => [cbor(k), cbor(v)])]);
    }
    throw new Error('unsupported CBOR value');
}

export interface VirtualCredential {
    id: string;
    privateKey: KeyObject;
    publicJwk: { x: string; y: string };
    userHandle: string;
    counter: number;
}

export interface AuthenticatorOptions {
    origin: string;
    rpId: string;
    /** Whether the device "checked the user" (the UV flag). Default true. */
    userVerified?: boolean;
    /** Counts signatures like a hardware key. Default false (always 0, like synced passkeys). */
    counting?: boolean;
}

export class VirtualAuthenticator {
    readonly credentials: VirtualCredential[] = [];
    constructor(public opts: AuthenticatorOptions) { }

    /** Take over another authenticator's credentials (same keys, this one's origin / rpId). */
    adopt(other: VirtualAuthenticator): this {
        this.credentials.push(...other.credentials);
        return this;
    }

    private authData(counter: number, attested?: VirtualCredential): Buffer {
        const flags = 0x01 | (this.opts.userVerified === false ? 0 : 0x04) | (attested ? 0x40 : 0);
        const count = Buffer.alloc(4);
        count.writeUInt32BE(counter);
        const parts = [sha256(this.opts.rpId), Buffer.from([flags]), count];
        if (attested) {
            const id = Buffer.from(attested.id, 'base64url');
            const idLen = Buffer.alloc(2);
            idLen.writeUInt16BE(id.length);
            const cose = cbor(new Map<number, unknown>([
                [1, 2], [3, -7], [-1, 1],
                [-2, Buffer.from(attested.publicJwk.x, 'base64url')],
                [-3, Buffer.from(attested.publicJwk.y, 'base64url')],
            ]));
            parts.push(Buffer.alloc(16), idLen, id, cose);
        }
        return Buffer.concat(parts);
    }

    private clientData(type: 'webauthn.create' | 'webauthn.get', challenge: string, origin?: string): Buffer {
        return Buffer.from(JSON.stringify({ type, challenge, origin: origin ?? this.opts.origin, crossOrigin: false }));
    }

    /** What `navigator.credentials.create(options)` would return, as JSON. */
    create(options: any, overrides: { origin?: string; reuse?: VirtualCredential } = {}): Record<string, any> {
        let credential = overrides.reuse as VirtualCredential;
        if (!credential) {
            const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
            const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
            credential = {
                id: b64u(randomBytes(32)),
                privateKey,
                publicJwk: { x: jwk.x, y: jwk.y },
                userHandle: options.user.id,
                counter: this.opts.counting ? 1 : 0,
            };
            this.credentials.push(credential);
        }
        const authData = this.authData(credential.counter, credential);
        const attestationObject = cbor(new Map<string, unknown>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
        return {
            id: credential.id,
            rawId: credential.id,
            type: 'public-key',
            authenticatorAttachment: 'platform',
            clientExtensionResults: {},
            response: {
                clientDataJSON: b64u(this.clientData('webauthn.create', options.challenge, overrides.origin)),
                attestationObject: b64u(attestationObject),
                transports: ['internal'],
            },
        };
    }

    /** What `navigator.credentials.get(options)` would return, as JSON. */
    get(options: any, overrides: { origin?: string; credential?: VirtualCredential; counter?: number; tamper?: boolean } = {}): Record<string, any> {
        const credential = overrides.credential ?? this.credentials[this.credentials.length - 1];
        if (this.opts.counting && overrides.counter === undefined) credential.counter += 1;
        const counter = overrides.counter ?? credential.counter;
        const authData = this.authData(counter);
        const clientDataJSON = this.clientData('webauthn.get', options.challenge, overrides.origin);
        const signature = createSign('SHA256').update(Buffer.concat([authData, sha256(clientDataJSON)])).sign(credential.privateKey);
        if (overrides.tamper) signature[signature.length - 1] ^= 0xff;
        return {
            id: credential.id,
            rawId: credential.id,
            type: 'public-key',
            authenticatorAttachment: 'platform',
            clientExtensionResults: {},
            response: {
                clientDataJSON: b64u(clientDataJSON),
                authenticatorData: b64u(authData),
                signature: b64u(signature),
                userHandle: credential.userHandle,
            },
        };
    }
}
