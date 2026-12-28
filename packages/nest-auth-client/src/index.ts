/**
 * @ackplus/nest-auth-client
 * 
 * Framework-agnostic authentication client for NestJS Auth
 * Works in Node.js, browsers, and React Native
 */

// Re-export shared types from @ackplus/nest-auth-contracts
export * from '@ackplus/nest-auth-contracts';

// Client-specific types
export {
    AuthStatus,
    AuthState,
    AuthError,
    DecodedJwt,
    ClientSession,
    TokenState,
} from './types/auth.types';

// Config types
export {
    StorageAdapter,
    HttpAdapter,
    HttpRequestOptions,
    HttpResponse,
    Logger,
    EndpointConfig,
    AccessTokenType,
    AuthClientConfig,
    RequestOptions,
    GetAuthHeadersOptions,
} from './types/config.types';

// IClientConfig is exported via `export * from '@ackplus/nest-auth-contracts'` above.

export { DEFAULT_ENDPOINTS, NEST_AUTH_ADAPTER_REQUEST } from './types/config.types';


// Storage adapters
export { MemoryStorage } from './storage/memory.storage';
export { LocalStorageAdapter } from './storage/local.storage';
export { SessionStorageAdapter } from './storage/session.storage';
export { CookieStorageAdapter, CookieOptions } from './storage/cookie.storage';

// HTTP adapters
export { FetchAdapter } from './http/fetch.adapter';
export { createAxiosAdapter } from './http/axios.adapter';

// Token utilities
export { decodeJwt, isTokenExpired, getTokenExpirationDate, getTokenTimeToExpiry, getUserIdFromToken } from './token/jwt-utils';
export { TokenManager, TokenManagerConfig } from './token/token-manager';

// Auth client
export { AuthClient } from './client/auth-client';
export { EventEmitter, createAuthEventEmitter } from './client/event-emitter';
export type { AuthEvents } from './client/event-emitter';
export { RefreshQueue, RetryTracker } from './client/refresh-queue';
export { attachToAxios, attachToFetch } from './client/http-attach';
export type { AxiosLikeInstance, AttachOptions, AuthHeaderProvider } from './client/http-attach';

// Multi-account (account switcher)
export { AccountManager, AccountMfaRequiredError, AccountTenantSelectionRequiredError } from './account/account-manager';
export type { AccountSnapshot, AccountMeta, AddAccountOptions, AccountManagerConfig, IAccountSwitcher } from './account/account-manager';
export { CookieAccountManager, ACTIVE_ACCOUNT_COOKIE_NAME } from './account/cookie-account-manager';

// Utilities
export { hasRole, hasPermission, hasAnyAccess, hasAllAccess } from './utils/role-utils';

// Session-failure classification — the SDK's "only 401/403 ends a session" rule.
// Consumers read `error.kind` (or call `classifyAuthFailure`) instead of
// re-deriving the classification from status codes.
export { classifyAuthFailure, defaultMessageForStatus } from './utils/auth-failure';
export type { AuthFailureKind } from './utils/auth-failure';

// Passkeys (browser side of the ceremony)
export { isPasskeySupported, createPasskeyCredential, getPasskeyCredential } from './utils/webauthn';
