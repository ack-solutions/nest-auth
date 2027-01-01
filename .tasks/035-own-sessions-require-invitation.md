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

## Behaviour changes (in the 2.23.0 upgrade notes)

- An app with `requireInvitation: true` that still expected open signup.
- An app with `registration.enabled: false` that still expected social sign-up.

## Verification

- `packages/nest-auth/test/integration/own-sessions-and-invitation.test.ts` (10 tests).
- Client: `test/client/invites.test.ts` (1 more).
