import { ArrayMaxSize, IsArray, IsEmail, IsNotEmpty, IsObject, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class NestAuthInviteRequestDto {
    @ApiPropertyOptional({ description: 'Email address to invite', example: 'member@acme.test' })
    @IsEmail()
    @IsOptional()
    email?: string;

    @ApiPropertyOptional({ description: 'Phone number to invite', example: '+15551234567' })
    @IsString()
    @IsOptional()
    phone?: string;

    @ApiPropertyOptional({
        description: 'Tenant to invite the member into (ISOLATED: the same email is a distinct account per tenant).',
        example: '123e4567-e89b-12d3-a456-426614174000',
    })
    @IsUUID()
    @IsOptional()
    tenantId?: string;

    @ApiPropertyOptional({ description: 'Optional metadata stored on a new user and echoed on the invite event for your email template.' })
    @IsObject()
    @IsOptional()
    metadata?: Record<string, any>;

    @ApiPropertyOptional({
        description: '`invite.enabled` only. Roles added to the member when they accept. The caller needs the `users.invite.roles` permission.',
        type: [String],
    })
    @IsArray()
    @ArrayMaxSize(50)
    @IsUUID(undefined, { each: true })
    @IsOptional()
    roleIds?: string[];
}

export class NestAuthInviteCheckRequestDto {
    @ApiPropertyOptional({ description: 'The email the invitation was sent to', example: 'member@acme.test' })
    @IsEmail()
    @IsOptional()
    email?: string;

    @ApiPropertyOptional({ description: 'The phone the invitation was sent to', example: '+15551234567' })
    @IsString()
    @MaxLength(32)
    @IsOptional()
    phone?: string;

    @ApiProperty({ description: 'The key from the invitation: the link token, or the typed code.' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(512)
    key: string;

    @ApiPropertyOptional({ description: 'Tenant the invitation is for. Optional: the key decides when omitted.' })
    @IsUUID()
    @IsOptional()
    tenantId?: string;
}

export class NestAuthInviteAcceptRequestDto {
    @ApiProperty({ description: 'The `acceptanceToken` from POST /auth/invite/check.' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(4096)
    acceptanceToken: string;

    @ApiPropertyOptional({ description: 'Required when the check answered `requiresPassword: true`.' })
    @IsString()
    @MaxLength(1024)
    @IsOptional()
    password?: string;
}
