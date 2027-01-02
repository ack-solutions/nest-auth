---
id: 036
priority: P0
area: auth
status: fixed
package: '@ackplus/nest-auth, @ackplus/nest-auth-client, @ackplus/nest-auth-react, nest_auth_flutter'
title: 'Whole-package review before 2.23.0: security holes and client bugs in released versions'
---

Three independent read-only reviews (sign-in flows; sessions, guard and admin console; clients and compatibility). Every finding acted on was reproduced with a failing test first. Tests: `packages/nest-auth/test/integration/pre-release-review-2-23.test.ts`, `redis-session-index.test.ts`, and additions to `oauth-github.test.ts` and `access-key-session.test.ts`.

## Fixed (backend)

- Passwordless code: no expiry, no wrong-try limit, not bound to its contact. Now checked by the shared `validateAndConsumeOtp`.
- Google `accessToken` sign-in and GitHub sign-in accepted a token issued to another app.
- `mfa.required` not enforced by the guard (the token read the person's own switch only).
- Redis store: the per-user session index could expire before a session in it.
- A switched-off role still gave its permissions (`getGrantedPermissionNames`).
- A pinned API key outlived its owner's membership.
- Authenticator codes: always-on limit of wrong tries (in memory, per instance).
- `change-password` was open to a session waiting for its MFA code.
- Optional-auth routes saw an MFA-pending session as the signed-in person.
- Passwordless / social sign-in of a person with their own MFA on: the answer now asks for the code.
- Removing the last authenticator left MFA on with no method.
- Cookie with a stray `%` answered 500; spaced phone numbers split lockout and rate-limit counts; `mfa/challenge` rate limited.

## Left as they are (decided, not forgotten)

- Passwordless and social sign-in skip the app-wide `mfa.required` (they still honour a person's own MFA). Changing it is a product decision.
- `POST /auth/sso/:provider/callback` posts the provider's answer to the opener with target origin `*`. Restricting it needs a list of allowed front-end origins, which is a new option.
- "Remember this device" tokens are not forgotten on a password change or MFA reset, and there is no route to forget one.
- `passwordless/send` with `allowSignUp` creates the account before the code is proven.
- Facebook tokens are not checked against the app; Facebook ids are per app and its email is never trusted, so an existing account cannot be reached.
- `guards.beforeAuth` / `afterAuth` do not run for API keys. The database store removes expired sessions only when they are read.
- Admin console: `reset-password` with the secret key stays open after setup; the login counter per email can keep an admin from signing in.
- Clients: the refresh token is also inside `getSession()`; `AccountManager` does not merge its index across tabs; a reload in the middle of the MFA step reads as signed in.
