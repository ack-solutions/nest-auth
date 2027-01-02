# @ackplus/nest-auth-skill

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

## 2.15.0

## 2.14.1

## 2.14.0

## 2.13.1

### Patch Changes

- New package: `@ackplus/nest-auth-skill`, AI coding skills for Nest Auth with a one-command installer.

  `npx @ackplus/nest-auth-skill` detects the project's stack from `package.json` / `pubspec.yaml` (monorepo folders included) and installs the matching skills: `nest-auth` (NestJS backend, plain JS client, REST API), `nest-auth-react` (React, Next.js, React Native / Expo) and `nest-auth-flutter` (Flutter). `--stack backend|react|flutter|all` chooses explicitly.

  Skills are written for Claude Code (`.claude/skills/`), Codex and other `AGENTS.md` agents (`.agents/skills/` plus a marked block in `AGENTS.md`) and Cursor (`.cursor/rules/*.mdc`). Only agent instruction files are written; authentication is never installed or configured in the application.
  - `install` / `update` are idempotent; files the developer edited are kept unless `--force` (a `.bak` copy is saved).
  - `validate` checks installed copies; `uninstall` removes only what was installed (`--stack` for one skill).
  - Each skill is a short `SKILL.md` plus reference files loaded on demand. The skills recommend defaults and list the supported alternatives; the developer's instructions take precedence.
  - TypeScript examples are compiled against the workspace packages and Dart examples are checked against `nest_auth_flutter` in the test suite.
