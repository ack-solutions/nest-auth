import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsUUID, IsOptional, IsString, MaxLength } from 'class-validator';
import { ISendPhoneVerificationRequest } from '@ackplus/nest-auth-contracts';

export class NestAuthSendPhoneVerificationRequestDto implements ISendPhoneVerificationRequest {
    @ApiPropertyOptional({
        description: 'Tenant ID for multi-tenant applications',
        example: '123e4567-e89b-12d3-a456-426614174000',
    })
    @IsUUID()
    @IsOptional()
    tenantId?: string;

    @ApiPropertyOptional({
        description:
            'Act without a session: the `verificationToken` from signup (no auto-login) or from ' +
            '`VerificationService.issueVerificationToken()`. Bound to the user and their current contact.',
    })
    @IsString()
    @MaxLength(4096)
    @IsOptional()
    verificationToken?: string;
}
