import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class NestAuthInviteDto {
    @ApiProperty() id: string;
    @ApiPropertyOptional({ nullable: true }) email?: string | null;
    @ApiPropertyOptional({ nullable: true }) phone?: string | null;
    @ApiPropertyOptional({ nullable: true }) tenantId?: string | null;
    @ApiPropertyOptional({ nullable: true, description: 'Null until accepted when `invite.createUserOnAccept` is on.' }) userId?: string | null;
    @ApiProperty({ type: [String] }) roleIds: string[];
    @ApiPropertyOptional({ nullable: true }) invitedBy?: string | null;
    @ApiProperty({ enum: ['token', 'code'] }) keyFormat: 'token' | 'code';
    @ApiProperty({ enum: ['pending', 'expired', 'locked', 'accepted', 'revoked'] }) status: string;
    @ApiProperty() expiresAt: Date;
    @ApiProperty({ description: 'Wrong keys tried so far.' }) attempts: number;
    @ApiPropertyOptional({ nullable: true }) lockedAt?: Date | null;
    @ApiPropertyOptional({ nullable: true }) usedAt?: Date | null;
    @ApiPropertyOptional({ nullable: true }) revokedAt?: Date | null;
    @ApiPropertyOptional({ nullable: true, type: Object }) metadata?: Record<string, any> | null;
    @ApiProperty() createdAt: Date;
}

export class NestAuthInviteRoleDto {
    @ApiProperty() id: string;
    @ApiProperty() name: string;
}

export class NestAuthInviteCheckResponseDto {
    @ApiProperty({ description: 'Short-lived token for POST /auth/invite/accept.' }) acceptanceToken: string;
    @ApiProperty({ enum: ['password', 'passwordless'] }) acceptWith: 'password' | 'passwordless';
    @ApiProperty({ description: 'Accepting must include a `password`.' }) requiresPassword: boolean;
    @ApiPropertyOptional({ nullable: true }) email?: string | null;
    @ApiPropertyOptional({ nullable: true }) phone?: string | null;
    @ApiPropertyOptional({ nullable: true }) tenantId?: string | null;
    @ApiPropertyOptional({ nullable: true }) invitedBy?: string | null;
    @ApiProperty({ type: [NestAuthInviteRoleDto] }) roles: NestAuthInviteRoleDto[];
    @ApiProperty() expiresAt: Date;
    @ApiPropertyOptional({ nullable: true, type: Object }) metadata?: Record<string, any> | null;
}
