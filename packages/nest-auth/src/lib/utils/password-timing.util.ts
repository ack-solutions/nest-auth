import { randomBytes } from 'crypto';
import { hash, Algorithm } from '@node-rs/argon2';
import { AuthConfigService } from '../core/services/auth-config.service';
import { NestAuthUser } from '../user/entities/user.entity';

/**
 * Equalise the cost of a failed password sign-in.
 *
 * Without this, a login for an email that has no account (or no password)
 * returns before any password hash runs, while a login for a real account pays
 * for a full Argon2id verify. Both answer `401 INVALID_CREDENTIALS`, but the
 * response time tells an attacker which emails are registered.
 *
 * `burnPasswordCheck(password)` runs one real verify against a throwaway hash
 * built with the SAME settings (Argon2 cost options, or the app's own
 * `password.hash` / `password.verify` hooks), so the miss costs what a hit
 * costs. The throwaway hash is built once per settings and reused.
 */
let cached: { key: string; hash: Promise<string> } | null = null;

function settingsKey(): string {
    const options = AuthConfigService.getOptions();
    const a = options.password?.argon2 ?? {};
    return [
        options.password?.hash ? 'custom' : 'argon2',
        a.memoryCost ?? 65536,
        a.timeCost ?? 3,
        a.parallelism ?? 4,
    ].join(':');
}

function dummyHash(): Promise<string> {
    const key = settingsKey();
    if (cached?.key === key) return cached.hash;

    const options = AuthConfigService.getOptions();
    const secret = randomBytes(32).toString('hex');
    const pending: Promise<string> = options.password?.hash
        ? Promise.resolve(options.password.hash(secret))
        : hash(secret, {
            algorithm: Algorithm.Argon2id,
            memoryCost: options.password?.argon2?.memoryCost ?? 65536,
            timeCost: options.password?.argon2?.timeCost ?? 3,
            parallelism: options.password?.argon2?.parallelism ?? 4,
        });
    // Don't keep a rejected promise around: retry on the next call.
    pending.catch(() => {
        if (cached?.hash === pending) cached = null;
    });
    cached = { key, hash: pending };
    return pending;
}

/** Run one password verify that always fails, at the cost of a real one. Never throws. */
export async function burnPasswordCheck(password: unknown): Promise<void> {
    try {
        const user = new NestAuthUser();
        user.passwordHash = await dummyHash();
        await user.validatePassword(typeof password === 'string' ? password : '');
    } catch {
        // Timing padding only — never let it change the outcome of a login.
    }
}
