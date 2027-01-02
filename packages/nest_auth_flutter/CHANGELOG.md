# Changelog

## 2.23.0

- **Added:** `listSessions()`, `revokeSession(id)` and `revokeOtherSessions()` for a
  "your devices" screen (`SessionInfo`).
- **Fixed:** two requests that got 401 at the same time each sent the same refresh
  token, and the server ended the session. Token renewals are now shared.
- **Fixed:** opening the app with no network (or the server down) ended in
  `unauthenticated`. `restore()` now does that only on a 401 / 403; otherwise the
  status stays `unknown` with the failure in `lastError`, and `restore()` can be
  called again.
- **Changed:** a request fails with `TimeoutException` after `requestTimeout`
  (30 seconds by default); it used to wait without limit.
- **Fixed:** `signup()` on the controller threw when the server makes the account
  without signing in (`registration.autoLoginAfterSignup: false`).
- Server-side security fixes in 2.23.0 need no SDK change; see the upgrade notes.

## 2.22.0

- **Fixed:** `logout()` now sends the refresh token, so the server ends the session even
  when the access token has already expired. Before, the server answered 200 and the
  session lived on until its refresh token ran out.
- Server-side changes to know about (no SDK change needed): `GET /auth/me` now returns
  `passwordChangedAt`, and answers under `mustChangePassword.enforce`; a session's
  `userAgent` is the `User-Agent` header as sent.

## 2.21.0

- **Added invites** (backend `invite.enabled`): `NestAuthClient.checkInvite(email:, phone:, key:)`
  returns an `InviteCheck`; `acceptInvite(acceptanceToken:, password:)` on the client and on
  `NestAuthController` accepts it and signs the member in.
- **Added passkeys** (backend `passkey.enabled`): `passkeyLoginOptions()` /
  `passkeyLoginVerify(challengeId:, response:)`, `passkeyRegisterOptions(acceptanceToken:)` /
  `passkeyRegisterVerify(...)`, `listPasskeys()` and `removePasskey(id)`, with the
  `PasskeyOptions` and `Passkey` models. Your app shows the platform prompt with a passkey
  plugin between the two calls.

## 2.20.0

- **Added contact verification** (backend `registration.verification`):
  `VerificationState` (`required`, `policy`, `pending`, `missing`, `sent`,
  `verificationToken`) on `AuthResponse.verification` and
  `SessionUser.verification`; `NestAuthController.requiresVerification`,
  `verification` and `verifyContact('email' | 'phone', code)`.
- **Added** an optional `verificationToken` on `sendEmailVerification`,
  `verifyEmail`, `sendPhoneVerification` and `verifyPhone`, to verify without a
  session (e.g. after a signup that returned no tokens).
- **Fixed:** "remember this device" now works. The trust token is stored and
  sent back.
- **Added** `forgotPassword(tenantId:)` and `LoginTenantOption.metadata`.

## 2.19.0

- **Added tenant selection at sign-in** (backend `tenant.discoverOnLogin`, ISOLATED mode):
  `AuthResponse.requiresTenantSelection`, `tenants` (`List<LoginTenantOption>`),
  `selectionToken` and `selectionExpiresAt`; finish with
  `NestAuthClient.selectLoginTenant(selectionToken:, tenantId:)` or
  `NestAuthController.selectLoginTenant`.
- **Added** an optional `tenantId` on `loginWithEmail`, `socialLogin`,
  `signInWithGoogleIdToken` and `signInWithAppleCredential`.
- **Changed:** `NestAuthController.login` / `loginWithEmail` now return the
  `AuthResponse` and load the user only once the login is complete. They used to load
  it while an MFA challenge was still pending.
- Server-side behaviour to know about (no SDK change needed — the client already
  refreshes on any `401` and signs out when the refresh fails): an expired access
  token now answers `TOKEN_EXPIRED` instead of `INVALID_TOKEN`; a signed-out session
  answers `SESSION_REVOKED`; changing the password keeps this device signed in and
  signs out the others; MFA changes sign out other devices.

## 2.10.2 – 2.18.0

- No Flutter SDK changes — lockstep releases with `@ackplus/nest-auth`. See the
  [changelog](https://ack-solutions.github.io/nest-auth/docs/changelog) for the
  backend and JS changes in each.

## 2.10.1

- No Flutter SDK changes — lockstep release with the refresh-token-401 fix (`@ackplus/nest-auth` 2.10.1).

## 2.10.0

- **Added `verifyRecoveryCode({ code, trustDevice })`** on `NestAuthClient` — redeem
  an MFA recovery (backup) code to complete a sign-in (MFA stays enabled). Persists tokens.

## 2.9.2

- No Flutter SDK changes — lockstep release with the backend MFA config fix (`@ackplus/nest-auth` 2.9.2).

## 2.9.1

- No Flutter SDK changes — lockstep release with the backend MFA hardening patch (`@ackplus/nest-auth` 2.9.1).

## 2.9.0

- No behavior change: `refresh()` already leaves stored tokens intact when it
  fails (a `502` or a `SocketException` throws without clearing tokens; only a
  definitive server rejection ends a session). Added a regression test that pins
  this so it can never regress. Released in lockstep with the JS/TS SDKs, which
  received the corresponding fix.

## 2.0.0

Initial release of the Flutter / Dart SDK for `@ackplus/nest-auth`.

- `NestAuthClient` — header-token mode HTTP client with transparent 401
  refresh-and-retry.
- Full auth surface: signup, email/password login, passwordless, social login,
  logout, refresh; password reset, change password; email & phone verification;
  switch tenant; MFA challenge/verify/status.
- Token storage: `TokenStorage` interface with `InMemoryTokenStorage` and
  `SecureTokenStorage` (backed by `flutter_secure_storage`).
- `NestAuthController` — a `ChangeNotifier` for reactive UIs.
- Typed models (`AuthResponse`, `SessionUser`, `TokenPair`) and
  `NestAuthException`.
