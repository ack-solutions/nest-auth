// Guards
export * from './guards/auth.guard';

// Filters
export * from './filters/auth-exception.filter';

// Interceptors
export * from './interceptors/token-response.interceptor';

// Events
export * from './events/logged-out-all.event';
export * from './events/logged-out.event';
export * from './events/password-reset-requested.event';
export * from './events/password-reset.event';
export * from './events/user-2fa-verified.event';
export * from './events/user-logged-in.event';
export * from './events/user-refresh-token.event';
export * from './events/user-registered.event';
export * from './events/user-invited.event';
export * from './events/invite.events';
export * from './events/passkey.events';
export * from './events/two-factor-code-sent.event';
export * from './events/email-verification-requested.event';
export * from './events/phone-verification-requested.event';
export * from './events/passwordless-code-requested.event';

// Services — every provider AuthModule `exports` should be importable so
// consumers can inject it with a typed token (no deep imports).
export * from './services/auth.service';
export * from './services/mfa.service';
export * from './services/password.service';
export * from './services/verification.service';
export * from './services/verification-policy';
export * from './services/otp-flow.service';
export * from './services/logout.service';
export * from './services/session-token.service';
export * from './services/invite.service';
export * from './services/passkey.service';
export * from './services/login-tenant-discovery.service';

// Controllers
export * from './controllers/auth.controller';
export * from './controllers/mfa.controller';

// DTOs
export * from './dto/requests/login.request.dto';
export * from './dto/requests/signup.request.dto';
export * from './dto/credentials/social-credentials.dto';
export * from './dto/credentials/email-credentials.dto';
export * from './dto/credentials/phone-credentials.dto';
export * from './dto/credentials/passwordless-otp-credentials.dto';
export * from './dto/requests/forgot-password.request.dto';
export * from './dto/requests/reset-password-with-token.request.dto';
export * from './dto/requests/verify-forgot-password-otp-request-dto';
export * from './dto/requests/send-mfa-code.request.dto';
export * from './dto/requests/change-password.request.dto';
export * from './dto/requests/toggle-mfa.request.dto';
export * from './dto/requests/refresh-token.request.dto';
export * from './dto/requests/verify-2fa.request.dto';
export * from './dto/requests/switch-tenant.request.dto';
export * from './dto/requests/verify-totp-setup.request.dto';
export * from './dto/requests/passwordless-send.request.dto';
export * from './dto/responses/auth.response.dto';
export * from './dto/responses/auth-cookie.response.dto';
export * from './dto/responses/verify-otp.response.dto';
export * from './dto/responses/mfa-status.response.dto';
export * from './dto/responses/client-config.response.dto';

// Entities
export * from './entities/otp.entity';
export * from './entities/mfa-secret.entity';
export * from './entities/trusted-device.entity';
