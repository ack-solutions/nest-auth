import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
    ITokensResponse,
    IUserResponse,
    IAuthResponse,
    IVerify2faResponse,
    NestAuthMFAMethodEnum,
    INestAuthTenant,
    INestAuthUserAccess,
    ILoginTenantOption,
    ILoginTenantSelectionResponse,
    IVerificationState,
    VerificationContact,
    VerificationPolicy,
} from '@ackplus/nest-auth-contracts';

/** Contact-verification state (`registration.verification`). */
export class VerificationStateDto implements IVerificationState {
    @ApiProperty({ description: 'The policy applies to this user and is not met yet: show the verification screen.', example: true })
    required: boolean;

    @ApiProperty({ enum: ['none', 'email', 'phone', 'any', 'all'], example: 'email' })
    policy: VerificationPolicy;

    @ApiProperty({ description: 'Contacts the user has but has not verified, that the policy counts.', enum: ['email', 'phone'], isArray: true, example: ['email'] })
    pending: VerificationContact[];

    @ApiProperty({ description: 'Contacts the policy needs that the user does not have (your app must collect them).', enum: ['email', 'phone'], isArray: true, example: [] })
    missing: VerificationContact[];

    @ApiPropertyOptional({ description: 'Signup with `sendOnSignup`: the contacts a code was just sent to.', enum: ['email', 'phone'], isArray: true })
    sent?: VerificationContact[];

    @ApiPropertyOptional({ description: 'Signup without a session: token for `send-*-verification` / `verify-*` without one. Short-lived, bound to this user and contact.' })
    verificationToken?: string;
}

/**
 * Authentication tokens response
 */
export class AuthTokensResponseDto implements ITokensResponse {
    @ApiProperty({
        description: 'JWT access token (short-lived)',
        example: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1c2VySWQiOiIxMjMiLCJpYXQiOjE2OTk5OTk5OTksImV4cCI6MTY5OTk5OTk5OX0.xyz',
    })
    accessToken: string;

    @ApiProperty({
        description: 'JWT refresh token (long-lived)',
        example: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1c2VySWQiOiIxMjMiLCJ0eXBlIjoicmVmcmVzaCIsImlhdCI6MTY5OTk5OTk5OX0.abc',
    })
    refreshToken: string;
}

/**
 * User information response
 */
export class UserResponseDto implements IUserResponse {
    @ApiProperty({
        description: 'User unique identifier',
        example: '123e4567-e89b-12d3-a456-426614174000',
    })
    id: string;

    @ApiPropertyOptional({
        description: 'User email address',
        example: 'user@example.com',
    })
    email?: string;

    @ApiPropertyOptional({
        description: 'User phone number',
        example: '+1234567890',
    })
    phone?: string;

    @ApiProperty({
        description: 'Email verification status',
        example: true,
    })
    emailVerifiedAt: Date;

    @ApiProperty({
        description: 'Phone verification status',
        example: true,
    })
    phoneVerifiedAt: Date;

    @ApiPropertyOptional({
        description: 'Whether MFA is enabled for this user',
        example: false,
    })
    isMfaEnabled?: boolean;

    @ApiPropertyOptional({
        description: 'User roles (role names)',
        example: ['admin', 'user'],
        type: [String],
    })
    roles?: string[];

    @ApiPropertyOptional({
        description: 'User permissions (flattened from roles)',
        example: ['read:users', 'write:users'],
        type: [String],
    })
    permissions?: string[];

    @ApiPropertyOptional({
        description: 'Additional user metadata',
        example: { firstName: 'John', lastName: 'Doe' },
    })
    metadata?: Record<string, any>;

    @ApiPropertyOptional({
        description: 'Tenant ID for multi-tenant applications',
        example: 'tenant-123',
    })
    tenantId?: string;
}

/**
 * Authentication Response with Tokens DTO
 *
 * Used in header mode (accessTokenType: 'header')
 * Returns tokens in the response body along with message and status.
 */
export class AuthWithTokensResponseDto extends AuthTokensResponseDto implements IAuthResponse {
    @ApiPropertyOptional({
        description: 'Success message (added by controller based on configuration)',
        example: 'Login successful',
    })
    message?: string;

    @ApiProperty({
        description: 'Whether multi-factor authentication is required',
        example: false,
    })
    isRequiresMfa: boolean;

    @ApiPropertyOptional({
        description: 'True when the user must set a new password before using the app (e.g. an admin-set temporary password). Route them to the change-password screen.',
        example: false,
    })
    mustChangePassword?: boolean;

    @ApiPropertyOptional({
        type: VerificationStateDto,
        description: 'Contact-verification state, when `registration.verification` (or `requireVerifiedEmail`) is set.',
    })
    verification?: VerificationStateDto;

    @ApiPropertyOptional({
        description: 'Available MFA methods when isRequiresMfa is true',
        example: ['email', 'totp'],
        enum: NestAuthMFAMethodEnum,
        isArray: true,
    })
    mfaMethods?: NestAuthMFAMethodEnum[];

    @ApiPropertyOptional({
        description: 'Default/recommended MFA method',
        example: 'email',
        enum: NestAuthMFAMethodEnum,
    })
    defaultMfaMethod?: NestAuthMFAMethodEnum;

    @ApiPropertyOptional({
        description: 'Trust token for trusted device verification',
        example: '1234567890',
    })
    trustToken?: string;

    @ApiPropertyOptional({
        description: 'Set when a login without a tenant (`tenant.discoverOnLogin`) matched several tenants. No session was created and the token fields are absent: show `tenants`, then call POST /auth/login/select-tenant.',
        example: true,
    })
    requiresTenantSelection?: boolean;

    @ApiPropertyOptional({
        description: 'With `requiresTenantSelection`: the tenants the credentials matched.',
        type: () => [LoginTenantOptionDto],
    })
    tenants?: LoginTenantOptionDto[];

    @ApiPropertyOptional({
        description: 'With `requiresTenantSelection`: single-use token for POST /auth/login/select-tenant.',
        example: 'eyJwIjoiZW1haWwifQ.3q2-7w8Jb1lV9YbQm0yX4c3N5R2t7k1HqZ9xP0aBcDe',
    })
    selectionToken?: string;

    @ApiPropertyOptional({
        description: 'With `requiresTenantSelection`: when `selectionToken` expires (ISO 8601).',
        example: '2026-12-15T10:05:00.000Z',
    })
    expiresAt?: string;
}

/** A tenant offered after a login without a tenant matched several. */
export class LoginTenantOptionDto implements ILoginTenantOption {
    @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174000' })
    id: string;

    @ApiPropertyOptional({ example: 'acme' })
    slug?: string;

    @ApiPropertyOptional({ example: 'Acme Inc' })
    name?: string;

    @ApiPropertyOptional({
        description: 'App fields added by `tenant.discoverOnLogin.describeTenants` (logo, town, ...)',
        type: Object,
        additionalProperties: true,
        example: { logoUrl: 'https://cdn.example.com/acme.png', city: 'Pune' },
    })
    metadata?: Record<string, unknown>;
}

/** `POST /auth/login` response when the member must pick a tenant (`tenant.discoverOnLogin`). */
export class LoginTenantSelectionResponseDto implements ILoginTenantSelectionResponse {
    @ApiPropertyOptional({ example: 'Choose a tenant to continue' })
    message?: string;

    @ApiProperty({ example: true, enum: [true] })
    requiresTenantSelection: true;

    @ApiProperty({ type: () => [LoginTenantOptionDto] })
    tenants: LoginTenantOptionDto[];

    @ApiProperty({ example: 'eyJwIjoiZW1haWwifQ.3q2-7w8Jb1lV9YbQm0yX4c3N5R2t7k1HqZ9xP0aBcDe' })
    selectionToken: string;

    @ApiProperty({ example: '2026-12-15T10:05:00.000Z' })
    expiresAt: string;
}

// Alias for backward compatibility
export type AuthResponseDto = AuthWithTokensResponseDto;

/**
 * Two-factor Authentication Response with Tokens DTO
 *
 * Used in header mode (accessTokenType: 'header')
 * Returns tokens in the response body after successful 2FA verification.
 */
export class Verify2faWithTokensResponseDto extends AuthTokensResponseDto implements IVerify2faResponse {
    @ApiPropertyOptional({
        description: 'Verification success message (added by controller)',
        example: '2FA verification successful',
    })
    message?: string;

    @ApiPropertyOptional({
        description: 'User information with roles and permissions',
        type: UserResponseDto,
    })
    user?: UserResponseDto;
}

// Alias for backward compatibility
export type Verify2faResponseDto = Verify2faWithTokensResponseDto;
