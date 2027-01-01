---
id: 035
priority: P2
area: auth
status: fixed
package: '@ackplus/nest-auth, @ackplus/nest-auth-contracts, @ackplus/nest-auth-client, nest_auth_flutter'
title: 'Own-sessions routes ("your devices"); registration.requireInvitation enforced; first social sign-in respects registration.enabled'
---

## Summary

- **Own sessions.** Every app wrote its own routes for a "your devices" page (asked for in #46). The package had `SessionManagerService` but no routes for the signed-in person.
- **`registration.requireInvitation` did nothing.** It was reported in `client-config` and documented as "signup only for invited users", but no code read it.
- **Found on the way (security):** a first social sign-in with `createUserIfNotExists: true` created an account even with `registration.enabled: false`. Signup and passwordless checked the switch; `handleSocialLogin` did not.

## Where

- `auth/controllers/auth.controller.ts`: `GET /auth/sessions`, `DELETE /auth/sessions/:id`, `POST /auth/sessions/revoke-others`.
- `auth/services/logout.service.ts`: `listSessions`, `revokeOwnSession`, `revokeOtherSessions`.
- `auth/services/auth.service.ts`: `assertSelfRegistrationOpen()`, called by signup, both passwordless auto-create paths and the new-account branch of `handleSocialLogin`.

## Fix

- The list never carries a token or session data. A session of another person answers the same `404 SESSION_NOT_FOUND` as one that is not there. An MFA-pending session is refused by the guard; an API key by the handler.
- `requireInvitation: true` answers `403 INVITATION_REQUIRED` on every self-service way to make an account. Invitations (`InviteService`) and existing accounts are untouched.
- A first social sign-in follows `registration.enabled` and `requireInvitation`. Linking a provider to an existing account is not creation and is unchanged.

## Security review

Nothing exploitable in the new code. Fixed from its notes:
- **A suspended member could reactivate themselves** (in released versions, not new). `createUserIfNotExists: true` on sign-in reached `ensureUserAccess`, which turned an INACTIVE membership ACTIVE. Auto-join now only creates a new membership, and only while self-registration is open. Reproduced in a test before the fix.
- Ending a session looked the id up in the store before checking the owner, which touched a stranger's session (sliding expiration) and took any text as a store key. It now searches only the caller's own sessions.
- `passwordless/send` with signing up closed answered 403 for an unknown address and 200 for a known one. It answers the same neutral message for both.
- Flutter encodes the session / passkey id in the path.

Left as is: `POST /auth/logout-all` is reachable by a session waiting for its MFA code (it can only sign the person out).

## Behaviour changes (in the 2.23.0 upgrade notes)

- An app with `requireInvitation: true` that still expected open signup.
- An app with `registration.enabled: false` that still expected social sign-up.

## Verification

- `packages/nest-auth/test/integration/own-sessions-and-invitation.test.ts` (10 tests).
- Client: `test/client/invites.test.ts` (1 more).
