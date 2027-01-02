/**
 * Core AuthClient class
 * Framework-agnostic authentication client
 */

import {
    ITokenPair,
    ISignupRequest,
    IRefreshRequest,
    IForgotPasswordRequest,
    IResetPasswordWithTokenRequest,
    IVerifyEmailRequest,
    IVerifyForgotPasswordOtpRequest,
    ISendEmailVerificationRequest,
    ISendPhoneVerificationRequest,
    IVerifyPhoneRequest,
    IVerificationState,
    IChangePasswordRequest,
    IVerify2faRequest,
    IVerifyRecoveryCodeRequest,
    IGenerateRecoveryCodesResponse,
    IAuthResponse,
    IMessageResponse,
    IVerifyOtpResponse,
    IVerify2faResponse,
    ITotpSetupResponse,
    ISetupTotpRequest,
    IVerifyTotpSetupRequest,
    IMfaStatusResponse,
    IMfaDevice,
    IToggleMfaRequest,
    ISwitchTenantRequest,
    INestAuthUserAccess,
    IPasswordlessSendRequest,
    IPasswordlessLoginRequest,
    NEST_AUTH_PASSWORDLESS_PROVIDER,
    ISessionUserData,
    ILoginRequest,
    IClientConfig,
    ISelectLoginTenantRequest,
    IInvite,
    IInviteRequest,
    IInviteCheckRequest,
    IInviteCheckResponse,
    IInviteAcceptRequest,
    InviteStatus,
    ISessionInfo,
    IPasskey,
    IPasskeyOptionsResponse,
} from '@ackplus/nest-auth-contracts';
import { createPasskeyCredential, getPasskeyCredential, isPasskeySupported } from '../utils/webauthn';
import {
    AuthClientConfig,
    HttpResponse,
    RequestOptions,
    GetAuthHeadersOptions,
    DEFAULT_ENDPOINTS,
} from '../types/config.types';
import { ClientSession, TokenState } from '../types/auth.types';
import { AuthError } from '../types/auth.types';
import { classifyAuthFailure, defaultMessageForStatus } from '../utils/auth-failure';
import { LocalStorageAdapter } from '../storage/local.storage';
import { FetchAdapter } from '../http/fetch.adapter';
import { TokenManager } from '../token/token-manager';
import { decodeJwt, getUserIdFromToken } from '../token/jwt-utils';
import { EventEmitter, AuthEvents } from './event-emitter';
import { RefreshQueue } from './refresh-queue';
import {
    attachToAxios,
    attachToFetch,
    type AxiosLikeInstance,
    type AttachOptions,
} from './http-attach';

/** Storage keys */
const STORAGE_KEYS = {
    SESSION: 'session',
};

/**
 * Main authentication client
 * 
 * @example
 * ```typescript
 * import { AuthClient } from '@ackplus/nest-auth-client';
 * 
 * const client = new AuthClient({
 *   baseUrl: 'http://localhost:3000',
 *   accessTokenType: 'header',
 * });
 * 
 * // Login
 * const response = await client.login({
 *   credentials: { email: 'user@example.com', password: 'password' }
 * });
 * 
 * // Get current user
 * const user = await client.me();
 * ```
 */
export class AuthClient {
    private config: Required<Pick<AuthClientConfig, 'baseUrl'>> & AuthClientConfig;
    private tokenManager: TokenManager;
    private events: EventEmitter<AuthEvents>;
    private refreshQueue: RefreshQueue;
    private isAuthenticated: boolean = false;

    private session: ClientSession | null = null;

    private tenantId: string | undefined;

    private timeout: number = 30000;

    constructor(config: AuthClientConfig) {
        // Apply defaults
        this.config = {
            ...config,
            endpoints: { ...DEFAULT_ENDPOINTS, ...config.endpoints },
            accessTokenType: config.accessTokenType ?? null,
            storage: config.storage ?? new LocalStorageAdapter(),
            httpAdapter: config.httpAdapter ?? new FetchAdapter(),
            autoRefresh: config.autoRefresh ?? true,
            refreshThreshold: config.refreshThreshold ?? 60,
        };

        // Active tenant is set from token/session after login or from loadPersistedState; use config.defaultTenantId only as fallback

        // Initialize token manager
        this.tokenManager = new TokenManager({
            storage: this.config.storage!,
            accessTokenType: this.config.accessTokenType!,
            refreshThreshold: this.config.refreshThreshold,
            logger: this.config.logger,
        });

        // Initialize utilities
        this.events = new EventEmitter<AuthEvents>();
        this.refreshQueue = new RefreshQueue();

        // Load persisted state and emit tokensSet event if tokens are restored
        this.loadPersistedState().then(() => {
            // After loading persisted state, check if tokens exist and emit tokensSet event
            // This ensures onTokensSet callback is called when tokens are restored from storage
            this.emitTokensSetIfRestored();
        }).catch((error) => {
            this.log('warn', 'Failed to load persisted state', error);
        });
    }

    // ============================================================================
    // Internal helpers
    // ============================================================================

    private log(level: 'debug' | 'info' | 'warn' | 'error', message: string, ...args: any[]): void {
        if (this.config.logger?.[level]) {
            this.config.logger[level](message, ...args);
        }
    }

    private async loadPersistedState(): Promise<void> {
        try {
            const sessionJson = await Promise.resolve(this.config.storage!.get(STORAGE_KEYS.SESSION));
            if (sessionJson) {
                this.session = JSON.parse(sessionJson);
                this.tenantId = this.session?.tenantId ?? undefined;
            }
        } catch (error) {
            this.log('warn', 'Failed to load persisted auth state', error);
        }
    }

    /**
     * Emit tokensSet event if tokens were restored from storage
     * This ensures onTokensSet callback is called when tokens are restored on app reload
     */
    private async emitTokensSetIfRestored(): Promise<void> {
        try {
            // Only emit in header mode (in cookie mode, tokens are managed by server)
            if (!this.tokenManager.isHeaderMode()) {
                return;
            }

            // Check if tokens exist in storage
            const tokens = await this.tokenManager.getTokens();
            if (tokens && tokens.accessToken && tokens.refreshToken) {
                const trustToken = await this.tokenManager.getTrustToken();

                this.log('debug', 'emitTokensSetIfRestored: Tokens found in storage, emitting tokensSet event', {
                    hasAccessToken: !!tokens.accessToken,
                    hasRefreshToken: !!tokens.refreshToken,
                    hasTrustToken: !!trustToken,
                });

                // Emit tokensSet event to notify listeners (e.g., AuthProvider's onTokensSet callback)
                // This ensures global HTTP clients (like Axios) can sync their headers on app reload
                await this.events.emitAsync('tokensSet', {
                    accessToken: tokens.accessToken,
                    refreshToken: tokens.refreshToken,
                    trustToken: trustToken || undefined,
                });

                this.log('debug', 'emitTokensSetIfRestored: tokensSet event emitted successfully');
            } else {
                this.log('debug', 'emitTokensSetIfRestored: No tokens found in storage');
            }
        } catch (error) {
            this.log('warn', 'emitTokensSetIfRestored: Failed to emit tokensSet event', error);
        }
    }

    private async persistState(): Promise<void> {
        try {
            if (this.session) {
                await Promise.resolve(this.config.storage!.set(STORAGE_KEYS.SESSION, JSON.stringify(this.session)));
            } else {
                await Promise.resolve(this.config.storage!.remove(STORAGE_KEYS.SESSION));
            }
        } catch (error) {
            this.log('warn', 'Failed to persist auth state', error);
        }
    }

    private buildUrl(endpoint: string): string {
        const base = this.config.baseUrl.replace(/\/$/, '');
        const path = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
        return `${base}${path}`;
    }

    private getEndpoint(key: keyof typeof DEFAULT_ENDPOINTS): string {
        return (this.config.endpoints as Record<string, string>)[key] || DEFAULT_ENDPOINTS[key];
    }


    private getTenantIdValue(): string | undefined {
        return this.tenantId;
    }

    private async buildHeaders(options?: RequestOptions): Promise<Record<string, string>> {
        const headers: Record<string, string> = {
            'Content-Type': 'application/json',
            ...options?.headers,
        };

        // Add access token type header to communicate preferred mode to backend
        const mode = this.tokenManager.getMode();
        if (mode) {
            headers['x-access-token-type'] = mode;
            this.log('debug', 'buildHeaders: Mode', mode);
        }

        // Add authorization header if in header mode
        if (this.tokenManager.isHeaderMode() && !options?.skipAuthHeader) {
            const authHeader = await this.tokenManager.getAuthorizationHeader();
            if (authHeader) {
                headers['Authorization'] = authHeader;
                this.log('debug', 'buildHeaders: Authorization header added');
            } else {
                this.log('debug', 'buildHeaders: No auth header returned');
            }

        } else {
            this.log('debug', 'buildHeaders: Cookie mode - skipping Authorization header');
        }

        // Add trust token header if in header mode (for trusted device verification)
        // In cookie mode, trust token is automatically sent via cookies
        if (this.tokenManager.isHeaderMode()) {
            const trustToken = await this.tokenManager.getTrustToken();
            if (trustToken) {
                // Use configurable header name or default
                const trustHeaderName = this.config.trustDeviceHeaderName || 'nest_auth_device_trust';
                headers[trustHeaderName] = trustToken;
                this.log('debug', 'buildHeaders: Trust token header added', { headerName: trustHeaderName });
            }
        }

        return headers;
    }

    private async request<T>(
        method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH',
        endpoint: string,
        body?: any,
        options?: RequestOptions
    ): Promise<HttpResponse<T>> {
        const url = this.buildUrl(endpoint);
        const headers = await this.buildHeaders(options);

        this.log('debug', 'AuthClient.request', {
            url,
            method,
            headers: Object.keys(headers),
            isCookie: this.tokenManager.isCookieMode(),
        });

        const makeRequest = async (): Promise<HttpResponse<T>> => {
            return this.config.httpAdapter!.request<T>({
                url,
                method,
                headers,
                body,
                credentials: this.tokenManager.isCookieMode() ? 'include' : 'same-origin',
                timeout: options?.timeout ?? this.timeout,
                signal: options?.signal,
            });
        };
        let response: HttpResponse<T>;
        try {
            response = await makeRequest();
        } catch (error) {
            // Network error / adapter threw: return a consistent response shape
            // so callers don't crash on `response.status`.
            this.log('warn', 'AuthClient.request: HTTP adapter threw', { url, method, error });
            response = {
                status: 0,
                ok: false,
                data: null as any,
                headers: {},
            };
        }

        // Handle 401 with token refresh
        if (
            response.status === 401 &&
            !options?.skipRefresh &&
            this.config.autoRefresh
        ) {
            this.log('debug', '401 received, attempting token refresh');

            try {
                // Refresh tokens (the retry below is sent once, so it cannot loop)
                await this.refresh();

                // Retry the original request with new token
                const newHeaders = await this.buildHeaders(options);
                response = await this.config.httpAdapter!.request<T>({
                    url,
                    method,
                    headers: newHeaders,
                    body,
                    credentials: this.tokenManager.isCookieMode() ? 'include' : 'same-origin',
                    timeout: options?.timeout ?? this.timeout,
                    signal: options?.signal,
                });
            } catch (refreshError) {
                this.log('debug', 'Token refresh failed', refreshError);
                // Refresh failed — return the original 401 response and let the
                // caller handle it. Token state is already correct: refresh()
                // cleared it ONLY on a definitive rejection (401/403); on an
                // INDETERMINATE failure (network/timeout/429/5xx) it left stored
                // tokens untouched, so a propagated 401 here never means the
                // session was destroyed.
            }
        }

        return response;
    }

    private handleError(response: HttpResponse<any>): AuthError {
        const error: AuthError = {
            // Prefer the server's own message; fall back to a user-friendly,
            // status-appropriate default (network/timeout/5xx rarely carry one).
            message: response.data?.message || defaultMessageForStatus(response.status),
            code: response.data?.code || response.data?.error,
            statusCode: response.status,
            // The single session-classification signal callers read instead of
            // re-deriving it from the status code.
            kind: classifyAuthFailure(response.status),
            details: response.data,
        };

        // A route blocked by the verification policy carries the state.
        if (response.status === 403) this.noteVerification(response.data?.verification);

        this.events.emit('error', error);
        this.config.onError?.(error);

        return error;
    }

    /**
     * Store tokens only (without setting authenticated state)
     * Used for MFA flow where tokens are needed but user is not yet authenticated
     */
    private async storeTokensOnly(tokens: { accessToken?: string; refreshToken?: string; trustToken?: string }): Promise<void> {
        if (tokens.accessToken && tokens.refreshToken) {
            this.log('debug', 'storeTokensOnly: Storing tokens for MFA flow', {
                hasAccessToken: !!tokens.accessToken,
                hasRefreshToken: !!tokens.refreshToken,
                hasTrustToken: !!tokens.trustToken,
                mode: this.tokenManager.getMode(),
            });
            await this.tokenManager.setTokens({
                accessToken: tokens.accessToken,
                refreshToken: tokens.refreshToken,
            });

            // Store trust token if present
            if (tokens.trustToken) {
                await this.tokenManager.setTrustToken(tokens.trustToken);
            }

            // Emit tokensSet event and wait for all listeners (include trust token if present)
            await this.events.emitAsync('tokensSet', {
                accessToken: tokens.accessToken,
                refreshToken: tokens.refreshToken,
                trustToken: tokens.trustToken || undefined,
            });
            this.log('debug', 'storeTokensOnly: Tokens stored successfully');
        } else {
            this.log('debug', 'storeTokensOnly: No tokens to store', {
                hasAccessToken: !!tokens.accessToken,
                hasRefreshToken: !!tokens.refreshToken,
            });
        }
    }

    private async handleAuthResponse(response: IAuthResponse): Promise<void> {

        // Store tokens if in header mode and tokens are present
        const trustToken = (response as any).trustToken;
        if (response.accessToken && response.refreshToken) {
            await this.tokenManager.setTokens({
                accessToken: response.accessToken,
                refreshToken: response.refreshToken,
            });

            // Store trust token if present (works in both header and cookie mode)
            // In cookie mode, backend sets it as cookie, but we also store it for reference
            // In header mode, we need to send it in headers
            if (trustToken) {
                await this.tokenManager.setTrustToken(trustToken);
            }

            // Emit tokensSet event and wait for all listeners (include trust token if present)
            await this.events.emitAsync('tokensSet', {
                accessToken: response.accessToken,
                refreshToken: response.refreshToken,
                trustToken: trustToken || undefined,
            });
        } 

        // Create session and set active tenant from token, then user, then first membership, then config default
        const decoded = response.accessToken ? decodeJwt(response.accessToken) : null;

        const activeTenantId = decoded?.tenantId;

        this.tenantId = activeTenantId;

        this.session = {
            id: decoded?.sessionId || '',
            userId: getUserIdFromToken(response.accessToken) || '',
            tenantId: activeTenantId,
            accessToken: this.tokenManager.isHeaderMode() ? response.accessToken : undefined,
            refreshToken: this.tokenManager.isHeaderMode() ? response.refreshToken : undefined,
            expiresAt: decoded?.exp ? new Date(decoded.exp * 1000) : undefined,
        };

        // Persist state
        await this.persistState();

        this.isAuthenticated = true;
    }

    // ============================================================================
    // Public API - Authentication
    // ============================================================================

    /**
     * Login with credentials
     */
    async login(dto: ILoginRequest, options?: RequestOptions): Promise<IAuthResponse> {
        const endpoint = this.getEndpoint('login');
        const response = await this.request<IAuthResponse>('POST', endpoint, dto, { ...options, skipRefresh: true });

        if (!response.ok) {
            throw this.handleError(response);
        }

        // `tenant.discoverOnLogin`: the credentials matched several tenants.
        // No session exists yet — hand the choice to the app, store nothing.
        if (response.data?.requiresTenantSelection) {
            this.log('debug', 'login: tenant selection required');
            return response.data;
        }

        this.noteVerification(response.data?.verification);
        return this.applyLoginResponse(response.data);
    }

    /**
     * Finish a login that returned `requiresTenantSelection: true`
     * (`tenant.discoverOnLogin`, ISOLATED mode): pass the response's
     * `selectionToken` and the tenant the member picked. Resolves like
     * `login()` — check `isRequiresMfa` the same way. The token is single use.
     *
     * @example
     * ```ts
     * const res = await authClient.login({ providerName: 'email', credentials: { email, password } });
     * if (res.requiresTenantSelection) {
     *   const tenantId = await askUser(res.tenants!); // your picker
     *   await authClient.selectLoginTenant({ selectionToken: res.selectionToken!, tenantId });
     * }
     * ```
     */
    async selectLoginTenant(dto: ISelectLoginTenantRequest, options?: RequestOptions): Promise<IAuthResponse> {
        const endpoint = this.getEndpoint('selectLoginTenant');
        const response = await this.request<IAuthResponse>('POST', endpoint, dto, { ...options, skipRefresh: true });

        if (!response.ok) {
            throw this.handleError(response);
        }
        this.noteVerification(response.data?.verification);
        return this.applyLoginResponse(response.data);
    }

    // ── The person's own sessions ("your devices") ───────────────────────────

    /**
     * The signed-in person's live sessions: device, address, when last used,
     * and which one is this client's (`current`). For a "your devices" page.
     */
    async listSessions(options?: RequestOptions): Promise<ISessionInfo[]> {
        const response = await this.request<ISessionInfo[]>('GET', this.getEndpoint('sessions'), undefined, options);
        if (!response.ok) throw this.handleError(response);
        return response.data;
    }

    /**
     * End one of the person's own sessions, for example a lost phone. Ending
     * the current one signs this client out on the server; call `logout()` for
     * that instead, so local state is cleared too.
     */
    async revokeSession(sessionId: string, options?: RequestOptions): Promise<IMessageResponse & { revoked: number }> {
        const response = await this.request<any>('DELETE', `${this.getEndpoint('sessions')}/${encodeURIComponent(sessionId)}`, undefined, options);
        if (!response.ok) throw this.handleError(response);
        return response.data;
    }

    /** End every session of the person except this one ("sign out of my other devices"). */
    async revokeOtherSessions(options?: RequestOptions): Promise<IMessageResponse & { revoked: number }> {
        const response = await this.request<any>('POST', `${this.getEndpoint('sessions')}/revoke-others`, {}, options);
        if (!response.ok) throw this.handleError(response);
        return response.data;
    }

    // ── Passkeys (backend `passkey.enabled`) ─────────────────────────────────

    /**
     * Passkey (WebAuthn) sign-in.
     *
     * @example
     * ```typescript
     * await authClient.passkey.login();                       // sign in, no email needed
     * await authClient.passkey.register({ label: 'MacBook' }); // add one while signed in
     * await authClient.passkey.register({ acceptanceToken });  // accept an invite with a passkey
     * ```
     *
     * `register` and `login` run the browser prompt themselves. Where there is no
     * `navigator.credentials` (React Native), pass `create` / `get`: a function
     * that takes the options JSON and returns the response JSON.
     */
    readonly passkey = {
        /** `true` when this environment can show the passkey prompt itself. */
        isSupported: (): boolean => isPasskeySupported(),

        /**
         * Register a passkey. Signed in: returns the new passkey. With
         * `acceptanceToken` (from `checkInvite`): accepts the invite and signs in,
         * returning a login response.
         */
        register: async (
            input: { label?: string; acceptanceToken?: string; create?: (options: Record<string, any>) => Promise<Record<string, any>> } = {},
            options?: RequestOptions,
        ): Promise<IPasskey | IAuthResponse> => {
            const viaInvite = !!input.acceptanceToken;
            const body = viaInvite ? { acceptanceToken: input.acceptanceToken } : {};
            const start = await this.request<IPasskeyOptionsResponse>('POST', this.getEndpoint('passkeyRegisterOptions'), body, viaInvite ? { ...options, skipRefresh: true } : options);
            if (!start.ok) throw this.handleError(start);
            const credential = await (input.create ?? createPasskeyCredential)(start.data.options);
            const finish = await this.request<any>('POST', this.getEndpoint('passkeyRegisterVerify'), {
                ...body, challengeId: start.data.challengeId, response: credential, ...(input.label ? { label: input.label } : {}),
            }, viaInvite ? { ...options, skipRefresh: true } : options);
            if (!finish.ok) throw this.handleError(finish);
            if (!viaInvite) return finish.data as IPasskey;
            this.noteVerification(finish.data?.verification);
            return this.applyLoginResponse(finish.data as IAuthResponse);
        },

        /** Sign in with a passkey. No identifier: the passkey says who the user is. */
        login: async (
            input: { tenantId?: string; get?: (options: Record<string, any>) => Promise<Record<string, any>> } = {},
            options?: RequestOptions,
        ): Promise<IAuthResponse> => {
            const start = await this.request<IPasskeyOptionsResponse>('POST', this.getEndpoint('passkeyLoginOptions'), {}, { ...options, skipRefresh: true });
            if (!start.ok) throw this.handleError(start);
            const credential = await (input.get ?? getPasskeyCredential)(start.data.options);
            const finish = await this.request<IAuthResponse>('POST', this.getEndpoint('passkeyLoginVerify'), {
                challengeId: start.data.challengeId, response: credential, ...(input.tenantId ? { tenantId: input.tenantId } : {}),
            }, { ...options, skipRefresh: true });
            if (!finish.ok) throw this.handleError(finish);
            this.noteVerification(finish.data?.verification);
            return this.applyLoginResponse(finish.data);
        },

        /** The signed-in user's passkeys. */
        list: async (options?: RequestOptions): Promise<IPasskey[]> => {
            const response = await this.request<IPasskey[]>('GET', this.getEndpoint('passkeys'), undefined, options);
            if (!response.ok) throw this.handleError(response);
            return response.data;
        },

        rename: async (passkeyId: string, label: string, options?: RequestOptions): Promise<IPasskey> => {
            const response = await this.request<IPasskey>('PATCH', `${this.getEndpoint('passkeys')}/${encodeURIComponent(passkeyId)}`, { label }, options);
            if (!response.ok) throw this.handleError(response);
            return response.data;
        },

        /** Remove a passkey. Refused (`PASSKEY_LAST_SIGN_IN_METHOD`) when it is the only way to sign in. */
        remove: async (passkeyId: string, options?: RequestOptions): Promise<IMessageResponse & { revokedSessions: number }> => {
            const response = await this.request<any>('DELETE', `${this.getEndpoint('passkeys')}/${encodeURIComponent(passkeyId)}`, undefined, options);
            if (!response.ok) throw this.handleError(response);
            return response.data;
        },
    };

    // ── Invites (backend `invite.enabled`) ───────────────────────────────────

    /**
     * Prove an invite key for the email / phone it was sent to. Returns an
     * `acceptanceToken` for {@link acceptInvite}, who invited, the roles, and
     * whether a password is needed. No session is required.
     *
     * @example
     * ```typescript
     * const invite = await authClient.checkInvite({ email, key });
     * await authClient.acceptInvite({
     *   acceptanceToken: invite.acceptanceToken,
     *   password: invite.requiresPassword ? password : undefined,
     * });
     * ```
     */
    async checkInvite(dto: IInviteCheckRequest, options?: RequestOptions): Promise<IInviteCheckResponse> {
        const response = await this.request<IInviteCheckResponse>('POST', this.getEndpoint('checkInvite'), dto, { ...options, skipRefresh: true });
        if (!response.ok) throw this.handleError(response);
        return response.data;
    }

    /** Accept an invite with the token from {@link checkInvite}. Signs the member in, like `login`. */
    async acceptInvite(dto: IInviteAcceptRequest, options?: RequestOptions): Promise<IAuthResponse> {
        const response = await this.request<IAuthResponse>('POST', this.getEndpoint('acceptInvite'), dto, { ...options, skipRefresh: true });
        if (!response.ok) throw this.handleError(response);
        this.noteVerification(response.data?.verification);
        return this.applyLoginResponse(response.data);
    }

    /** Admin (`users.invite`): invite a member. `roleIds` also needs `users.invite.roles`. The key is never returned. */
    async inviteMember(dto: IInviteRequest, options?: RequestOptions): Promise<IMessageResponse & { userId?: string; isNewUser: boolean; inviteId?: string; expiresAt?: string }> {
        const response = await this.request<any>('POST', this.getEndpoint('invite'), dto, options);
        if (!response.ok) throw this.handleError(response);
        return response.data;
    }

    /** Admin (`users.invite`): the current tenant's invites, newest first. */
    async listInvites(status?: InviteStatus, options?: RequestOptions): Promise<IInvite[]> {
        const endpoint = this.getEndpoint('invites') + (status ? `?status=${encodeURIComponent(status)}` : '');
        const response = await this.request<IInvite[]>('GET', endpoint, undefined, options);
        if (!response.ok) throw this.handleError(response);
        return response.data;
    }

    /** Admin (`users.invite`): send an invite again with a new key. The old key stops working. */
    async resendInvite(inviteId: string, options?: RequestOptions): Promise<IInvite> {
        const response = await this.request<IInvite>('POST', `${this.getEndpoint('invites')}/${encodeURIComponent(inviteId)}/resend`, {}, options);
        if (!response.ok) throw this.handleError(response);
        return response.data;
    }

    /** Admin (`users.invite`): revoke an open invite. */
    async revokeInvite(inviteId: string, options?: RequestOptions): Promise<IInvite> {
        const response = await this.request<IInvite>('POST', `${this.getEndpoint('invites')}/${encodeURIComponent(inviteId)}/revoke`, {}, options);
        if (!response.ok) throw this.handleError(response);
        return response.data;
    }

    /** Emit `verificationRequired` when a response says the user must verify a contact. */
    private noteVerification(state: IVerificationState | undefined): void {
        if (state?.required) this.events.emit('verificationRequired', state);
    }

    /** Store what a successful login/selection returned (MFA-aware). */
    private async applyLoginResponse(data: IAuthResponse): Promise<IAuthResponse> {
        const response = { data };

        // Check if MFA is required
        if (response.data.isRequiresMfa) {
            this.log('debug', 'login: MFA required - storing tokens for MFA flow');
            // Store tokens even when MFA is required so MFA APIs can be called
            // But don't set authenticated state until MFA is verified
            await this.storeTokensOnly({
                accessToken: response.data.accessToken,
                refreshToken: response.data.refreshToken,
                trustToken: (response.data as any).trustToken,
            });
            return response.data;
        }

        // Full authentication - store tokens and set authenticated state
        await this.handleAuthResponse(response.data);
        return response.data;
    }

    /**
     * Social / OAuth login (RN-1). Acquire the provider token yourself (web
     * popup via Google Identity Services / Apple JS, or a native SDK like
     * `@react-native-google-signin`), then pass it here.
     *
     * Composes the `login` DTO and reuses the MFA-aware `login()` path. Defaults
     * `createUserIfNotExists: true` so a first-time social sign-in provisions the
     * account (matching the backend's social-login behaviour).
     *
     * @example
     * ```ts
     * // After getting an id token from Google Identity Services / native SDK:
     * const res = await authClient.socialLogin('google', idToken, { type: 'idToken' });
     * ```
     */
    async socialLogin(
        provider: 'google' | 'github' | 'facebook' | 'apple' | (string & {}),
        token: string,
        opts?: {
            type?: 'idToken' | 'accessToken';
            createUserIfNotExists?: boolean;
            tenantId?: string;
            /**
             * Nonce for native sign-in replay protection — pass the same nonce
             * you handed to the native Apple/Google SDK. The backend checks it
             * against the verified token.
             */
            nonce?: string;
            /**
             * Full display name. Apple only returns the user's name on the FIRST
             * native sign-in, so pass it here to persist it. Prefer
             * `firstName`/`lastName` when you have them separately.
             */
            name?: string;
            /**
             * Given/first name. Needed for Apple Sign In, which returns the name
             * only on the first authorization (capture it then and pass it here).
             */
            firstName?: string;
            /** Family/last name (see `firstName`). */
            lastName?: string;
            /**
             * Avatar / profile-picture URL. Apple provides no photo — pass one
             * only if your app sourced it elsewhere. Google's `picture` is used
             * as a fallback when omitted.
             */
            avatarUrl?: string;
            /** Extra credential fields some providers need. */
            extraCredentials?: Record<string, unknown>;
        },
        options?: RequestOptions,
    ): Promise<IAuthResponse> {
        const dto: ILoginRequest = {
            providerName: provider,
            credentials: {
                token,
                ...(opts?.type ? { type: opts.type } : {}),
                ...(opts?.nonce ? { nonce: opts.nonce } : {}),
                ...(opts?.name ? { name: opts.name } : {}),
                ...(opts?.firstName ? { firstName: opts.firstName } : {}),
                ...(opts?.lastName ? { lastName: opts.lastName } : {}),
                ...(opts?.avatarUrl ? { avatarUrl: opts.avatarUrl } : {}),
                ...(opts?.extraCredentials ?? {}),
            } as ILoginRequest['credentials'],
            createUserIfNotExists: opts?.createUserIfNotExists ?? true,
            ...(opts?.tenantId ? { tenantId: opts.tenantId } : {}),
        } as ILoginRequest;

        return this.login(dto, options);
    }

    /**
     * Sign up a new user
     */
    async signup(dto: ISignupRequest, options?: RequestOptions): Promise<IAuthResponse> {
        const endpoint = this.getEndpoint('signup');
        const response = await this.request<IAuthResponse>('POST', endpoint, dto, { ...options, skipRefresh: true });

        if (!response.ok) {
            throw this.handleError(response);
        }

        // `registration.autoLoginAfterSignup: false`: the account exists but there
        // is no session, and in header mode the answer says so by carrying no
        // access token. (In cookie mode the body never has one, so it cannot tell.)
        if (this.tokenManager.isCookieMode() || response.data?.accessToken) {
            await this.handleAuthResponse(response.data);
        }
        this.noteVerification(response.data?.verification);
        return response.data;
    }

    /**
     * Passwordless — request a login code via email or SMS (`channel`).
     */
    async passwordlessSend(dto: IPasswordlessSendRequest, options?: RequestOptions): Promise<IMessageResponse> {
        const endpoint = this.getEndpoint('passwordlessSend');
        const response = await this.request<IMessageResponse>('POST', endpoint, dto, { ...options, skipRefresh: true });
        if (!response.ok) {
            throw this.handleError(response);
        }
        return response.data;
    }

    /**
     * Passwordless — complete sign-in by exchanging the emailed/texted code for a
     * session (the completion step for {@link passwordlessSend}). Returns a normal
     * auth response and sets the session, exactly like {@link login}.
     *
     * `channel` defaults to trying both email and SMS; pass the one you sent to
     * for a single-channel check. ISOLATED-ready via `tenantId`.
     *
     * @example
     * ```ts
     * await auth.passwordlessSend({ identifier: 'a@b.com', channel: 'email', tenantId });
     * // ...user enters the code:
     * await auth.passwordlessLogin({ identifier: 'a@b.com', code: '123456', channel: 'email', tenantId });
     * ```
     */
    async passwordlessLogin(dto: IPasswordlessLoginRequest, options?: RequestOptions): Promise<IAuthResponse> {
        const channels = dto.channel
            ? (Array.isArray(dto.channel) ? dto.channel : [dto.channel])
            : (['email', 'sms'] as const);
        return this.login(
            {
                providerName: NEST_AUTH_PASSWORDLESS_PROVIDER,
                credentials: { identifier: dto.identifier, code: dto.code, channels } as ILoginRequest['credentials'],
                tenantId: dto.tenantId,
                rememberMe: dto.rememberMe,
            },
            options,
        );
    }


    /**
     * Clear tokens, in-memory state, persisted state, and emit logout events.
     * Shared by logout() and logoutAll().
     */
    private async clearAuthState(cancelRefresh = true): Promise<void> {
        await this.tokenManager.clearTokens();
        await this.events.emitAsync('tokensRemoved', undefined);

        this.session = null;
        this.tenantId = undefined;
        this.isAuthenticated = false;

        await this.persistState();
        if (cancelRefresh) this.refreshQueue.cancel();

        this.events.emit('logout', undefined);
        this.config.onLogout?.();
    }

    /**
     * Logout the current user
     */
    async logout(options?: RequestOptions): Promise<void> {
        const endpoint = this.getEndpoint('logout');

        try {
            // Send the refresh token too (header mode; in cookie mode the cookie
            // goes by itself). With an expired access token the server finds no
            // user, and would answer 200 while the session lived on; the refresh
            // token still names the session, so the server can end it.
            const refreshToken = this.tokenManager.isHeaderMode() ? await this.tokenManager.getRefreshToken() : null;
            await this.request<IMessageResponse>('POST', endpoint, refreshToken ? { refreshToken } : undefined, { ...options, skipRefresh: true });
        } catch (error) {
            // Ignore logout errors - we'll clear local state anyway
            this.log('debug', 'Logout API call failed (state will be cleared anyway)', error);
        }

        await this.clearAuthState();
    }

    /**
     * Logout from all devices
     * This revokes all sessions for the current user
     */
    async logoutAll(options?: RequestOptions): Promise<IMessageResponse> {
        const endpoint = this.getEndpoint('logoutAll');
        const response = await this.request<IMessageResponse>('POST', endpoint, undefined, options);

        if (!response.ok) {
            throw this.handleError(response);
        }

        await this.clearAuthState();
        return response.data;
    }

    /**
     * Refresh tokens
     */
    async refresh(dto?: IRefreshRequest, options?: RequestOptions): Promise<ITokenPair | null> {
        // Snapshot the stored refresh token BEFORE we queue/lock, so that once we
        // hold the cross-tab lock we can tell whether another tab already
        // refreshed while we were waiting (header mode only — cookie tokens aren't
        // readable, but serialization alone fixes cookie mode: the 2nd tab's POST
        // carries the already-rotated cookie).
        const usingStoredToken = this.tokenManager.isHeaderMode() && !dto?.refreshToken;
        const tokenBefore = usingStoredToken ? await this.tokenManager.getRefreshToken() : null;

        // Within-tab dedupe (refreshQueue) + cross-tab lock (withRefreshLock): only
        // ONE tab of the same account refreshes at a time. Without the cross-tab
        // lock, two tabs replay the same refresh token and the server's reuse
        // detection revokes the session — logging BOTH out.
        return this.refreshQueue.refresh(async () => this.withRefreshLock(async () => {
            // Another tab may have refreshed while we waited for the lock — reuse
            // its fresh tokens instead of replaying our now-stale one.
            if (usingStoredToken) {
                // From STORAGE, not this tab's in-memory copy: a tab left idle
                // while another one renewed still holds the replaced token, and
                // sending that one makes the server end the session everywhere.
                const current = await this.tokenManager.reloadFromStorage();
                if (current?.refreshToken && current.refreshToken !== tokenBefore) {
                    this.events.emit('tokenRefreshed', current as ITokenPair);
                    return current as ITokenPair;
                }
            }

            const endpoint = this.getEndpoint('refresh');
            let body: IRefreshRequest | undefined = dto;

            // In header mode, include refresh token in body if not provided
            if (this.tokenManager.isHeaderMode() && !dto?.refreshToken) {
                const refreshToken = await this.tokenManager.getRefreshToken();
                if (refreshToken) {
                    body = { refreshToken };
                } else {
                    // No stored refresh token → there is nothing to refresh with, so
                    // the caller is DEFINITIVELY not authenticated (a fresh visitor or
                    // cleared storage). Don't make a doomed request: an older backend
                    // 400s a missing token, which the SDK would treat as INDETERMINATE
                    // (only 401/403 end a session), so the app gets stuck on load
                    // instead of showing login. Throw a definitive 'rejected' error so
                    // verifySession() resolves to { valid: false } → the app shows
                    // login. We do NOT clearAuthState() or emit an 'error' event here
                    // (no logout/error noise for a fresh visitor who was never logged
                    // in); verifySession() clears the session pointer on a rejected
                    // outcome.
                    throw {
                        message: 'No refresh token available',
                        code: 'REFRESH_TOKEN_INVALID',
                        statusCode: 401,
                        kind: 'rejected' as const,
                    } as AuthError;
                }
            }

            const response = await this.request<IAuthResponse>('POST', endpoint, body, { ...options, skipAuthHeader: true, skipRefresh: true });

            if (!response.ok) {
                // THE RULE: a session may only be ended by a DEFINITIVE rejection
                // — the server answered refresh with 401/403. Everything else
                // (synthesised status 0 for a network failure, timeout, 408, 429,
                // all 5xx) is INDETERMINATE: we failed to ask, so we must NOT
                // destroy tokens, must NOT emit logout, and must surface a
                // retryable error the caller can distinguish via `error.kind`.
                if (classifyAuthFailure(response.status) === 'rejected') {
                    // Definitive: end the session locally. Call clearAuthState()
                    // directly — NOT logout(), which would POST /auth/logout: a
                    // pointless round trip against a server that just said the
                    // session is dead (and a doomed one when the failure was a
                    // network error). The refresh queue is left alone: this IS the
                    // running refresh, and the callers waiting on it must get the
                    // rejection thrown below, not a "cancelled" error with no `kind`.
                    await this.clearAuthState(false);
                }
                // On indeterminate: clear nothing, cancel nothing.
                throw this.handleError(response); // carries statusCode + kind
            }

            if (this.tokenManager.isCookieMode()) {
                // Cookies already updated by server
                this.events.emit('tokenRefreshed', null as any);
                return null;
            }
            if (!response.data.accessToken || !response.data.refreshToken) {
                // Server answered 2xx but sent no tokens — we can't complete the
                // refresh, but this is NOT a rejection: keep tokens, let the
                // caller retry.
                throw {
                    message: 'Refresh response missing tokens in header mode',
                    statusCode: 500,
                    kind: 'indeterminate' as const,
                };
            }

            const tokens: ITokenPair = {
                accessToken: response.data.accessToken,
                refreshToken: response.data.refreshToken,
            };

            // Store new tokens
            await this.tokenManager.setTokens(tokens);

            // Get trust token if present in response
            const trustToken = (response.data as any).trustToken;
            if (trustToken) {
                await this.tokenManager.setTrustToken(trustToken);
            }

            // Emit tokensSet event and wait for all listeners (include trust token if present)
            await this.events.emitAsync('tokensSet', {
                ...tokens,
                trustToken: trustToken || undefined,
            });

            // Update session
            const decoded = decodeJwt(tokens.accessToken);
            if (this.session) {
                this.session.accessToken = this.tokenManager.isHeaderMode() ? tokens.accessToken : undefined;
                this.session.refreshToken = this.tokenManager.isHeaderMode() ? tokens.refreshToken : undefined;
                this.session.expiresAt = decoded?.exp ? new Date(decoded.exp * 1000) : undefined;
            }

            // Persist state
            await this.persistState();

            this.isAuthenticated = true;

            // Emit events
            this.events.emit('tokenRefreshed', tokens);
            this.config.onTokenRefreshed?.(tokens);

            return tokens;
        }));
    }

    /**
     * Run a refresh under a cross-tab lock so only ONE tab of the same account
     * refreshes at a time (others wait, then reuse the fresh tokens). Uses the Web
     * Locks API; where it's unavailable (React Native, older browsers, SSR, non-DOM
     * runtimes) there are no sibling tabs to race, so it runs the function directly.
     */
    private async withRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
        const locks: any =
            typeof navigator !== 'undefined' && (navigator as any).locks ? (navigator as any).locks : undefined;
        if (!locks || typeof locks.request !== 'function') {
            return fn();
        }
        return locks.request(`nest-auth-refresh:${this.config.baseUrl}`, fn) as Promise<T>;
    }

    /**
     * Verify session validity (lightweight check)
     * Use this when you only need to check if the session is valid
     */
    async verifySession(options?: RequestOptions): Promise<{ valid: boolean; userId?: string; expiresAt?: string }> {
        const endpoint = this.getEndpoint('verifySession');
        // Verify WITHOUT request()'s auto-refresh so we own the refresh decision
        // and can tell "the server rejected us" apart from "we couldn't ask".
        const verifyOnce = () =>
            this.request<{ valid: boolean; userId?: string; expiresAt?: string }>('GET', endpoint, undefined, {
                ...options,
                skipRefresh: true,
            });

        // Header mode with no token at all: there is no session to check, and
        // that is a definite answer. Asking the server anyway left a first-time
        // visitor in `unknown` whenever it was unreachable, so guest pages drew
        // nothing during an outage. (In cookie mode the tokens are not readable
        // here, so only the server can say.)
        if (this.tokenManager.isHeaderMode() && !options?.skipAuthHeader) {
            const [access, refresh] = await Promise.all([this.tokenManager.getAccessToken(), this.tokenManager.getRefreshToken()]);
            if (!access && !refresh) {
                this.session = null;
                return { valid: false };
            }
        }

        let response = await verifyOnce();

        // Access token rejected (401/403). A session check means "am I still
        // logged in", and an expired access token backed by a live refresh token
        // still is — so attempt ONE refresh, then re-verify. (autoRefresh on and
        // the caller didn't opt out.)
        if (
            !response.ok &&
            classifyAuthFailure(response.status) === 'rejected' &&
            this.config.autoRefresh &&
            !options?.skipRefresh
        ) {
            try {
                await this.refresh(); // resolves on success; throws rejected | indeterminate
                response = await verifyOnce(); // retry with the fresh token
            } catch (err) {
                if ((err as AuthError)?.kind === 'rejected') {
                    // DEFINITIVE (401/403): the refresh token is dead too → the
                    // session is genuinely invalid. refresh() already cleared auth
                    // state on this rejection.
                    this.session = null;
                    await this.persistState();
                    return { valid: false };
                }
                // Everything else — an indeterminate failure, OR any error we
                // cannot positively classify as a rejection (default-preserve):
                // we could not determine the outcome, so DON'T claim the session
                // invalid. Propagate a retryable error; tokens stay untouched.
                // (This also covers a rare throw from refresh()'s post-2xx success
                // path — e.g. a rejected `tokensSet` listener or a storage write —
                // which must never read as "logged out".)
                throw err;
            }
        }

        if (response.ok) {
            this.isAuthenticated = true;
            this.events.emit('sessionVerified', undefined);
            return response.data;
        }

        if (classifyAuthFailure(response.status) === 'rejected') {
            // Definitive 401/403: the server said the session is not valid.
            // (Tokens are left as-is; the session pointer is cleared.)
            this.session = null;
            await this.persistState();
            return { valid: false };
        }

        // INDETERMINATE (network status 0 / timeout / 408 / 429 / 5xx): we could
        // not ask. Returning { valid: false } here would make "couldn't ask"
        // identical to "the server said no" — so THROW a retryable error instead.
        throw this.handleError(response); // carries statusCode + kind: 'indeterminate'
    }

     async getSessionUserData(): Promise<ISessionUserData> {
        const endpoint = this.getEndpoint('me');
        const response = await this.request<ISessionUserData>('GET', endpoint, undefined);
        if (!response.ok) {
            throw this.handleError(response);
        }
        this.noteVerification(response.data?.verification);
        return response.data;
    }

    /**
     * Fetch the backend's PUBLIC client configuration (no auth required): tenant
     * mode, enabled auth methods, registration/MFA options, and whether
     * multi-account is enabled (`multipleAccounts.enabled`). Use it to drive
     * conditional UI — e.g. only show an account switcher when it's enabled.
     */
    async getClientConfig(options?: RequestOptions): Promise<IClientConfig> {
        const endpoint = this.getEndpoint('clientConfig');
        const response = await this.request<IClientConfig>('GET', endpoint, undefined, {
            skipAuthHeader: true,
            ...options,
        });
        if (!response.ok) {
            throw this.handleError(response);
        }
        return response.data;
    }

    /**
     * Switch active tenant (multi-tenant mode)
     */
    async switchTenant(dto: ISwitchTenantRequest, options?: RequestOptions): Promise<IAuthResponse> {
        const endpoint = this.getEndpoint('switchTenant');
        const response = await this.request<IAuthResponse>('POST', endpoint, dto, options);

        if (!response.ok) {
            throw this.handleError(response);
        }

        await this.handleAuthResponse(response.data);

        return response.data;
    }

    // ============================================================================
    // Public API - Password Management
    // ============================================================================

    /**
     * Request password reset
     */
    async forgotPassword(dto: IForgotPasswordRequest, options?: RequestOptions): Promise<IMessageResponse> {
        const endpoint = this.getEndpoint('forgotPassword');
        const response = await this.request<IMessageResponse>('POST', endpoint, dto, { ...options, skipRefresh: true });

        if (!response.ok) {
            throw this.handleError(response);
        }

        return response.data;
    }

    /**
     * Verify forgot-password flow using the emailed/SMS `code` (not the MFA `otp` field).
     */
    async verifyForgotPasswordOtp(dto: IVerifyForgotPasswordOtpRequest, options?: RequestOptions): Promise<IVerifyOtpResponse> {
        const endpoint = this.getEndpoint('verifyForgotPasswordOtp');
        const response = await this.request<IVerifyOtpResponse>('POST', endpoint, dto, { ...options, skipRefresh: true });

        if (!response.ok) {
            throw this.handleError(response);
        }

        return response.data;
    }

    /**
     * Reset password with token (from verifyForgotPasswordOtp)
     */
    async resetPassword(dto: IResetPasswordWithTokenRequest, options?: RequestOptions): Promise<IMessageResponse> {
        const endpoint = this.getEndpoint('resetPassword');
        const response = await this.request<IMessageResponse>('POST', endpoint, dto, { ...options, skipRefresh: true });

        if (!response.ok) {
            throw this.handleError(response);
        }

        return response.data;
    }

    /**
     * Change password (authenticated)
     */
    async changePassword(dto: IChangePasswordRequest, options?: RequestOptions): Promise<IMessageResponse> {
        const endpoint = this.getEndpoint('changePassword');
        const response = await this.request<IMessageResponse>('POST', endpoint, dto, options);

        if (!response.ok) {
            throw this.handleError(response);
        }

        return response.data;
    }

    // ============================================================================
    // Public API - Email Verification
    // ============================================================================


    /**
     * Request a new email verification code. Signed in, or without a session
     * by passing the `verificationToken` from signup (`autoLoginAfterSignup: false`)
     * or from your server's `VerificationService.issueVerificationToken()`.
     */
    async sendEmailVerification(dto: ISendEmailVerificationRequest = {}, options?: RequestOptions): Promise<IMessageResponse> {
        const endpoint = this.getEndpoint('sendEmailVerification');
        const response = await this.request<IMessageResponse>('POST', endpoint, dto, { ...options, skipRefresh: true });

        if (!response.ok) {
            throw this.handleError(response);
        }

        return response.data;
    }

    /**
     * Request a phone verification SMS. Signed in, or with `verificationToken` (see {@link sendEmailVerification}).
     */
    async sendPhoneVerification(dto: ISendPhoneVerificationRequest = {}, options?: RequestOptions): Promise<IMessageResponse> {
        const endpoint = this.getEndpoint('sendPhoneVerification');
        const response = await this.request<IMessageResponse>('POST', endpoint, dto, { ...options, skipRefresh: true });

        if (!response.ok) {
            throw this.handleError(response);
        }

        return response.data;
    }

    /**
     * Verify email address
     */
    async verifyEmail(dto: IVerifyEmailRequest, options?: RequestOptions): Promise<IMessageResponse> {
        const endpoint = this.getEndpoint('verifyEmail');
        const response = await this.request<IMessageResponse>('POST', endpoint, dto, { ...options, skipRefresh: true });

        if (!response.ok) {
            throw this.handleError(response);
        }

        // Update user verification status
        this.events.emit('refreshSessionData', undefined);

        return response.data;
    }

    /**
     * Verify phone number with the SMS `code` (not the MFA `otp` field).
     */
    async verifyPhone(dto: IVerifyPhoneRequest, options?: RequestOptions): Promise<IMessageResponse> {
        const endpoint = this.getEndpoint('verifyPhone');
        const response = await this.request<IMessageResponse>('POST', endpoint, dto, { ...options, skipRefresh: true });

        if (!response.ok) {
            throw this.handleError(response);
        }
        this.events.emit('refreshSessionData', undefined);
        return response.data;
    }

    // ============================================================================
    // Public API - 2FA
    // ============================================================================

    /**
     * Send 2FA code
     */
    async send2fa(method: 'email' | 'phone' = 'email', options?: RequestOptions): Promise<IMessageResponse> {
        const endpoint = this.getEndpoint('send2fa');
        const response = await this.request<IMessageResponse>('POST', endpoint, { method }, { ...options, skipRefresh: true });

        if (!response.ok) {
            throw this.handleError(response);
        }

        return response.data;
    }

    /**
     * Verify 2FA code
     */
    async verify2fa(dto: IVerify2faRequest, options?: RequestOptions): Promise<IVerify2faResponse> {
        const endpoint = this.getEndpoint('verify2fa');
        const response = await this.request<IVerify2faResponse>('POST', endpoint, dto, { ...options, skipRefresh: true });

        if (!response.ok) {
            throw this.handleError(response);
        }
        // Cast to IAuthResponse to handle user data properly
        await this.handleAuthResponse(response.data as IAuthResponse);

        return response.data;
    }

    /**
     * Complete a sign-in by redeeming a single-use MFA recovery (backup) code.
     * Unlike {@link resetMfa}, this does NOT delete your factors — the code acts
     * as a backup authenticator: MFA stays enabled and you're signed in. Call it
     * from the challenge stage (`isRequiresMfa`) exactly like {@link verify2fa}.
     */
    async verifyRecoveryCode(dto: IVerifyRecoveryCodeRequest, options?: RequestOptions): Promise<IVerify2faResponse> {
        const endpoint = this.getEndpoint('verifyRecoveryCode');
        const response = await this.request<IVerify2faResponse>('POST', endpoint, dto, { ...options, skipRefresh: true });

        if (!response.ok) {
            throw this.handleError(response);
        }
        await this.handleAuthResponse(response.data as IAuthResponse);

        return response.data;
    }

    /**
     * Setup TOTP device - generates secret and QR code
     */
    async setupTotp(body?: ISetupTotpRequest, options?: RequestOptions): Promise<ITotpSetupResponse> {
        const endpoint = this.getEndpoint('setupTotp');
        const response = await this.request<ITotpSetupResponse>('POST', endpoint, body, options);

        if (!response.ok) {
            throw this.handleError(response);
        }

        return response.data;
    }

    /**
     * Verify TOTP setup - verifies the OTP code and marks device as verified
     */
    async verifyTotpSetup(dto: IVerifyTotpSetupRequest, options?: RequestOptions): Promise<IMessageResponse> {
        const endpoint = this.getEndpoint('verifyTotpSetup');
        const response = await this.request<IMessageResponse>('POST', endpoint, dto, options);

        if (!response.ok) {
            throw this.handleError(response);
        }

        return response.data;
    }

    /**
     * Get MFA status for current user
     */
    async getMfaStatus(options?: RequestOptions): Promise<IMfaStatusResponse> {
        const endpoint = this.getEndpoint('getMfaStatus');
        const response = await this.request<IMfaStatusResponse>('GET', endpoint, undefined, options);

        if (!response.ok) {
            throw this.handleError(response);
        }

        return response.data;
    }

    /**
     * List all TOTP devices for current user
     */
    async listTotpDevices(options?: RequestOptions): Promise<IMfaDevice[]> {
        const endpoint = this.getEndpoint('listTotpDevices');
        const response = await this.request<IMfaDevice[]>('GET', endpoint, undefined, options);

        if (!response.ok) {
            throw this.handleError(response);
        }

        return response.data;
    }

    /**
     * Remove a TOTP device
     */
    async removeTotpDevice(deviceId: string, options?: RequestOptions): Promise<IMessageResponse> {
        const endpoint = `${this.getEndpoint('removeTotpDevice')}/${deviceId}`;
        const response = await this.request<IMessageResponse>('DELETE', endpoint, undefined, options);

        if (!response.ok) {
            throw this.handleError(response);
        }

        return response.data;
    }

    /**
     * Toggle MFA on/off for current user
     */
    async toggleMfa(dto: IToggleMfaRequest, options?: RequestOptions): Promise<IMessageResponse> {
        const endpoint = this.getEndpoint('toggleMfa');
        const response = await this.request<IMessageResponse>('POST', endpoint, dto, options);

        if (!response.ok) {
            throw this.handleError(response);
        }

        return response.data;
    }

    /**
     * Generate a fresh SET of MFA recovery (backup) codes (shown once).
     * Returns `{ codes, code }` — prefer `codes`; `code` (= codes[0]) is kept for
     * backward compatibility. Regenerating replaces any outstanding set.
     */
    async generateRecoveryCode(options?: RequestOptions): Promise<IGenerateRecoveryCodesResponse> {
        const endpoint = this.getEndpoint('generateRecoveryCode');
        const response = await this.request<IGenerateRecoveryCodesResponse>('POST', endpoint, undefined, options);

        if (!response.ok) {
            throw this.handleError(response);
        }

        return response.data;
    }

    /**
     * Reset MFA using recovery code
     * This will delete all MFA secrets and the recovery code after verification
     */
    async resetMfa(code: string, options?: RequestOptions): Promise<IMessageResponse> {
        const endpoint = this.getEndpoint('resetMfa');
        const response = await this.request<IMessageResponse>('POST', endpoint, { code }, options);

        if (!response.ok) {
            throw this.handleError(response);
        }

        return response.data;
    }

    // ============================================================================
    // Public API - Token Mode
    // ============================================================================

    /**
     * Set token mode
     */
    setMode(mode: 'header' | 'cookie'): void {
        if (this.config.accessTokenType !== null && this.config.accessTokenType !== mode) {
            this.log('warn', `Cannot change mode from '${this.config.accessTokenType}' to '${mode}' when accessTokenType is explicitly set`);
            return;
        }
        this.tokenManager.setMode(mode);
    }

    /**
     * Get current token mode
     */
    getMode(): 'header' | 'cookie' {
        return this.tokenManager.getMode();
    }

    // ============================================================================
    // Public API - Multi-tenant
    // ============================================================================

    /**
     * Set tenant ID
     */
    setTenantId(id: string): void {
        this.tenantId = id;
        if (this.session) {
            this.session = { ...this.session, tenantId: id };
            this.persistState().catch((error) => this.log('warn', 'Failed to persist tenant change', error))
        }
    }

    /**
     * Get tenant ID
     */
    getTenantId(): string | undefined {
        return this.getTenantIdValue();
    }

    // ============================================================================
    // Public API - State
    // ============================================================================


    /**
     * Get the current session
     */
    getSession(): ClientSession | null {
        return this.session;
    }

    /**
     * Check if user is authenticated
     */
    getIsAuthenticated(): boolean {
        return this.isAuthenticated;
    }

    /**
     * Get the access token (only in header mode)
     */
    async getAccessToken(): Promise<string | null> {
        return this.tokenManager.getAccessToken();
    }

    // ============================================================================
    // Public API - Events
    // ============================================================================

    /**
     * Subscribe to token refresh events
     */
    onTokenRefreshed(callback: (tokens: ITokenPair | null) => void): () => void {
        return this.events.on('tokenRefreshed', callback);
    }
    /**
     * Subscribe to logout events
     */
    onLogout(callback: () => void): () => void {
        return this.events.on('logout', callback);
    }

    /**
     * Subscribe to error events
     */
    onError(callback: (error: AuthError) => void): () => void {
        return this.events.on('error', callback);
    }

    /**
     * Subscribe to token set events (fires when tokens are stored)
     * Callback can be async and will be awaited
     */
    onTokensSet(callback: (tokens: ITokenPair & { trustToken?: string }) => void | Promise<void>): () => void {
        return this.events.on('tokensSet', callback);
    }

    /**
     * Subscribe to token removed events (fires when tokens are cleared)
     * Callback can be async and will be awaited
     */
    onTokensRemoved(callback: () => void | Promise<void>): () => void {
        return this.events.on('tokensRemoved', callback);
    }

    /**
     * Subscribe to session verified events (fires when session is verified)
     */
    onSessionVerified(callback: () => void): () => void {
        return this.events.on('sessionVerified', callback);
    }

    /**
     * Subscribe to refresh session data events (fires when session data is refreshed)
     */
    onRefreshSessionData(callback: () => void): () => void {
        return this.events.on('refreshSessionData', callback);
    }

    /**
     * Subscribe to "verification required" (the server's `registration.verification`
     * policy isn't met): fired from login, signup, select-tenant, `getSessionUserData()`
     * and any request blocked with `403 EMAIL_NOT_VERIFIED` / `VERIFICATION_REQUIRED`.
     */
    onVerificationRequired(callback: (state: IVerificationState) => void): () => void {
        return this.events.on('verificationRequired', callback);
    }

    // ============================================================================
    // T-167b — public auth-header APIs for consumer HTTP clients
    //
    // These are the SUPPORTED public surface for wiring up your own axios/fetch
    // instance to share auth state with this AuthClient. They replace the old
    // `onTokensSet` patch pattern documented in .tasks/client-sdk-token-handling.md.
    //
    // Use `getAuthHeadersSync()` from inside an axios.interceptors.request
    // callback (sync); use `getAuthHeaders()` if you can be async (e.g. fetch wrapper).
    // ============================================================================

    /**
     * Get the headers to attach to outgoing requests so they share auth state
     * with this AuthClient. Async — consults storage on mirror miss (the rare
     * case where this client instance was just created and warm-up isn't done).
     *
     * Returns an object suitable for spreading into request headers:
     *   - `Authorization: 'Bearer ...'` — only in header mode, only if logged in
     *   - `x-access-token-type: 'header' | 'cookie'` — always
     *   - `<trustDeviceHeaderName>: '...'` — only in header mode if a trust token is set
     *
     * @example
     * ```ts
     * // Custom fetch wrapper
     * const headers = await authClient.getAuthHeaders();
     * await fetch('/my-api', { headers });
     * ```
     */
    async getAuthHeaders(opts?: GetAuthHeadersOptions): Promise<Record<string, string>> {
        const headers: Record<string, string> = {};

        const mode = this.tokenManager.getMode();
        if (mode && opts?.includeAccessTokenTypeHeader !== false) {
            headers['x-access-token-type'] = mode;
        }

        if (this.tokenManager.isHeaderMode() && opts?.skipAuthHeader !== true) {
            const authHeader = await this.tokenManager.getAuthorizationHeader();
            if (authHeader) {
                const headerName = opts?.authHeaderName ?? 'Authorization';
                headers[headerName] = authHeader;
            }
        }

        if (this.tokenManager.isHeaderMode() && opts?.includeTrustToken !== false) {
            const trust = await this.tokenManager.getTrustToken();
            if (trust) {
                const name = opts?.trustHeaderName ?? this.config.trustDeviceHeaderName ?? 'nest_auth_device_trust';
                headers[name] = trust;
            }
        }

        return headers;
    }

    /**
     * Sync version of `getAuthHeaders` — reads only the in-memory mirror
     * (populated by `setTokens` / `setTrustToken`, or by `await ready()` after
     * construction). Use this in synchronous axios request interceptors.
     *
     * Returns the same shape as `getAuthHeaders`. If the mirror is empty
     * (no login yet, or warm-up still pending), the `Authorization` and trust
     * headers are simply omitted — the request goes out unauthenticated,
     * which is the right thing for a not-yet-logged-in user.
     */
    getAuthHeadersSync(opts?: GetAuthHeadersOptions): Record<string, string> {
        const headers: Record<string, string> = {};

        const mode = this.tokenManager.getMode();
        if (mode && opts?.includeAccessTokenTypeHeader !== false) {
            headers['x-access-token-type'] = mode;
        }

        if (this.tokenManager.isHeaderMode() && opts?.skipAuthHeader !== true) {
            const authHeader = this.tokenManager.getAuthorizationHeaderSync();
            if (authHeader) {
                const headerName = opts?.authHeaderName ?? 'Authorization';
                headers[headerName] = authHeader;
            }
        }

        if (this.tokenManager.isHeaderMode() && opts?.includeTrustToken !== false) {
            const trust = this.tokenManager.getTrustTokenSync();
            if (trust) {
                const name = opts?.trustHeaderName ?? this.config.trustDeviceHeaderName ?? 'nest_auth_device_trust';
                headers[name] = trust;
            }
        }

        return headers;
    }

    /**
     * Whether outgoing requests to the consumer's own backend should set
     * `credentials: 'include'` (cookie mode) or not.
     *
     * Mirrors what this AuthClient does for its own requests. Helpful when
     * the consumer is wiring up a fetch wrapper / axios instance.
     */
    shouldSendCookies(): boolean {
        return this.tokenManager.isCookieMode();
    }

    /**
     * Wait for the TokenManager's initial async warm-up to complete.
     * Call this once at app boot if you plan to rely on `getAuthHeadersSync()`
     * immediately on first render (rare; useful for SSR-without-storage scenarios).
     */
    async ready(): Promise<void> {
        await this.tokenManager.ready();
    }

    // ============================================================================
    // T-167c — HTTP-client attach helpers
    //
    // One-line replacements for the legacy `onTokensSet` patch pattern.
    // See .tasks/client-sdk-token-handling.md for the design rationale.
    // ============================================================================

    /**
     * Wire an axios-like instance to share auth state with this AuthClient.
     * Returns an unsubscribe function — call it on logout/unmount to detach.
     *
     * @example
     * ```ts
     * import axios from 'axios';
     * const api = axios.create({ baseURL: '/api' });
     * const unsubscribe = authClient.attachToAxios(api, { retryOn401: true });
     * ```
     *
     * See [`http-attach.ts`](./http-attach.ts) for full options.
     */
    attachToAxios(instance: AxiosLikeInstance, opts?: AttachOptions): () => void {
        return attachToAxios(this, instance, opts);
    }

    /**
     * Wrap a fetch function so every call automatically attaches auth headers
     * and retries once on 401 after refresh.
     *
     * @example
     * ```ts
     * const myFetch = authClient.attachToFetch(); // wraps globalThis.fetch
     * const res = await myFetch('/api/data');
     * ```
     */
    attachToFetch(baseFetch?: typeof globalThis.fetch, opts?: AttachOptions): typeof globalThis.fetch {
        return attachToFetch(this, baseFetch ?? globalThis.fetch, opts);
    }

    // ============================================================================
    // T-167d — observable token state
    //
    // For consumers outside React (web workers, service workers, analytics, native
    // bridges) that need to react to auth state changes. Wraps the existing event
    // emitter into a clean state-store API.
    // ============================================================================

    /**
     * Get a snapshot of the current token state. Synchronous; reads only the
     * in-memory mirror via the TokenManager.
     */
    getTokenState(): TokenState {
        const accessToken = this.tokenManager.getAccessTokenSync();
        const decoded = accessToken ? decodeJwt(accessToken) : null;
        return {
            accessToken,
            mode: this.tokenManager.getMode(),
            isAuthenticated: this.isAuthenticated,
            expiresAt: decoded?.exp ? new Date(decoded.exp * 1000) : null,
            userId: accessToken ? getUserIdFromToken(accessToken) : null,
        };
    }

    /**
     * Subscribe to token-state changes. Fires whenever tokens are set, refreshed,
     * or cleared. Subscriber receives the latest `TokenState`.
     *
     * Returns an unsubscribe function for cleanup.
     *
     * @example
     * ```ts
     * const unsub = authClient.subscribeTokenState((state) => {
     *   console.log('Token state changed:', state);
     * });
     * // later:
     * unsub();
     * ```
     */
    subscribeTokenState(listener: (state: TokenState) => void): () => void {
        // Multiplex over the three relevant events
        const unsubSet = this.events.on('tokensSet', () => listener(this.getTokenState()));
        const unsubRefreshed = this.events.on('tokenRefreshed', () => listener(this.getTokenState()));
        const unsubRemoved = this.events.on('tokensRemoved', () => listener(this.getTokenState()));
        return () => {
            unsubSet();
            unsubRefreshed();
            unsubRemoved();
        };
    }
}
