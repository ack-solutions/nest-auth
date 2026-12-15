/**
 * Password Types
 * Password reset and change types
 */

import type { ILoginTenantOption } from './auth';

export interface IForgotPasswordRequest {
    email?: string;
    phone?: string;
    tenantId?: string;
}

export interface IResetPasswordRequest {
    code: string;
    newPassword: string;
}

export interface IResetPasswordWithTokenRequest {
    token: string;
    newPassword: string;
}

export interface IChangePasswordRequest {
    currentPassword: string;
    newPassword: string;
}

export interface IVerifyForgotPasswordOtpRequest {
    email?: string;
    phone?: string;
    /** Verification or magic-link code (matches entity `code` field). */
    code: string;
    tenantId?: string;
}

/** One tenant account a forgot-password code was proven for, with its own reset token. */
export interface IPasswordResetTenantOption extends ILoginTenantOption {
    /** Use with `POST /auth/reset-password` to set this tenant account's password. */
    resetToken: string;
}

export interface IVerifyOtpResponse {
    message: string;
    resetToken?: string;
    token?: string;
    /**
     * `tenant.discoverOnLogin.passwordReset`, no tenant named: the code was
     * proven for accounts in several tenants. Pick one (or several) from
     * `tenants` and reset with its `resetToken`.
     */
    requiresTenantSelection?: boolean;
    tenants?: IPasswordResetTenantOption[];
}
