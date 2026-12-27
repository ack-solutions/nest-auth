import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn, Index } from 'typeorm';
import type { InviteKeyFormat, InviteStatus } from '@ackplus/nest-auth-contracts';

/**
 * One invitation (`invite.enabled`). Only the HMAC of the key is stored; the
 * readable key exists once, on the `USER_INVITED` event, for the message your
 * listener sends. An invite is open until it is accepted (`usedAt`), revoked,
 * expired, or locked by too many wrong keys.
 */
@Entity('nest_auth_invites')
export class NestAuthInvite {
    @PrimaryGeneratedColumn('uuid')
    id: string;

    @Index()
    @Column({ nullable: true })
    email?: string;

    @Index()
    @Column({ nullable: true })
    phone?: string;

    @Index()
    @Column({ nullable: true })
    tenantId?: string;

    /** The account the invite is for. Null until accepted when `invite.createUserOnAccept` is on. */
    @Column({ nullable: true })
    userId?: string;

    /** Roles added to the member's access in the tenant when they accept. */
    @Column({ type: 'simple-json', nullable: true })
    roleIds?: string[];

    @Column({ nullable: true })
    invitedBy?: string;

    /** HMAC-SHA256 of the key, bound to this invite's id. Never selected by default. */
    @Column({ select: false })
    keyHash: string;

    @Column({ type: 'text', default: 'token' })
    keyFormat: InviteKeyFormat;

    @Column()
    expiresAt: Date;

    /** Wrong keys tried. At `invite.maxAttempts` the invite locks. */
    @Column({ default: 0 })
    attempts: number;

    @Column({ nullable: true })
    lockedAt?: Date;

    @Column({ nullable: true })
    usedAt?: Date;

    @Column({ nullable: true })
    revokedAt?: Date;

    @Column({ type: 'simple-json', nullable: true })
    metadata?: Record<string, any>;

    @CreateDateColumn()
    createdAt: Date;

    @UpdateDateColumn()
    updatedAt: Date;
}

/** Where an invite stands now. */
export function inviteStatusOf(invite: Pick<NestAuthInvite, 'usedAt' | 'revokedAt' | 'lockedAt' | 'expiresAt'>, now: Date = new Date()): InviteStatus {
    if (invite.usedAt) return 'accepted';
    if (invite.revokedAt) return 'revoked';
    if (invite.lockedAt) return 'locked';
    if (new Date(invite.expiresAt).getTime() <= now.getTime()) return 'expired';
    return 'pending';
}
