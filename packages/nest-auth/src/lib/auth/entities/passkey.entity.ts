import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, ManyToOne, JoinColumn, Index } from 'typeorm';
import { NestAuthUser } from '../../user/entities/user.entity';

/**
 * A WebAuthn credential (passkey) of a user (`passkey.enabled`). Holds only
 * public material: the credential id and its public key. The private key never
 * leaves the user's device.
 */
@Entity('nest_auth_passkeys')
export class NestAuthPasskey {
    @PrimaryGeneratedColumn('uuid')
    id: string;

    @Index()
    @Column()
    userId: string;

    @ManyToOne(() => NestAuthUser, { onDelete: 'CASCADE' })
    @JoinColumn({ name: 'userId' })
    user?: NestAuthUser;

    /** The authenticator's credential id (base64url). Unique across all users. */
    @Index({ unique: true })
    @Column({ type: 'varchar', length: 1024 })
    credentialId: string;

    /** COSE public key (base64url). */
    @Column({ type: 'text' })
    publicKey: string;

    /**
     * The authenticator's signature counter at its last use. A later sign-in
     * with a counter that didn't go up is refused: it points to a cloned key.
     * Many synced passkeys always report 0, which is allowed.
     */
    @Column({ type: 'bigint', default: 0 })
    counter: number;

    @Column({ type: 'simple-json', nullable: true })
    transports?: string[];

    /** `singleDevice` or `multiDevice`. */
    @Column({ type: 'text', nullable: true })
    deviceType?: string;

    @Column({ default: false })
    backedUp: boolean;

    @Column({ type: 'varchar', length: 120, nullable: true })
    label?: string;

    @Column({ nullable: true })
    lastUsedAt?: Date;

    @CreateDateColumn()
    createdAt: Date;
}

/**
 * A WebAuthn challenge waiting for its answer. One row per options call; it is
 * deleted when answered (single use) and ignored once past `expiresAt`.
 */
@Entity('nest_auth_passkey_challenges')
export class NestAuthPasskeyChallenge {
    @PrimaryGeneratedColumn('uuid')
    id: string;

    @Column({ type: 'varchar', length: 255 })
    challenge: string;

    /** `register` or `login`: a challenge is only good for the ceremony it was made for. */
    @Column({ type: 'text' })
    purpose: 'register' | 'login';

    /** Register: the signed-in user it was issued to. */
    @Column({ nullable: true })
    userId?: string;

    /** Register while accepting an invite: the invite it was issued for. */
    @Column({ nullable: true })
    inviteId?: string;

    @Index()
    @Column()
    expiresAt: Date;

    @CreateDateColumn()
    createdAt: Date;
}
