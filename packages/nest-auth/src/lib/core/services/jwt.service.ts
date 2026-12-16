import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import * as jwt from 'jsonwebtoken';
import { IAuthModuleOptions } from '../interfaces/auth-module-options.interface';
import { JWTTokenPayload } from '../interfaces/token-payload.interface';
import ms from 'ms';
import { AuthConfigService } from './auth-config.service';


@Injectable()
export class JwtService {

    // Read options LAZILY (not captured in the constructor). Under forRootAsync,
    // CoreModule — which provides JwtService — is initialised before the async
    // options provider in NestAuthModule runs setOptions(), so a value captured
    // at construction would be the empty default: signing would then fail with
    // "Missing session.jwt.secret" (or, pre-2.8.0, silently sign with the old
    // insecure default). getOptions() is a cheap static read, so this costs
    // nothing per call and always sees the live config.
    private get options(): IAuthModuleOptions {
        return AuthConfigService.getOptions();
    }

    async generateAccessToken(payload: Partial<JWTTokenPayload>): Promise<string> {
        return new Promise((resolve, reject) => {
            const jwtSecret = this.options.session?.jwt?.secret;
            if (!jwtSecret) {
                return reject(new Error('Missing session.jwt.secret'));
            }
            jwt.sign(
                {
                    ...payload,
                    type: 'access',
                },
                jwtSecret,
                {
                    expiresIn: this.options.session.accessTokenValidity,
                },
                (err, token) => {
                    if (err) reject(err);
                    else resolve(token);
                },
            );
        });
    }

    async generateRefreshToken(payload: Partial<JWTTokenPayload>): Promise<string> {
        return new Promise((resolve, reject) => {
            const jwtSecret = this.options.session?.jwt?.secret;
            if (!jwtSecret) {
                return reject(new Error('Missing session.jwt.secret'));
            }
            jwt.sign(
                {
                    ...payload,
                    type: 'refresh',
                    // Unique per issuance so each rotation yields a distinct
                    // token (enables refresh-token reuse detection).
                    jti: randomUUID(),
                },
                jwtSecret,
                {
                    expiresIn: this.options.session.refreshTokenValidity,
                },
                (err, token) => {
                    if (err) reject(err);
                    else resolve(token);
                },
            );
        });
    }

    async verifyToken(token: string): Promise<JWTTokenPayload> {
        return new Promise((resolve, reject) => {
            const jwtSecret = this.options.session?.jwt?.secret;
            if (!jwtSecret) {
                return reject(new Error('Missing session.jwt.secret'));
            }
            jwt.verify(
                token,
                jwtSecret,
                { algorithms: ['HS256'] },
                (err, decoded) => {
                    if (err) reject(err);
                    else resolve(decoded as JWTTokenPayload);
                },
            );
        });
    }

    async generateTokens(payload: Partial<JWTTokenPayload>): Promise<{
        accessToken: string;
        refreshToken: string;
    }> {
        const [accessToken, refreshToken] = await Promise.all([
            this.generateAccessToken(payload),
            this.generateRefreshToken(payload),
        ]);

        return {
            accessToken,
            refreshToken,
        };
    }

    updateToken(token: string, payload: Partial<JWTTokenPayload>): Promise<string> {
        return new Promise((resolve, reject) => {
            const decoded = this.decodeToken(token);
            if (!decoded) reject(new Error('Invalid token'));
            else {
                const jwtSecret = this.options.session?.jwt?.secret;
                if (!jwtSecret) {
                    return reject(new Error('Missing session.jwt.secret'));
                }
                jwt.sign({ ...decoded, ...payload }, jwtSecret, { expiresIn: this.options.session.accessTokenValidity }, (err, token) => {
                    if (err) reject(err);
                    else resolve(token);
                });
            }
        });
    }

    decodeToken(token: string): JWTTokenPayload | null {
        try {
            return jwt.decode(token) as JWTTokenPayload;
        } catch (error) {
            return null;
        }
    }

    getConfig(): IAuthModuleOptions {
        return this.options;
    }

    async generatePasswordResetToken(payload: { userId: string; passwordHashPrefix: string; type: string; tenantId?: string }): Promise<string> {
        return new Promise((resolve, reject) => {
            const expiresInRaw = this.options.password?.passwordResetTokenExpiresIn || '1h';
            // ms() returns MILLISECONDS, but a JWT `exp` claim is in SECONDS.
            // The previous code added milliseconds to a seconds timestamp, making
            // reset tokens valid for ~41 days. Convert to seconds; accept a numeric
            // (already-seconds) config value as-is.
            const expiresInSec = typeof expiresInRaw === 'number'
                ? expiresInRaw
                : Math.floor((ms(expiresInRaw) as number) / 1000);
            const jwtSecret = this.options.session?.jwt?.secret;
            if (!jwtSecret) {
                return reject(new Error('Missing session.jwt.secret'));
            }
            jwt.sign(
                {
                    ...payload,
                    exp: Math.floor(Date.now() / 1000) + expiresInSec,
                    iat: Math.floor(Date.now() / 1000),
                },
                jwtSecret,
                { algorithm: 'HS256' },
                (err, token) => {
                    if (err) reject(err);
                    else resolve(token);
                },
            );
        });
    }

    /**
     * Sign a short-lived, single-purpose token. `payload.type` must name the
     * purpose; every verifier checks it, so this token is refused as an access
     * token (the guard accepts only `type: 'access'`) or a reset token.
     */
    async generatePurposeToken(payload: { type: string; [key: string]: unknown }, expiresIn: string | number): Promise<string> {
        const jwtSecret = this.options.session?.jwt?.secret;
        if (!jwtSecret) throw new Error('Missing session.jwt.secret');
        const seconds = typeof expiresIn === 'number' ? expiresIn : Math.floor((ms(expiresIn as any) as unknown as number) / 1000);
        if (!Number.isFinite(seconds) || seconds <= 0) throw new Error(`Invalid token lifetime: ${String(expiresIn)}`);
        const now = Math.floor(Date.now() / 1000);
        return jwt.sign({ ...payload, iat: now, exp: now + seconds }, jwtSecret, { algorithm: 'HS256' });
    }

    /** Verify a {@link generatePurposeToken} token of `type`; `null` when invalid, expired or of another type. */
    async verifyPurposeToken<T extends Record<string, unknown>>(token: string, type: string): Promise<(T & { type: string }) | null> {
        const jwtSecret = this.options.session?.jwt?.secret;
        if (!jwtSecret || typeof token !== 'string' || !token) return null;
        try {
            const decoded = jwt.verify(token, jwtSecret, { algorithms: ['HS256'] }) as any;
            return decoded && typeof decoded === 'object' && decoded.type === type ? decoded : null;
        } catch {
            return null;
        }
    }

    async verifyPasswordResetToken(token: string): Promise<any> {
        return new Promise((resolve, reject) => {
            const jwtSecret = this.options.session?.jwt?.secret;
            if (!jwtSecret) {
                return reject(new Error('Missing session.jwt.secret'));
            }
            jwt.verify(
                token,
                jwtSecret,
                { algorithms: ['HS256'] },
                (err, decoded) => {
                    if (err) reject(err);
                    else resolve(decoded);
                },
            );
        });
    }
}
