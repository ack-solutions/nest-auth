import { NestAuthUser } from "../../user/entities/user.entity";
import { NestAuthForgotPasswordRequestDto } from '../dto/requests/forgot-password.request.dto';
import { BaseAuthProvider } from "../../core/providers/base-auth.provider";
import { NestAuthOTP } from "../entities/otp.entity";

export interface PasswordResetRequestedEventPayload {
    user: NestAuthUser;
    tenantId?: string;
    input: NestAuthForgotPasswordRequestDto;
    otp: NestAuthOTP;
    code: string;
    provider: BaseAuthProvider;
    /**
     * Forgot password without a tenant (`tenant.discoverOnLogin.passwordReset`):
     * every account the one `code` was issued for. `user` is the first of them;
     * send ONE message to `user.email` / `user.phone`.
     */
    users?: NestAuthUser[];
    /** The tenants of `users`, same order. */
    tenantIds?: string[];
}

export class PasswordResetRequestedEvent {
    constructor(
        public readonly payload: PasswordResetRequestedEventPayload,
    ) { }
}
