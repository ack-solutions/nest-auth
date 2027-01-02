# @ackplus/nest-auth-contracts

## 2.23.0

### Minor Changes

- b09112b: A person's own sessions: `GET /auth/sessions`, `DELETE /auth/sessions/:id`, `POST /auth/sessions/revoke-others`, with `listSessions()` / `revokeSession()` / `revokeOtherSessions()` on the JS and Flutter clients. `registration.requireInvitation: true` is now enforced on every self-service way to make an account (`403 INVITATION_REQUIRED`), and a first social sign-in respects `registration.enabled: false`.
- c0d4fb0: Security review before 2.23.0. Fixed: a passwordless code never expired and had no wrong-try limit; Google access-token and GitHub sign-in accepted a token issued to another app (`github.tokenCheckUrl` added); `mfa.required` was not enforced by the guard; with the Redis store a session could drop out of its owner's index and escape "sign out everywhere"; a switched-off role still gave its permissions; a pinned API key outlived its owner's membership; authenticator codes could be guessed without limit; `change-password` was open before the MFA code; an MFA-pending session read as signed in on optional-auth routes. Client fixes are listed in the changelog. Some answers change: see the 2.23.0 upgrade notes.

## 2.22.0

### Minor Changes

- 0c57058: Fixes from issues #37–#52. Client: two tabs no longer sign each other out (a tab re-reads storage before renewing); `attachToAxios` keeps `AxiosHeaders`; `logout` sends the refresh token; `verifySession()` makes no request without a stored token. Backend: platform login in ISOLATED mode finds the platform account; `deleteUser(id, manager)` no longer hangs; `updateEmail(null)` / `updatePhone(null)` clear the column; the session that turns MFA on stays signed in; `/auth/me` is exempt from `mustChangePassword.enforce`; sessions store the real User-Agent; `logout` ends the session from the refresh token and answers `sessionEnded`; rate limiting counts signed-in requests per user and keeps a class-instance store. React: a token renewal no longer unmounts guarded pages; guards take `unknownFallback`. Added: `authorization.plainForbiddenMessage`, `NestAuthUser.passwordChangedAt` (one new nullable column), `@RateLimit(bucket, { key })`, `AccountManager.getAccountClient()`.

## 2.21.0

### Minor Changes

- 771de17: Invite records (#33), opt-in with `invite.enabled`: each invite is a row (`nest_auth_invites`) with a one-time key (link token or short typed code, only its hash stored), `expiresIn`, `maxAttempts`, list / resend / revoke routes, `roleIds` (permission `users.invite.roles`), and acceptance through `POST /auth/invite/check` + `POST /auth/invite/accept`, with or without a password (`acceptWith`), which signs the member in. `createUserOnAccept` creates the account only on acceptance. Clients: `checkInvite` / `acceptInvite` (JS, React, Flutter) and the admin calls on the JS client. Without `invite.enabled` nothing changes.
- e2cc959: Passkey (WebAuthn) sign-in (#32), opt-in with `passkey.enabled` (needs the optional `@simplewebauthn/server` v13 and two new tables): register / sign-in / list / rename / remove routes, sign-in without an identifier, single-use stored challenges, origin / relying-party / signature / counter checks, MFA satisfied when the device verified the user, sessions ended when their passkey is removed, the last sign-in method protected, and `invite.acceptWith: 'passkey'`. Clients: `client.passkey.*`, React `usePasskey()`, Flutter `passkey…` methods. `change-password` on an account without a password now answers `PASSWORD_NOT_SET`.

## 2.20.0

### Minor Changes

- 8ffbc09: Contact verification (#26–#30): `registration.verification` policy (`none` / `email` / `phone` / `any` / `all`, `appliesFrom`, `sendOnSignup`); one `verification` state on login, signup, select-tenant, `/auth/me`, the 403 and client-config; verification without a session through a short-lived `verificationToken`; `mfa.requireVerifiedContactForEnrollment` also guards turning MFA on. Clients: `onVerificationRequired`, React / React Native `useVerification` + `<RequireVerification>`, Flutter `VerificationState`. Security fixes: changing an email / phone clears its verified flag; verification and MFA codes are bound to the contact they were sent to.
- 2a52243: `tenant.discoverOnLogin` follow-ups (#18–#24), all opt-in: `reportInactive` (ACCOUNT_INACTIVE / TENANT_INACTIVE / MEMBERSHIP_INACTIVE after a proven sign-in), `resolveGuard` (server-chosen guard, GUARD_MISMATCH), `describeTenants` (metadata on each tenant option), `matchSocialByEmail` (first social sign-in by verified email, links, never creates), `passwordReset` (forgot password without the tenant, one code, reset token per tenant). `TENANT_DISCOVERY_CAPPED` event and `LoginTenantDiscoveryService.countLoginTenants()`. Flutter: "remember this device" now works (trust token stored and sent), `forgotPassword(tenantId)`, `LoginTenantOption.metadata`.

## 2.19.0

### Minor Changes

- 34512de: ISOLATED mode: sign in without naming the tenant (`tenant.discoverOnLogin`, opt-in), for email/phone + password and for social providers by provider account id. `POST /auth/login/select-tenant`, client/React/Flutter `selectLoginTenant`. Fixes: an unknown email no longer answers faster than a wrong password (timing enumeration); a social login to one tenant no longer resolves another tenant's account for the same provider account.
- 34512de: Live sessions across instances (#13). Role, permission and membership changes reach every signed-in session on its next request on every instance (shared version markers instead of a per-process map); a session whose tenant membership is removed is revoked (`SESSION_REVOKED`). API-key requests make no database query when warm and write `lastUsedAt` at most every 5 minutes (`accessKeys.cache`, `accessKeys.lastUsedUpdateInterval`). Revocations answer `SESSION_REVOKED` everywhere; an expired access token answers `TOKEN_EXPIRED`; new `session.absoluteLifetime`; password change keeps the current session (`password.revokeSessionsOnChange`); MFA changes sign out other sessions (`mfa.revokeOtherSessionsOnChange`); admin-console set-password revokes sessions; `maxSessionsPerUser` holds under concurrent sign-ins; Redis `delete()` recursion on an expired session fixed. New events `AUTHZ_CHANGED`, `SESSION_REVOKED`, `SESSION_EXPIRED`, `MFA_DEVICE_REMOVED`; `NestAuthCacheService.invalidateAuthz()` / `invalidateAllAuthz()`.

## 2.18.0

## 2.16.0

### Minor Changes

- 152ea50: Share your own Redis connection, and fail closed when the session store is down. (Issue #13, problem 4, plus the proving ground for the rest.)

  **Security fix: a Redis outage no longer opens optional-auth routes**

  The guard treated _any_ error during authentication as a failed sign-in. On a route with optional auth that meant a session-store outage was read as "no session": the request was reset to anonymous and served. A route carrying `@NestAuthRoles` or `@NestAuthPermissions` alongside optional auth was therefore open for the duration of a Redis outage.

  Two independent `catch` blocks did this — one in `handleJwtAuth`, one in `canActivate` — so both are fixed. The Redis store now raises a typed `SessionStoreUnavailableError` instead of a plain `Error`, and the guard rethrows it before either optional-auth branch.

  A store outage is now refused on every route:

  |                                | Response                              |
  | ------------------------------ | ------------------------------------- |
  | Required auth                  | `503` `SESSION_STORE_UNAVAILABLE`     |
  | Optional auth, token presented | `503` `SESSION_STORE_UNAVAILABLE`     |
  | Optional auth, no token        | unchanged — normal anonymous response |

  `503` rather than `401` is deliberate: a `401` makes clients sign the user out, so a brief Redis blip would log out every user. `503` means retry. The outage is logged once when it starts and once when it clears, not once per request.

  **New option: `session.redis.client`**

  ```ts
  const redis = new Redis(process.env.REDIS_URL);
  NestAuthModule.forRoot({
    session: {
      storageType: "redis",
      redis: { client: redis, keyPrefix: "auth:" },
    },
  });
  ```

  Reuses your existing ioredis connection instead of opening a second one, so TLS, password, sentinel and cluster are configured once. Other connection fields are ignored when `client` is set; `keyPrefix` and `ttlSeconds` still apply. The library never calls `quit()` on a client it did not create.

  **Bug fix: live objects survived config merging**

  `NestAuthModule.getOptions` deep-merges caller options, which rebuilds a class instance as a plain object and strips its prototype. `session.store` and `customAuthProviders` were already protected; `session.redis.client` now is too. Without it an injected client arrived with every method gone (`this.redis.smembers is not a function`).

  **New**
  - `SessionStoreUnavailableError`, exported from the package root.
  - `SESSION_STORE_UNAVAILABLE` error code, in both the server and `@ackplus/nest-auth-contracts`.

  **Test infrastructure**

  Issue #13's remaining problems cannot be proven on sqljs with an in-process store, so this adds the harness they need: real Postgres and real Redis via Testcontainers, two app instances sharing them, and a SQL counter for asserting how many database round trips a request costs. Suites skip (not silently pass) when Docker is unavailable.

  It records a measured baseline for problem 1: with the Redis store, a warm authenticated request still costs **1 database query** — the guard's `nest_auth_users` read. That is the number the next phase has to drive to zero.

  **Not included** — issue #13 problems 1, 2, 3 and 5 (user-state caching, cross-instance authz versioning, API-key caching, and the live-session consistency table) are unchanged and still to come.

## 2.15.0

## 2.14.1

## 2.14.0

## 2.13.1

## 2.13.0

### Minor Changes

- feat(access-keys): an off switch, and a session for API-key requests

  Signing in by API key (`Authorization: ApiKey <public>.<private>`) could not be switched off, and a request let through by key had **no session** — so `RequestContext.currentTenantId()` was `null` and an app could not tenant-scope it without a guard of its own.
  - **`accessKeys: { enabled: false }`** turns API-key sign-in off: the guard rejects every `ApiKey` credential with `401 API_KEY_AUTH_DISABLED` (optional-auth routes proceed unauthenticated) and `AccessKeyService.createAccessKey` refuses to mint keys. Default `true`.
  - **Key requests now carry a session for the key's user**, built per request: `RequestContext.currentUserId()` / `currentTenantId()` / `currentUserAccess()` and `request.session.data` work as for a signed-in user. `session.data.authType` is `'api-key'` and `session.data.accessKeyId` names the key. The session is never stored and has no `id`; `logout`, `switch-tenant` and the MFA endpoints treat a key request as having no session. `GET /auth/me` now works with a key (it used to 500).
  - **Tenant:** the key's own `tenantId` when pinned — new optional `createAccessKey(userId, name, { tenantId })`, validated against an active membership (`400 API_KEY_TENANT_MISMATCH`) — otherwise the user's only active membership (always the case in ISOLATED mode). An unpinned key for a user with several memberships has no tenant.

  Two fixes in the same path:
  - **A deactivated user's key no longer authenticates** (`401 ACCOUNT_INACTIVE`). Only the key's own `isActive` flag was checked before.
  - **Role checks for a key no longer count `inactive` memberships.** They used to union roles across every membership the user had, inactive ones included. A scoped key now acts with the roles of its one membership.

  **Migration:** adds one nullable column, `nest_auth_access_keys.tenantId` (varchar). Apps on `synchronize: false` must add it; existing keys keep working unpinned.

  **Behaviour change to check:** a key whose user belongs to exactly one tenant used to reach role checks with that tenant's roles and no tenant context; it now has the tenant context too. A key whose only membership is inactive now passes no role/permission check.

## 2.12.0

## 2.11.1

## 2.11.0

### Minor Changes

- 4cd5b27: Manage platform (super-admin) users from the admin console.

  Platform access and tenant access are two independent scopes on the same user row, but the admin console dropped `platformAccess` from every response — so a platform user was indistinguishable from a tenant user and had no manage option at all once tenants were enabled.

  **Admin API**
  - `GET /api/users` accepts `?scope=all|platform|tenant` to filter by access scope (composes with `search` / `status` / `tenantId` / `roleName`; `meta.scope` echoes the resolved value).
  - List and detail responses now hydrate both scopes and include `platformAccess` (or `null`) plus an `isPlatformUser` flag.
  - `PATCH /api/users/:id` accepts `platformRoleIds` to set a platform user's platform-wide roles. Roles-only by design: it never creates or removes the platform-access marker, and is refused with `400 NOT_PLATFORM_USER` for a non-platform user — so the console is not a path to minting super-admins. Provisioning stays in `UserService.createPlatformUser`.

  **Admin console UI**
  - Users list: an "Access scope" filter, a "Platform" chip on platform users, and platform roles rendered separately from tenant roles.
  - User detail: a "Platform Access" section showing the marker, its status, and its roles, with a "Manage roles" dialog — displayed alongside the "Tenants" section so both scopes are visible and independently managed. A platform user's tenant-less access row no longer renders as an empty tenant card.

  **Contracts**
  - New `INestAuthPlatformAccess`; `INestAuthUser` gains an optional `platformAccess`.

## 2.10.4

## 2.10.3

### Patch Changes

- change(user-access): membership is gated by `status`, not `isActive`

  `NestAuthUserAccess` membership state is now the `status` column (`active` | `inactive`, via the new `NestAuthUserAccessStatusEnum`); the `isActive` column and `INestAuthUserAccess.isActive` are **removed**. Login, session resolution, `RequestContext.currentUserAccess()`, tenant listing, and the admin tenant-sync all filter and set `status`.

  **⚠️ Run this backfill BEFORE dropping the `isActive` column — otherwise deactivated members silently regain access.**

  Nothing ever wrote `status` in previous versions, so every existing row carries the column default `'active'` — _including_ memberships an admin deactivated (which set only `isActive = false`). Switching the gate to `status` would therefore re-activate every one of them.

  ```sql
  -- backfill first
  UPDATE nest_auth_user_accesses SET status = 'inactive' WHERE "isActive" = false;
  -- then drop the old column (or let synchronize do it)
  ALTER TABLE nest_auth_user_accesses DROP COLUMN "isActive";
  ```

  If you run with `synchronize: true`, take the backfill **before** booting the upgraded app — synchronize drops `isActive` on start, and with it the only record of who was deactivated.

  Other notes:
  - `NestAuthUserAccessStatusEnum` is exported as a runtime value from `@ackplus/nest-auth`, `@ackplus/nest-auth-contracts`, and `@ackplus/nest-auth-client`.
  - The admin user-detail response no longer includes `isActive` on each access entry; read `status` instead.
  - Fixed `UserService.getTenantsByUserIdentity`, which awaited the query builder and then ran `getMany()` twice, discarding the first result set.
  - `UserService.ensureUserAccess` now reactivates an existing `inactive` membership instead of returning it as-is.

## 2.10.2

## 2.10.1

### Patch Changes

- Lockstep bump for the refresh-token-401 fix (see `@ackplus/nest-auth@2.10.1`).

## 2.10.0

### Minor Changes

- Added `IVerifyRecoveryCodeRequest`, `IGenerateRecoveryCodesResponse`, and
  `IMfaConfig.recoveryCodeCount` / `requireVerifiedContactForEnrollment` for the
  recovery-code-as-backup-authenticator feature (see `@ackplus/nest-auth@2.10.0`).

## 2.8.0

### Minor Changes

- Security-hardening release. New opt-in config types (CSRF, rate limiting, lockout, password policy, disposable-email) and social profile fields (`firstName` / `lastName` / `avatarUrl`); no breaking contract-shape changes.

## 2.7.6

## 2.7.5

### Patch Changes

- feat: add `IClientConfig` and related public client-config types
  (`IPasswordlessAuthConfig`, `IOAuthProviderPublicConfig`,
  `IPlatformAccessPublicConfig`, `IMultipleAccountsConfig`) for the expanded
  `GET /auth/client-config` response.

## 2.7.4

## 2.7.3

## 2.7.2

## 2.7.1

## 2.7.0

## 2.6.0

## 2.5.2
