import { ApiProperty } from '@nestjs/swagger';
import { IPasswordResetTenantOption, IVerifyOtpResponse } from '@ackplus/nest-auth-contracts';

export class PasswordResetTenantOptionDto implements IPasswordResetTenantOption {
    @ApiProperty({ description: 'Tenant id' })
    id: string;

    @ApiProperty({ description: 'Tenant slug', required: false })
    slug?: string;

    @ApiProperty({ description: 'Tenant display name', required: false })
    name?: string;

    @ApiProperty({
        description: 'App fields added by `tenant.discoverOnLogin.describeTenants` (logo, town, ...)',
        required: false,
        type: Object,
        additionalProperties: true,
    })
    metadata?: Record<string, unknown>;

    @ApiProperty({ description: "Reset token for this tenant's account — send it to `POST /auth/reset-password`" })
    resetToken: string;
}

export class VerifyOtpResponseDto implements IVerifyOtpResponse {
    @ApiProperty({ description: 'Success message' })
    message: string;

    @ApiProperty({ description: 'Password reset token - use this to reset password', required: false })
    resetToken?: string;

    @ApiProperty({
        description:
            'Forgot password without a tenant (`tenant.discoverOnLogin.passwordReset`): the code was proven for ' +
            'accounts in several tenants. Pick from `tenants` and reset with that entry\'s `resetToken`.',
        required: false,
    })
    requiresTenantSelection?: boolean;

    @ApiProperty({ type: [PasswordResetTenantOptionDto], required: false })
    tenants?: PasswordResetTenantOptionDto[];
}
