# @ackplus/nest-auth-react

## 2.23.0

### Minor Changes

- b09112b: A person's own sessions: `GET /auth/sessions`, `DELETE /auth/sessions/:id`, `POST /auth/sessions/revoke-others`, with `listSessions()` / `revokeSession()` / `revokeOtherSessions()` on the JS and Flutter clients. `registration.requireInvitation: true` is now enforced on every self-service way to make an account (`403 INVITATION_REQUIRED`), and a first social sign-in respects `registration.enabled: false`.
- c0d4fb0: Security review before 2.23.0. Fixed: a passwordless code never expired and had no wrong-try limit; Google access-token and GitHub sign-in accepted a token issued to another app (`github.tokenCheckUrl` added); `mfa.required` was not enforced by the guard; with the Redis store a session could drop out of its owner's index and escape "sign out everywhere"; a switched-off role still gave its permissions; a pinned API key outlived its owner's membership; authenticator codes could be guessed without limit; `change-password` was open before the MFA code; an MFA-pending session read as signed in on optional-auth routes. Client fixes are listed in the changelog. Some answers change: see the 2.23.0 upgrade notes.

### Patch Changes

- Updated dependencies [b09112b]
- Updated dependencies [c0d4fb0]
  - @ackplus/nest-auth-client@2.23.0

## 2.22.0

### Minor Changes

- 0c57058: Fixes from issues #37–#52. Client: two tabs no longer sign each other out (a tab re-reads storage before renewing); `attachToAxios` keeps `AxiosHeaders`; `logout` sends the refresh token; `verifySession()` makes no request without a stored token. Backend: platform login in ISOLATED mode finds the platform account; `deleteUser(id, manager)` no longer hangs; `updateEmail(null)` / `updatePhone(null)` clear the column; the session that turns MFA on stays signed in; `/auth/me` is exempt from `mustChangePassword.enforce`; sessions store the real User-Agent; `logout` ends the session from the refresh token and answers `sessionEnded`; rate limiting counts signed-in requests per user and keeps a class-instance store. React: a token renewal no longer unmounts guarded pages; guards take `unknownFallback`. Added: `authorization.plainForbiddenMessage`, `NestAuthUser.passwordChangedAt` (one new nullable column), `@RateLimit(bucket, { key })`, `AccountManager.getAccountClient()`.

### Patch Changes

- Updated dependencies [0c57058]
  - @ackplus/nest-auth-client@2.22.0

## 2.21.0

### Minor Changes

- 771de17: Invite records (#33), opt-in with `invite.enabled`: each invite is a row (`nest_auth_invites`) with a one-time key (link token or short typed code, only its hash stored), `expiresIn`, `maxAttempts`, list / resend / revoke routes, `roleIds` (permission `users.invite.roles`), and acceptance through `POST /auth/invite/check` + `POST /auth/invite/accept`, with or without a password (`acceptWith`), which signs the member in. `createUserOnAccept` creates the account only on acceptance. Clients: `checkInvite` / `acceptInvite` (JS, React, Flutter) and the admin calls on the JS client. Without `invite.enabled` nothing changes.
- e2cc959: Passkey (WebAuthn) sign-in (#32), opt-in with `passkey.enabled` (needs the optional `@simplewebauthn/server` v13 and two new tables): register / sign-in / list / rename / remove routes, sign-in without an identifier, single-use stored challenges, origin / relying-party / signature / counter checks, MFA satisfied when the device verified the user, sessions ended when their passkey is removed, the last sign-in method protected, and `invite.acceptWith: 'passkey'`. Clients: `client.passkey.*`, React `usePasskey()`, Flutter `passkey…` methods. `change-password` on an account without a password now answers `PASSWORD_NOT_SET`.

### Patch Changes

- Updated dependencies [771de17]
- Updated dependencies [e2cc959]
  - @ackplus/nest-auth-client@2.21.0

## 2.20.0

### Minor Changes

- 8ffbc09: Contact verification (#26–#30): `registration.verification` policy (`none` / `email` / `phone` / `any` / `all`, `appliesFrom`, `sendOnSignup`); one `verification` state on login, signup, select-tenant, `/auth/me`, the 403 and client-config; verification without a session through a short-lived `verificationToken`; `mfa.requireVerifiedContactForEnrollment` also guards turning MFA on. Clients: `onVerificationRequired`, React / React Native `useVerification` + `<RequireVerification>`, Flutter `VerificationState`. Security fixes: changing an email / phone clears its verified flag; verification and MFA codes are bound to the contact they were sent to.
- 2a52243: `tenant.discoverOnLogin` follow-ups (#18–#24), all opt-in: `reportInactive` (ACCOUNT_INACTIVE / TENANT_INACTIVE / MEMBERSHIP_INACTIVE after a proven sign-in), `resolveGuard` (server-chosen guard, GUARD_MISMATCH), `describeTenants` (metadata on each tenant option), `matchSocialByEmail` (first social sign-in by verified email, links, never creates), `passwordReset` (forgot password without the tenant, one code, reset token per tenant). `TENANT_DISCOVERY_CAPPED` event and `LoginTenantDiscoveryService.countLoginTenants()`. Flutter: "remember this device" now works (trust token stored and sent), `forgotPassword(tenantId)`, `LoginTenantOption.metadata`.

### Patch Changes

- Updated dependencies [8ffbc09]
- Updated dependencies [2a52243]
  - @ackplus/nest-auth-client@2.20.0

## 2.19.0

### Minor Changes

- 34512de: ISOLATED mode: sign in without naming the tenant (`tenant.discoverOnLogin`, opt-in), for email/phone + password and for social providers by provider account id. `POST /auth/login/select-tenant`, client/React/Flutter `selectLoginTenant`. Fixes: an unknown email no longer answers faster than a wrong password (timing enumeration); a social login to one tenant no longer resolves another tenant's account for the same provider account.
- 34512de: The client packages load in plain Node.js (#16): relative imports in `dist` end in `.js`, and `@ackplus/nest-auth-client` ships a CommonJS build for `require()`. React keeps its per-file `"use client"` directives.

### Patch Changes

- Updated dependencies [34512de]
- Updated dependencies [34512de]
  - @ackplus/nest-auth-client@2.19.0

## 2.18.0

### Patch Changes

- @ackplus/nest-auth-client@2.18.0

## 2.16.0

### Patch Changes

- @ackplus/nest-auth-client@2.16.0

## 2.15.0

### Patch Changes

- 2faf2cb: Fixes for issues #8, #9, #10 and #11.
  - **`AuthProvider` no longer shows the previous account after a `client` change (#8).** Switching accounts by swapping the `client` prop now clears `sessionData` and `session` and resets `status` to `'loading'` synchronously, so no render shows the old account's permissions. Late results from the old client (a slow `/auth/me`, a token refresh) are dropped. If the new account can't be verified during an outage, the provider fails closed to `'unknown'` with no permissions instead of keeping the old account's `'authenticated'`.
  - **`IAccountSwitcher` declares `createPendingClient?()` and `discardPendingClient?(client)` (#9),** so the add-account flow type-checks through `useAccountSwitcher().manager` without a cast. Both are optional because `CookieAccountManager` doesn't implement them.
  - **New `adminConsole.allowPlatformUserManagement` (default `true`) (#10).** Set it to `false` to keep platform (super-admin) users out of the bundled console: creating a platform user, granting or revoking platform access and setting platform roles answer `403 PLATFORM_USER_MANAGEMENT_DISABLED`, and existing platform users are read-only there (editing, deleting or removing their MFA device is refused). The console hides those controls; tenant users, sessions and roles stay manageable.
  - **App-defined rate-limit buckets (#11).** `security.rateLimit.buckets` accepts any name (with `windowMs` and `max`), and `@RateLimit` accepts those names, each with its own counter. A `@RateLimit` naming a bucket that is neither built-in nor configured now fails at boot. Previously such a name left the route unthrottled without an error. Built-in bucket overrides may now be partial (for example `{ max: 10 }` keeps the default window).

- Updated dependencies [2faf2cb]
  - @ackplus/nest-auth-client@2.15.0

## 2.14.1

### Patch Changes

- Updated dependencies [6365a54]
  - @ackplus/nest-auth-client@2.14.1

## 2.14.0

### Patch Changes

- @ackplus/nest-auth-client@2.14.0

## 2.13.1

### Patch Changes

- @ackplus/nest-auth-client@2.13.1

## 2.13.0

### Patch Changes

- @ackplus/nest-auth-client@2.13.0

## 2.12.0

### Patch Changes

- @ackplus/nest-auth-client@2.12.0

## 2.11.1

### Patch Changes

- @ackplus/nest-auth-client@2.11.1

## 2.11.0

### Patch Changes

- @ackplus/nest-auth-client@2.11.0

## 2.10.4

### Patch Changes

- @ackplus/nest-auth-client@2.10.4

## 2.10.3

### Patch Changes

- @ackplus/nest-auth-client@2.10.3

## 2.10.2

### Patch Changes

- Updated dependencies
  - @ackplus/nest-auth-client@2.10.2

## 2.10.1

### Patch Changes

- No SDK changes — lockstep bump for the refresh-token-401 fix (see `@ackplus/nest-auth@2.10.1`).
  - @ackplus/nest-auth-client@2.10.1
  - @ackplus/nest-auth-contracts@2.10.1

## 2.10.0

### Minor Changes

- **Added `verifyRecoveryCode(dto)`** to the provider / `useNestAuth()` — redeem an
  MFA recovery (backup) code to complete a sign-in (MFA stays enabled). Wraps the
  new client method; loads session data on success.
  - @ackplus/nest-auth-client@2.10.0
  - @ackplus/nest-auth-contracts@2.10.0

## 2.9.2

### Patch Changes

- No SDK changes — lockstep version bump for the backend MFA config fix (see `@ackplus/nest-auth@2.9.2`).
  - @ackplus/nest-auth-client@2.9.2
  - @ackplus/nest-auth-contracts@2.9.2

## 2.9.1

### Patch Changes

- No SDK changes — lockstep version bump for the backend MFA hardening patch (see `@ackplus/nest-auth@2.9.1`).
  - @ackplus/nest-auth-client@2.9.1
  - @ackplus/nest-auth-contracts@2.9.1

## 2.9.0

### Minor Changes

- **Fixed — `AuthProvider` no longer redirects to login during a server outage.**
  The mount-time session check called `onUnauthenticated()` (the callback apps
  use to redirect to login) whenever `verifySession()` failed — including on a
  network failure or a `5xx`. Now `onUnauthenticated()` fires **only on a
  definitive rejection** (the server answered 401/403). On an indeterminate
  failure the provider keeps the user where they are, surfaces the error via its
  `error` state, and never redirects.
- **Added** `AuthStatus` value **`'unknown'`** — a session check that couldn't be
  completed (server unreachable) resolves the initial `'loading'` to `'unknown'`
  rather than `'unauthenticated'`. Treat `'unknown'` as "we don't know yet", not
  as logged-out. (Requires `@ackplus/nest-auth-client@2.9.0`; `verifySession()`
  now throws on indeterminate failures.)
- **Fixed — the guards now honour `'unknown'`.** `AuthGuard`, `GuestGuard`,
  `RequireRole`, and `RequirePermission` fire their `onUnauthenticated` /
  `onAuthenticated` / `onAccessDenied` callbacks **only on a definitive state**.
  During a server outage (`'unknown'`) they render the loading fallback and never
  redirect, flash the login page, or deny access. `useAuthStatus()` gains
  `isUnknown`.
- **Fixed — Next.js SSR (helpers + hydration) no longer treats a backend outage as
  logged-out.** `getServerAuth` distinguishes an indeterminate verify failure (5xx /
  timeout / network) from a definitive 401/403, exposing `indeterminate` / `statusCode`
  on `ServerAuthState`. `withAuth` returns a retryable **503** (with `Retry-After`)
  instead of `401` when the check couldn't be completed. `createInitialState` carries
  the `indeterminate` flag through, and **`NextAuthProvider` hydrates an outage as
  `'unknown'` (not `'unauthenticated'`)** — so a page rendered during a backend blip no
  longer hydrates a valid session into a login redirect. Exported `resolveInitialStatus`
  is the pure status mapping. A genuine 401/403 still hydrates as `'unauthenticated'`.
  - @ackplus/nest-auth-client@2.9.0
  - @ackplus/nest-auth-contracts@2.9.0

## 2.8.0

### Patch Changes

- 2.8.0 security-hardening release (see `@ackplus/nest-auth`).
- Updated dependencies
  - @ackplus/nest-auth-client@2.8.0

## 2.7.6

### Patch Changes

- Updated dependencies
  - @ackplus/nest-auth-client@2.7.6

## 2.7.5

### Patch Changes

- Updated dependencies
  - @ackplus/nest-auth-client@2.7.5

## 2.7.4

### Patch Changes

- Updated dependencies
  - @ackplus/nest-auth-client@2.7.4

## 2.7.3

### Patch Changes

- fix(react): make AuthContext & AccountSwitcherContext duplication-safe singletons

  When `@ackplus/nest-auth-react` ends up installed twice — common in pnpm / monorepos when a peer-React version split double-installs it — each copy called `createContext()` and got its OWN context object. `<AuthProvider>` from one copy populated one context while hooks imported from the other copy read a different, still-default context: `isLoading` stayed `true` forever, so `AuthGuard`, `RequirePermission` / `RequireRole`, and the `withRequirePermission` / `withRequireRole` HOCs silently rendered a blank page for authenticated users, with no error.
  - `AuthContext` and `AccountSwitcherContext` are now cross-realm singletons pinned on `globalThis` via `Symbol.for(...)`, so every duplicate copy of the package shares ONE context object. (Safe because React itself is a single instance via `peerDependency`; only the context _identity_ broke under duplication.)
  - Guards no longer fail completely silently while "loading": when a guard renders nothing purely because auth is still loading and no loading UI was supplied, a one-time dev-only `console.warn` now points at a duplicate install as the likely cause. Production builds stay silent.
  - Added a regression test asserting the contexts stay referentially identical (`===`) across a duplicate module resolution.

  No API changes — a drop-in fix. The real remedy for a duplicate install is still to dedupe `@ackplus/nest-auth-react` to a single copy; this makes the app work even when you can't.

- Updated dependencies
  - @ackplus/nest-auth-client@2.7.3

## 2.7.2

### Patch Changes

- fix(client/react): reap orphaned per-account token namespaces + add reset() / discardPendingClient()

  `AccountManager` (header mode) could strand per-account token namespaces in storage (`<prefix>a_<uuid>_access_token` / `_refresh_token` / `_session`) forever: `removeAccount` can only target namespaces still in the index, so any namespace written but not (or no longer) indexed — an interrupted add-account, an abandoned MFA/OTP pending client, or an index/storage desync — leaked. Now:
  - **Automatic orphan GC** on `ready()` drops any `<prefix>a_<uuid>_*` namespace the account index no longer references, so the leak self-heals on the next boot. Needs a persistent storage adapter that exposes the new optional `StorageAdapter.keys()` (the built-in local/session/memory adapters implement it). Opt out with `reapOrphanStorageOnReady: false`. A corrupt/unparseable index never triggers destructive reaping.
  - **`reset()`** — remove every account, revoke each session server-side (best-effort), and wipe all per-account storage (added to `AccountManager`, `CookieAccountManager`, the `IAccountSwitcher` interface, and the React `useAccountSwitcher()`). Lets an app implement "a plain sign-in starts a fresh single-account session" without reverse-engineering storage keys.
  - **`discardPendingClient(client)`** — clear an abandoned `createPendingClient()` / `AccountMfaRequiredError` pending client so its tokens don't linger.

  Note: the exported `IAccountSwitcher` interface gained `reset()` — custom in-house implementers (not users of the shipped managers) must add it.

- Updated dependencies
  - @ackplus/nest-auth-client@2.7.2

## 2.7.1

### Patch Changes

- Updated dependencies
  - @ackplus/nest-auth-client@2.7.1

## 2.7.0

### Minor Changes

- feat: platform-user listing + passwordless login completion
  - **List platform users without scanning every tenant.** `UserService` gains
    `getPlatformUsers(options?)`, `getPlatformUsersAndCount(options?)`, and
    `getPlatformUsersByRole(roleName, guard?)` — the list analog of
    `getPlatformUserByEmail`. They scope to the `NestAuthPlatformAccess` marker
    (caller `where`/`relations`/`skip`/`take`/`order` are honored), so an admin
    "Platform Users" screen no longer has to fetch all users and filter client-side.
  - **Complete a passwordless sign-in from the client.** `AuthClient.passwordlessLogin(dto)`
    and the React `useNestAuth().passwordlessLogin(dto)` exchange the emailed/texted
    code for a session (the completion step for `passwordlessSend`), returning a
    normal auth response. New `IPasswordlessLoginRequest` type (`{ identifier, code,
channel?, tenantId?, rememberMe? }`); `channel` defaults to trying both email and
    SMS. Wraps `POST /auth/login` with the existing passwordless provider — no backend
    change.

  Both additions are backward-compatible (new methods/types only). React Native
  consumers get `passwordlessLogin` for free via the shared `AuthClient`.

### Patch Changes

- Updated dependencies
  - @ackplus/nest-auth-client@2.7.0

## 2.6.0

### Minor Changes

- feat(client/react): multi-account switcher DX — provider-aware attach, account naming, MFA-on-add, add-account guard

  Closes four gaps building an instant account switcher on `AccountManager` / `AccountSwitcherProvider`:
  - **Attach to the manager, not one client.** `attachToAxios` / `attachToFetch` now accept any `AuthHeaderProvider` — including `AccountManager` / `CookieAccountManager` — and the managers expose instance `attachToAxios()` / `attachToFetch()`. A single shared axios/fetch follows the ACTIVE account automatically, with no re-attach on switch (headers are read fresh per request).
  - **Name accounts in the switcher.** `AccountSnapshot` gains `tenantName`; `addAccount(dto, { meta })` and `commitAccount(client, meta)` accept `AccountMeta` (`{ label?, tenantName? }`), and a new `setAccountMeta(accountId, meta)` stamps it after the app resolves the name — so a same-email owner's properties are distinguishable. A meta-less re-login no longer wipes a previously-set name; the React store re-renders on `tenantName` changes.
  - **Complete MFA when adding an account.** React `useAccountSwitcher()` gains `completeMfa(error, verifyDto, options?)` to finish an `addAccount` that threw `AccountMfaRequiredError` (verify2fa + commit); `commitAccount` is now on `IAccountSwitcher`, and cookie mode surfaces `AccountMfaRequiredError` too (mode parity).
  - **Add an account while authenticated.** `GuestGuard` gains `allowWhenAddingAccount`, and a new `<AddAccountGuard>` renders the login form for a Gmail-style "add another account" flow instead of redirecting the already-signed-in user away.

  All additions are backward-compatible (new optional params, new methods, new component, a widened `attachTo*` parameter type). Note: the exported `IAccountSwitcher` interface gained members — custom in-house implementers (not users of the shipped managers) must add them.

### Patch Changes

- Updated dependencies
  - @ackplus/nest-auth-client@2.6.0

## 2.5.2

### Patch Changes

- @ackplus/nest-auth-client@2.5.2
