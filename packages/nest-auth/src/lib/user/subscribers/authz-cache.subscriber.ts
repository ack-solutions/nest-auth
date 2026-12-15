import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import {
    DataSource,
    EntityManager,
    EntitySubscriberInterface,
    InsertEvent,
    QueryRunner,
    RemoveEvent,
    SoftRemoveEvent,
    TransactionCommitEvent,
    TransactionRollbackEvent,
    UpdateEvent,
} from 'typeorm';
import { NestAuthCacheService } from '../../core/services/nest-auth-cache.service';
import { NestAuthUserAccess } from '../entities/user-access.entity';
import { NestAuthPlatformAccess } from '../entities/platform-access.entity';
import { NestAuthAccessKey } from '../entities/access-key.entity';
import { NestAuthRole } from '../../role/entities/role.entity';
import { NestAuthRolePermission } from '../../role/entities/role-permission.entity';
import { NestAuthPermission } from '../../permission/entities/permission.entity';

type Pending = { users: Set<string>; catalog: boolean; keys: Set<string> };
const PENDING = Symbol('nestAuthAuthzPending');

/**
 * Role-assignment join tables. A role change made by assigning `access.roles`
 * and saving fires NO update event on the access row — only an insert/remove
 * on the join table — so they are watched directly.
 */
const ROLE_JOIN_TABLES: Record<string, { owner: any; column: string }> = {
    nest_auth_user_access_roles: { owner: NestAuthUserAccess, column: 'nestAuthUserAccessId' },
    nest_auth_platform_access_roles: { owner: NestAuthPlatformAccess, column: 'nestAuthPlatformAccessId' },
};

/**
 * Moves the authz version markers (see `NestAuthCacheService.invalidateAuthz`)
 * whenever an ORM write changes who has which grants:
 *
 * - `NestAuthUserAccess` / `NestAuthPlatformAccess` insert, update (status,
 *   roles — including a many-to-many role change) or remove → that user's
 *   marker;
 * - `NestAuthRole`, `NestAuthRolePermission`, `NestAuthPermission` writes →
 *   the role-catalog marker (every session re-resolves once);
 * - `NestAuthAccessKey` writes → that key's cached resolution is dropped.
 *
 * Inside a transaction the change is applied AFTER commit. Moving the marker
 * before commit would let a concurrent request read the OLD rows and cache
 * them under the NEW marker, where they would stay until the TTL.
 *
 * Like the user-state subscriber, it cannot see QueryBuilder bulk writes, raw
 * SQL or other applications: call `invalidateAuthz(userId)` /
 * `invalidateAllAuthz()` after those.
 */
@Injectable()
export class NestAuthAuthzCacheSubscriber implements EntitySubscriberInterface, OnModuleInit {
    private static readonly logger = new Logger('NestAuthAuthzCacheSubscriber');

    constructor(
        @InjectDataSource() private readonly dataSource: DataSource,
        private readonly cacheService: NestAuthCacheService,
    ) { }

    onModuleInit(): void {
        if (!this.dataSource.subscribers.includes(this)) {
            this.dataSource.subscribers.push(this);
        }
    }

    afterInsert(event: InsertEvent<any>): Promise<void> {
        return this.record(event, event.entity, undefined, (event as any).entityId);
    }

    afterUpdate(event: UpdateEvent<any>): Promise<void> {
        return this.record(event, event.entity, event.databaseEntity);
    }

    afterRemove(event: RemoveEvent<any>): Promise<void> {
        return this.record(event, event.entity, event.databaseEntity, event.entityId);
    }

    afterSoftRemove(event: SoftRemoveEvent<any>): Promise<void> {
        return this.record(event, event.entity, event.databaseEntity, event.entityId);
    }

    async afterTransactionCommit(event: TransactionCommitEvent): Promise<void> {
        const pending = this.takePending(event.queryRunner);
        if (pending) await this.flush(pending);
    }

    afterTransactionRollback(event: TransactionRollbackEvent): void {
        this.takePending(event.queryRunner);
    }

    private async classify(
        metadata: any,
        manager: EntityManager | undefined,
        entity: any,
        before: any,
        entityId: any,
    ): Promise<Pending | null> {
        const target = metadata?.target;
        const pending: Pending = { users: new Set(), catalog: false, keys: new Set() };

        const join = metadata?.tableName ? ROLE_JOIN_TABLES[metadata.tableName] : undefined;
        if (join) {
            const accessId = entityId?.[join.column] ?? entity?.[join.column];
            if (!accessId || !manager) return null;
            const access = await manager
                .getRepository(join.owner)
                .findOne({ where: { id: accessId }, select: { id: true, userId: true } as any })
                .catch(() => null);
            if ((access as any)?.userId) pending.users.add(String((access as any).userId));
            return pending.users.size ? pending : null;
        }

        if (target === NestAuthUserAccess || target === NestAuthPlatformAccess) {
            for (const id of [entity?.userId, before?.userId, entity?.user?.id, before?.user?.id]) {
                if (id) pending.users.add(String(id));
            }
            return pending.users.size ? pending : null;
        }
        if (target === NestAuthRole || target === NestAuthRolePermission || target === NestAuthPermission) {
            pending.catalog = true;
            return pending;
        }
        if (target === NestAuthAccessKey) {
            for (const key of [entity?.publicKey, before?.publicKey]) {
                if (key) pending.keys.add(String(key));
            }
            return pending.keys.size ? pending : null;
        }
        return null;
    }

    private async record(
        event: { queryRunner?: QueryRunner; manager?: EntityManager; metadata?: any },
        entity: any,
        before: any,
        entityId?: any,
    ): Promise<void> {
        const change = await this.classify(event.metadata, event.manager, entity, before, entityId);
        if (!change) return;
        const queryRunner = event.queryRunner;

        if (queryRunner?.isTransactionActive) {
            const data = (queryRunner.data ??= {}) as any;
            const pending: Pending = (data[PENDING] ??= { users: new Set(), catalog: false, keys: new Set() });
            change.users.forEach((u) => pending.users.add(u));
            change.keys.forEach((k) => pending.keys.add(k));
            pending.catalog ||= change.catalog;
            return;
        }
        await this.flush(change);
    }

    private takePending(queryRunner: QueryRunner | undefined): Pending | null {
        const data = queryRunner?.data as any;
        const pending = data?.[PENDING] as Pending | undefined;
        if (data) delete data[PENDING];
        return pending ?? null;
    }

    /** Never break the write that triggered it: a failure degrades to TTL-bounded staleness. */
    private async flush(pending: Pending): Promise<void> {
        try {
            for (const userId of pending.users) await this.cacheService.invalidateAuthz(userId);
            if (pending.catalog) await this.cacheService.invalidateAllAuthz();
            for (const key of pending.keys) await this.cacheService.invalidateAccessKey(key);
        } catch (error) {
            NestAuthAuthzCacheSubscriber.logger.warn(
                `Failed to invalidate cached grants; they stay stale until their TTL. ` +
                `${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }
}
