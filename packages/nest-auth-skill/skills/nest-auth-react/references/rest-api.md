# REST API (using Nest Auth without an SDK)

The SDKs are thin wrappers over a normal JSON API. Any language or HTTP client can call it. Use this when the project has no supported SDK, already has its own API layer, or the user prefers direct calls.

Base path: `<origin>/<app global prefix>/auth`. `auth` can be changed with `routePrefix`. A machine-readable spec is in the docs: https://ack-solutions.github.io/nest-auth/docs/api-reference

## Token transport

Send `x-access-token-type: header` or `x-access-token-type: cookie` on auth requests to choose the mode (ignored if the backend forces one with `session.accessTokenType`).

- **header**: login responds with `{ accessToken, refreshToken }`. Send `Authorization: Bearer <accessToken>`. Refresh with `POST /auth/refresh-token { refreshToken }` and store the new pair (refresh tokens rotate; a reused one is rejected). If the refresh reply is lost (dropped signal, timeout), retry once with the same refresh token: a backend with `session.refreshTokenReuse.graceSeconds` set accepts that retry, while one without it signs the session out.
- **cookie**: login sets http-only `accessToken` and `refreshToken` cookies. Send requests with credentials. Refresh with `POST /auth/refresh-token` and no body.
- **API key**: `Authorization: ApiKey <publicKey>.<privateKey>`.

A 401 on a protected call means: refresh once, retry once, and only then treat the user as signed out. The body's `code` says why: `TOKEN_EXPIRED` (refresh; before 2.19.0 this came as `INVALID_TOKEN`), or `SESSION_REVOKED` / `SESSION_EXPIRED` / `SESSION_NOT_FOUND` (the refresh will fail too, so sign in again). Do not key the refresh on one code: refresh on any 401.

## Endpoints

| Method and path | Body | Notes |
|---|---|---|
| `POST /auth/signup` | `{ email? , phone?, password, tenantId?, ...extra }` | |
| `POST /auth/login` | `{ providerName, credentials, tenantId?, rememberMe?, createUserIfNotExists? }` | see below |
| `POST /auth/logout`, `POST /auth/logout-all` | — | |
| `GET /auth/sessions`, `DELETE /auth/sessions/:id`, `POST /auth/sessions/revoke-others` | — | the person's own sessions ("your devices"); never a token; `404 SESSION_NOT_FOUND` for one that is not theirs |
| `POST /auth/refresh-token` | `{ refreshToken }` in header mode | |
| `GET /auth/me` | — | user + roles + permissions |
| `GET /auth/verify-session` | — | `{ valid, userId, expiresAt }`, plus `mfaPending: true` while the sign-in waits for its MFA code |
| `GET /auth/client-config` | — | public: what the backend has enabled |
| `POST /auth/passwordless/send` | `{ identifier, channel: 'email' \| 'sms', tenantId? }` | then login with `providerName: 'passwordless'` |
| `POST /auth/forgot-password` | `{ email? , phone?, tenantId? }` | ISOLATED needs `tenantId` unless `tenant.discoverOnLogin.passwordReset` |
| `POST /auth/verify-forgot-password-otp` | `{ email? , phone?, code, tenantId? }` | returns `resetToken`; without a tenant may return `{ requiresTenantSelection, tenants: [{ id, slug, name, metadata?, resetToken }] }` |
| `POST /auth/reset-password` | `{ token, newPassword }` | |
| `POST /auth/change-password` | `{ currentPassword, newPassword }` | keeps this session, signs out the user's other sessions |
| `POST /auth/send-email-verification`, `POST /auth/verify-email` | `{ code }` on verify; `{ verificationToken }` instead of a session | phone: `send-phone-verification`, `verify-phone`. Blocked routes answer `403 EMAIL_NOT_VERIFIED` / `VERIFICATION_REQUIRED` with `verification` |
| `POST /auth/mfa/challenge` | `{ method }` | send an email/SMS code |
| `POST /auth/mfa/verify` | `{ otp, method?, trustDevice? }` | completes an MFA login; with `trustDevice` returns `trustToken` (header mode) — send it back as the `nest_auth_device_trust` header |
| `POST /auth/mfa/verify-recovery-code` | `{ code }` | |
| `GET /auth/mfa/status`, `POST /auth/mfa/setup-totp`, `POST /auth/mfa/verify-totp-setup`, `POST /auth/mfa/toggle`, `GET/DELETE /auth/mfa/devices`, `POST /auth/mfa/generate-recovery-code` | | enrolment and management; toggling MFA or deleting a device signs out the user's other sessions |
| `POST /auth/switch-tenant` | `{ tenantId }` | SHARED tenancy |
| `GET /auth/tenants/lookup?slug=` | — | public: slug → `{ id, slug, name }` |
| `POST /auth/login/select-tenant` | `{ selectionToken, tenantId, rememberMe? }` | finishes a login that returned `requiresTenantSelection` (ISOLATED + `tenant.discoverOnLogin`) |
| `POST /auth/invite` | `{ email? , phone?, tenantId?, metadata?, roleIds? }` | needs the `users.invite` permission; `roleIds` also `users.invite.roles` |
| `POST /auth/invite/check`, `POST /auth/invite/accept` | `{ email \| phone, key }` → `acceptanceToken`; then `{ acceptanceToken, password? }` | backend `invite.enabled`; accept answers like login. `INVITE_INVALID` / `_EXPIRED` / `_USED` / `_REVOKED` / `_LOCKED` |
| `POST /auth/passkey/login/options`, `POST /auth/passkey/login/verify` | none → `{ challengeId, options }`; then `{ challengeId, response, tenantId? }` | backend `passkey.enabled`; verify answers like login. `PASSKEY_VERIFICATION_FAILED`, `PASSKEY_CHALLENGE_INVALID` |
| `POST /auth/passkey/register/options`, `POST /auth/passkey/register/verify` | `{ acceptanceToken? }`; then `{ challengeId, response, label?, acceptanceToken? }` | signed in, or with an invite `acceptanceToken` (then it signs in) |
| `GET /auth/passkeys`, `PATCH /auth/passkeys/:id`, `DELETE /auth/passkeys/:id` | `{ label }` on PATCH | signed in; DELETE can answer `PASSKEY_LAST_SIGN_IN_METHOD` |
| `GET /auth/invites`, `POST /auth/invites/:id/resend`, `POST /auth/invites/:id/revoke` | `?status=` on the list | `users.invite` permission |

Login `credentials` by `providerName`:

```json
{ "providerName": "email", "credentials": { "email": "a@b.com", "password": "..." } }
{ "providerName": "phone", "credentials": { "phone": "+15551234567", "password": "..." } }
{ "providerName": "google", "credentials": { "token": "<id token>", "type": "idToken" }, "createUserIfNotExists": true }
{ "providerName": "passwordless", "credentials": { "identifier": "a@b.com", "code": "123456", "channels": ["email"] } }
```

`createUserIfNotExists` defaults to `false`: a social login for an unknown user is rejected unless it is `true`.

A login response with `isRequiresMfa: true` is not finished: call `mfa/verify` with the same session before using protected routes.

A login response with `requiresTenantSelection: true` has no tokens yet: show its `tenants`, then send `POST /auth/login/select-tenant` with its single-use `selectionToken` and the chosen `tenantId`. Its reply is a normal login reply (MFA included).

## Errors

Non-2xx responses are `{ statusCode, message, code }` (plus any extra fields the handler attached). `message` is a single string. Branch on `code`, for example `INVALID_CREDENTIALS`, `MFA_REQUIRED`, `ACCOUNT_INACTIVE`, `RATE_LIMITED`.

## When the SDK is still worth it

The JS client already implements token storage, refresh with a single-flight queue, retry-once on 401, and the "only 401/403 ends a session" rule. If you call the API by hand, implement those four things.
