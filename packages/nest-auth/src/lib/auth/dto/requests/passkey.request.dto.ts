import { IsNotEmpty, IsObject, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class NestAuthPasskeyRegisterOptionsRequestDto {
    @ApiPropertyOptional({ description: "Register while accepting an invite (`invite.acceptWith: 'passkey'`) instead of with a session: the `acceptanceToken` from POST /auth/invite/check." })
    @IsString()
    @MaxLength(4096)
    @IsOptional()
    acceptanceToken?: string;
}

export class NestAuthPasskeyRegisterVerifyRequestDto {
    @ApiProperty({ description: 'The `challengeId` from the options call.' })
    @IsUUID()
    challengeId: string;

    @ApiProperty({ description: "The browser's `RegistrationResponseJSON` (from `navigator.credentials.create`).", type: Object })
    @IsObject()
    response: Record<string, any>;

    @ApiPropertyOptional({ description: 'A name for this passkey, e.g. "MacBook".' })
    @IsString()
    @MaxLength(120)
    @IsOptional()
    label?: string;

    @ApiPropertyOptional({ description: 'The same `acceptanceToken` sent to the options call, when accepting an invite.' })
    @IsString()
    @MaxLength(4096)
    @IsOptional()
    acceptanceToken?: string;
}

export class NestAuthPasskeyLoginVerifyRequestDto {
    @ApiProperty({ description: 'The `challengeId` from the options call.' })
    @IsUUID()
    challengeId: string;

    @ApiProperty({ description: "The browser's `AuthenticationResponseJSON` (from `navigator.credentials.get`).", type: Object })
    @IsObject()
    response: Record<string, any>;

    @ApiPropertyOptional({ description: 'The tenant to sign in to, when the account is in more than one.' })
    @IsUUID()
    @IsOptional()
    tenantId?: string;
}

export class NestAuthPasskeyUpdateRequestDto {
    @ApiProperty({ description: 'The new name for this passkey.' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(120)
    label: string;
}
