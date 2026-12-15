import { IsBoolean, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ISelectLoginTenantRequest } from '@ackplus/nest-auth-contracts';

export class NestAuthSelectLoginTenantRequestDto implements ISelectLoginTenantRequest {
    @ApiProperty({
        description: 'The `selectionToken` from the login response that had `requiresTenantSelection: true`. Single use.',
        example: 'eyJwIjoiZW1haWwifQ.3q2-7w8Jb1lV9YbQm0yX4c3N5R2t7k1HqZ9xP0aBcDe',
    })
    @IsString()
    @IsNotEmpty()
    @MaxLength(512)
    selectionToken: string;

    @ApiProperty({
        description: 'One of the tenant ids the login response listed.',
        example: '123e4567-e89b-12d3-a456-426614174000',
    })
    @IsString()
    @IsNotEmpty()
    @MaxLength(128)
    tenantId: string;

    @ApiPropertyOptional({
        description: 'Same as `rememberMe` on login: in cookie mode, `false` issues session cookies.',
        example: true,
    })
    @IsOptional()
    @IsBoolean()
    rememberMe?: boolean;
}
