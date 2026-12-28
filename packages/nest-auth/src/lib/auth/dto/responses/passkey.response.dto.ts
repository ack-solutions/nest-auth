import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class NestAuthPasskeyDto {
    @ApiProperty() id: string;
    @ApiPropertyOptional({ nullable: true }) label?: string | null;
    @ApiPropertyOptional({ nullable: true, description: '`singleDevice` or `multiDevice`.' }) deviceType?: string | null;
    @ApiProperty() backedUp: boolean;
    @ApiProperty({ type: [String] }) transports: string[];
    @ApiProperty() createdAt: Date;
    @ApiPropertyOptional({ nullable: true }) lastUsedAt?: Date | null;
}

export class NestAuthPasskeyOptionsResponseDto {
    @ApiProperty({ description: 'Send back with the browser result.' }) challengeId: string;
    @ApiProperty({ type: Object, description: 'Pass to `navigator.credentials.create` / `.get` (WebAuthn options JSON).' }) options: Record<string, any>;
}

export class NestAuthPasskeyRemovedResponseDto {
    @ApiProperty() message: string;
    @ApiProperty({ description: 'Sessions created with this passkey that were ended.' }) revokedSessions: number;
}
