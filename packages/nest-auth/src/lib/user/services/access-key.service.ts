import { Injectable, NotFoundException, BadRequestException, Optional } from '@nestjs/common';
import ms from 'ms';
import { NestAuthCacheService } from '../../core/services/nest-auth-cache.service';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { NestAuthAccessKey } from '../entities/access-key.entity';
import { NestAuthUser } from '../entities/user.entity';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { randomBytes, createHash, timingSafeEqual } from 'crypto';
import { NestAuthEvents, ERROR_CODES } from '../../auth.constants';
import { NestAuthUserAccess } from '../entities/user-access.entity';
import { NestAuthUserAccessStatusEnum } from '@ackplus/nest-auth-contracts';
import { AuthConfigService } from '../../core/services/auth-config.service';

/**
 * Domain-separation prefix so the stored secret hash differs from `publicKey`
 * (which is `sha256(privateKey)`). Without this, the stored hash would equal the
 * publicly-known `publicKey`, defeating the point of hashing the secret.
 */
const ACCESS_KEY_SECRET_DOMAIN = 'nest_auth:access_key_secret:v1:';

/** Relations an API-key request needs: the owner and their grants. */
const KEY_RELATIONS = [
    'user',
    'user.userAccesses',
    'user.userAccesses.roles',
    'user.userAccesses.roles.rolePermissions',
    'user.userAccesses.roles.rolePermissions.permission',
];

/** A resolved key as cached between requests (plain data, no entity methods). */
interface CachedAccessKey {
    key: any;
    /** Authz markers it was resolved under. */
    uv: string;
    rv: string;
}

@Injectable()
export class AccessKeyService {
    constructor(
        @InjectRepository(NestAuthAccessKey)
        private accessKeyRepository: Repository<NestAuthAccessKey>,

        @InjectRepository(NestAuthUser)
        private userRepository: Repository<NestAuthUser>,

        private eventEmitter: EventEmitter2,

        @Optional() private readonly cache?: NestAuthCacheService,
    ) { }

    /** `accessKeys.lastUsedUpdateInterval` in ms (default 5 minutes). */
    private lastUsedIntervalMs(): number {
        const raw = AuthConfigService.getOptions().accessKeys?.lastUsedUpdateInterval ?? '5m';
        const value = typeof raw === 'string' ? ms(raw as any) : Number(raw);
        return Number.isFinite(value) && value >= 0 ? value : 5 * 60 * 1000;
    }

    private secretMatches(storedHash: string | undefined, privateKey: string): boolean {
        if (!storedHash) return false;
        const expected = Buffer.from(storedHash, 'utf8');
        const actual = Buffer.from(this.hashSecret(privateKey), 'utf8');
        // Unequal length = legacy plaintext-stored key (pre-B-12): invalid.
        return expected.length === actual.length && timingSafeEqual(expected, actual);
    }

    private static usable(key: any): boolean {
        if (!key || key.isActive === false) return false;
        if (key.expiresAt && new Date(key.expiresAt).getTime() < Date.now()) return false;
        return true;
    }

    /**
     * Authenticate an `ApiKey <public>.<private>` credential for a request.
     *
     * Returns the key with its owner and grants, or `null` when the pair is
     * unknown, inactive, expired or wrong. Replaces the old per-request
     * sequence (validate → load → load again → write), which cost several
     * database reads and a write on EVERY request:
     *
     * - The resolved key is cached (see `accessKeys.cache`) under the owner's
     *   authz markers, so a warm request makes no database query; a role or
     *   membership change, or a write to the key itself, drops it.
     * - Without the cache it is one read.
     * - `lastUsedAt` is written at most every `accessKeys.lastUsedUpdateInterval`.
     *
     * A key served from the cache is rebuilt as entity instances, so callers
     * see the same shape either way.
     */
    async authenticateAccessKey(publicKey: string, privateKey: string): Promise<NestAuthAccessKey | null> {
        const cacheOn = !!this.cache?.accessKeyCacheEnabled;
        let key: any = null;

        if (cacheOn) {
            const entry = await this.cache!.getAccessKeyEntry<CachedAccessKey>(publicKey);
            if (entry?.key?.userId) {
                const pre = await this.cache!.prefetchAccessKeyState(entry.key.userId);
                if (pre.userVersion && pre.roleVersion && entry.uv === pre.userVersion && entry.rv === pre.roleVersion) {
                    key = this.hydrate(entry.key);
                } else {
                    // Stale: markers known, so reload and re-cache under them.
                    key = await this.loadAndCache(publicKey, entry.key.userId, pre);
                }
            } else {
                // Cold: find the owner first so the markers are read BEFORE the
                // grants are (a change racing the load then leaves the entry
                // under the old marker, and the next request reloads).
                const owner = await this.accessKeyRepository.findOne({ where: { publicKey }, select: { id: true, userId: true } });
                if (!owner?.userId) return null;
                const pre = await this.cache!.prefetchAccessKeyState(owner.userId);
                key = await this.loadAndCache(publicKey, owner.userId, pre);
            }
        } else {
            key = await this.accessKeyRepository.findOne({ where: { publicKey }, relations: KEY_RELATIONS });
        }

        if (!AccessKeyService.usable(key) || !this.secretMatches(key.privateKey, privateKey)) {
            return null;
        }

        await this.touchLastUsed(key, cacheOn);
        return key as NestAuthAccessKey;
    }

    /**
     * Turn a cached plain copy back into entity instances (owner, accesses,
     * roles included) with real Date fields, so `request.user` behaves the
     * same whether the key came from the cache or the database.
     */
    private hydrate(plain: any): NestAuthAccessKey {
        const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
        const revive = (value: any): any => {
            if (typeof value === 'string' && ISO.test(value)) return new Date(value);
            if (Array.isArray(value)) return value.map(revive);
            if (value && typeof value === 'object') {
                for (const k of Object.keys(value)) value[k] = revive(value[k]);
            }
            return value;
        };
        const revived: Record<string, unknown> = revive(JSON.parse(JSON.stringify(plain)));
        return this.accessKeyRepository.create(revived as any) as unknown as NestAuthAccessKey;
    }

    private async loadAndCache(publicKey: string, userId: string, pre: { userVersion: string | null; roleVersion: string | null }): Promise<any> {
        const versions = await this.cache!.resolveAuthzVersions(userId, pre);
        const loaded = await this.accessKeyRepository.findOne({ where: { publicKey }, relations: KEY_RELATIONS });
        if (!loaded) return null;
        // Plain copy: what the cache stores and serves.
        const plain = JSON.parse(JSON.stringify(loaded));
        await this.cache!.setAccessKeyEntry<CachedAccessKey>(publicKey, { key: plain, uv: versions.userVersion, rv: versions.roleVersion });
        return loaded;
    }

    /** Write `lastUsedAt` at most once per interval per key. */
    private async touchLastUsed(key: any, cacheOn: boolean): Promise<void> {
        const now = Date.now();
        const last = key.lastUsedAt ? new Date(key.lastUsedAt).getTime() : 0;
        const interval = this.lastUsedIntervalMs();
        if (interval > 0 && now - last < interval) return;

        // A column-only UPDATE: no entity reload, and it does not count as a
        // change to the key (the cached entry stays valid).
        await this.accessKeyRepository.update({ id: key.id }, { lastUsedAt: new Date(now) });
        key.lastUsedAt = new Date(now);

        if (cacheOn) {
            const entry = await this.cache!.getAccessKeyEntry<CachedAccessKey>(key.publicKey);
            if (entry?.key) {
                entry.key.lastUsedAt = new Date(now).toISOString();
                await this.cache!.setAccessKeyEntry(key.publicKey, entry);
            }
        }
    }

    private generateKeyPair(): { publicKey: string; privateKey: string } {
        const privateKey = randomBytes(32).toString('hex');
        const publicKey = createHash('sha256').update(privateKey).digest('hex');
        return { publicKey, privateKey };
    }

    /**
     * Hash of the secret for at-rest storage (B-12). Domain-separated SHA-256.
     * The plaintext `privateKey` is high-entropy (32 random bytes), so a single
     * SHA-256 with domain separation is sufficient (no per-key salt needed, and
     * a salt would prevent O(1) lookup-by-publicKey verification anyway).
     */
    private hashSecret(privateKey: string): string {
        return createHash('sha256').update(ACCESS_KEY_SECRET_DOMAIN + privateKey).digest('hex');
    }

    /**
     * Mint a key for `userId`. Pass `options.tenantId` to pin the key to one of
     * the user's tenants — required for the key to be tenant-scoped when the
     * user belongs to more than one (see `NestAuthAccessKey.tenantId`).
     */
    async createAccessKey(userId: string, name: string, options?: { tenantId?: string | null }): Promise<NestAuthAccessKey> {
        if (AuthConfigService.getOptions().accessKeys?.enabled === false) {
            throw new BadRequestException({
                message: 'API key authentication is disabled',
                code: ERROR_CODES.API_KEY_AUTH_DISABLED,
            });
        }

        const user = await this.userRepository.findOne({ where: { id: userId } });
        if (!user) {
            throw new NotFoundException({
                message: `User with ID ${userId} not found`,
                code: 'USER_NOT_FOUND'
            });
        }

        const tenantId = options?.tenantId?.trim() || null;
        if (tenantId) {
            // A key may only be pinned to a tenant its user is an ACTIVE member of.
            const membership = await NestAuthUserAccess.findOne({
                where: { userId, tenantId, status: NestAuthUserAccessStatusEnum.ACTIVE },
                select: { id: true },
            });
            if (!membership) {
                throw new BadRequestException({
                    message: 'The user is not an active member of that tenant',
                    code: ERROR_CODES.API_KEY_TENANT_MISMATCH,
                });
            }
        }

        const { publicKey, privateKey } = this.generateKeyPair();

        const accessKey = this.accessKeyRepository.create({
            name,
            publicKey,
            // Store ONLY the hash. The plaintext is returned to the caller once
            // (below) and is never recoverable from the DB after that.
            privateKey: this.hashSecret(privateKey),
            userId,
            tenantId,
        });

        const savedKey = await this.accessKeyRepository.save(accessKey);

        // Emit access key created event
        await this.eventEmitter.emitAsync(
            NestAuthEvents.ACCESS_KEY_CREATED,
            {
                accessKey: savedKey,
                userId
            }
        );

        // Surface the PLAINTEXT private key to the caller exactly once. It is not
        // persisted in plaintext — `savedKey.privateKey` in the DB is the hash.
        savedKey.privateKey = privateKey;
        return savedKey;
    }

    async getAccessKey(publicKey: string): Promise<NestAuthAccessKey> {
        const accessKey = await this.accessKeyRepository.findOne({
            where: { publicKey },
            relations: [
                'user',
                'user.userAccesses',
                'user.userAccesses.roles',
                'user.userAccesses.roles.rolePermissions',
                'user.userAccesses.roles.rolePermissions.permission',
            ],
        });

        if (!accessKey) {
            throw new NotFoundException({
                message: 'Invalid access key',
                code: 'INVALID_ACCESS_KEY'
            });
        }

        if (!accessKey.isActive) {
            throw new BadRequestException({
                message: 'Access key is inactive',
                code: 'INACTIVE_ACCESS_KEY'
            });
        }

        if (accessKey.expiresAt && accessKey.expiresAt < new Date()) {
            throw new BadRequestException({
                message: 'Access key has expired',
                code: 'EXPIRED_ACCESS_KEY'
            });
        }

        return accessKey;
    }

    async validateAccessKey(publicKey: string, privateKey: string): Promise<boolean> {
        let accessKey: NestAuthAccessKey;
        try {
            accessKey = await this.getAccessKey(publicKey);
        } catch {
            // Unknown / inactive / expired key → invalid. Don't leak which.
            return false;
        }

        const expected = Buffer.from(accessKey.privateKey, 'utf8');
        const actual = Buffer.from(this.hashSecret(privateKey), 'utf8');

        // Length guard: timingSafeEqual throws on unequal lengths. Both are
        // 64-char hex in the current scheme; a length mismatch means a legacy
        // plaintext-stored key (pre-B-12) — treat as invalid (must be regenerated).
        if (expected.length !== actual.length) {
            return false;
        }
        return timingSafeEqual(expected, actual);
    }

    async getUserAccessKeys(userId: string): Promise<NestAuthAccessKey[]> {
        return this.accessKeyRepository.find({
            where: { userId },
            order: { createdAt: 'DESC' }
        });
    }

    async deactivateAccessKey(publicKey: string): Promise<NestAuthAccessKey> {
        const accessKey = await this.getAccessKey(publicKey);
        accessKey.isActive = false;

        const updatedKey = await this.accessKeyRepository.save(accessKey);
        await this.cache?.invalidateAccessKey(publicKey);

        // Emit access key deactivated event
        await this.eventEmitter.emitAsync(
            NestAuthEvents.ACCESS_KEY_DEACTIVATED,
            {
                accessKey: updatedKey,
                userId: updatedKey.userId
            }
        );

        return updatedKey;
    }

    async updateAccessKeyLastUsed(publicKey: string): Promise<void> {
        const accessKey = await this.getAccessKey(publicKey);
        accessKey.lastUsedAt = new Date();
        await this.accessKeyRepository.save(accessKey);
    }

    async setAccessKeyExpiry(publicKey: string, expiresAt: Date): Promise<NestAuthAccessKey> {
        const accessKey = await this.getAccessKey(publicKey);
        accessKey.expiresAt = expiresAt;
        const saved = await this.accessKeyRepository.save(accessKey);
        await this.cache?.invalidateAccessKey(publicKey);
        return saved;
    }

    async deleteAccessKey(publicKey: string): Promise<void> {
        const accessKey = await this.getAccessKey(publicKey);

        // Emit access key deleted event before deletion
        await this.eventEmitter.emitAsync(
            NestAuthEvents.ACCESS_KEY_DELETED,
            {
                accessKey,
                userId: accessKey.userId
            }
        );

        await this.accessKeyRepository.remove(accessKey);
        await this.cache?.invalidateAccessKey(publicKey);
    }
}
