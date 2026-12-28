/**
 * @ackplus/nest-auth-react
 * 
 * React SDK for NestJS Auth
 * Provides hooks, components, and Next integration
 */

// Context & Provider
export { AuthContext, AuthContextValue } from './context/auth-context';
export { AuthProvider, AuthProviderProps, InitialAuthState } from './context/auth-provider';


// Hooks
export { useNestAuth } from './hooks/use-auth';
export { useUser } from './hooks/use-user';
export { useSession } from './hooks/use-session';
export { useAccessToken } from './hooks/use-access-token';
export { useAuthStatus, AuthStatusResult } from './hooks/use-auth-status';
export { useHasRole, useHasPermission } from './hooks/use-has-role';
export { useAuthHeaderFn, useAuthHeaderFnSync } from './hooks/use-auth-header-fn';
export { useClientConfig, useMultiAccountEnabled, UseClientConfigResult } from './hooks/use-client-config';
export { useVerification, UseVerificationResult } from './hooks/use-verification';
export { usePasskey, UsePasskeyResult } from './hooks/use-passkey';


// Guards
export { AuthGuard, AuthGuardProps } from './guards/auth-guard';
export { GuestGuard, GuestGuardProps } from './guards/guest-guard';
export { AddAccountGuard, AddAccountGuardProps } from './guards/add-account-guard';
export { RequireRole, RequireRoleProps } from './guards/require-role';
export { RequirePermission, RequirePermissionProps } from './guards/require-permission';
export { RequireVerification, RequireVerificationProps } from './guards/require-verification';

// HOC Guards (for both React and Next.js)
export { 
    withRequireRole, 
    createRequireRoleHOC,
    WithRequireRoleOptions,
    WithRequireRoleInjectedProps,
} from './guards/with-require-role';
export { 
    withRequirePermission, 
    createRequirePermissionHOC,
    WithRequirePermissionOptions,
    WithRequirePermissionInjectedProps,
} from './guards/with-require-permission';


// Next helpers
export { createNextAuthHelpers, NextAuthHelpers, NextAuthHelpersConfig, ServerAuthState } from './next/create-next-auth-helpers';
export { NextAuthProvider, NextAuthProviderProps } from './next/next-auth-provider';


// Multi-account switcher
export { AccountSwitcherProvider, AccountSwitcherProviderProps } from './account/account-switcher-provider';
export { AccountSwitcherContext, AccountSwitcherContextValue } from './account/account-switcher-context';
export { useAccountSwitcher, useAccounts, useActiveAccount } from './account/use-account-switcher';
export { createAccountSwitcherStore, AccountSwitcherStore, AccountSwitcherSnapshot } from './account/account-switcher-store';
// Re-export the manager API for convenience (canonical home is @ackplus/nest-auth-client).
export { AccountManager, CookieAccountManager, AccountMfaRequiredError, AccountTenantSelectionRequiredError, ACTIVE_ACCOUNT_COOKIE_NAME } from '@ackplus/nest-auth-client';
export type { AccountSnapshot, AccountMeta, AddAccountOptions, AccountManagerConfig, IAccountSwitcher, IClientConfig } from '@ackplus/nest-auth-client';

// Cross-tab sync
export { CrossTabSync, createCrossTabSync, SyncEvent, SyncEventType, SyncHandler } from './sync/cross-tab-sync';