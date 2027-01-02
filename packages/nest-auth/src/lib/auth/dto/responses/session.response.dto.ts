import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import type { ISessionInfo } from '@ackplus/nest-auth-contracts';

export class NestAuthSessionInfoDto implements ISessionInfo {
    @ApiProperty() id: string;
    @ApiProperty({ description: 'The session this request was made with.' }) current: boolean;
    @ApiPropertyOptional({ nullable: true, example: 'Chrome - Mac' }) deviceName?: string | null;
    @ApiPropertyOptional({ nullable: true, description: 'The User-Agent header the session was created with.' }) userAgent?: string | null;
    @ApiPropertyOptional({ nullable: true }) ipAddress?: string | null;
    @ApiPropertyOptional({ nullable: true }) tenantId?: string | null;
    @ApiPropertyOptional({ nullable: true }) createdAt?: Date | null;
    @ApiPropertyOptional({ nullable: true }) lastActive?: Date | null;
    @ApiPropertyOptional({ nullable: true }) expiresAt?: Date | null;
}

export class NestAuthSessionsRevokedDto {
    @ApiProperty() message: string;
    @ApiProperty({ description: 'How many sessions were ended.' }) revoked: number;
}
