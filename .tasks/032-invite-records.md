---
id: 032
priority: P2
area: auth
status: fixed
package: '@ackplus/nest-auth, @ackplus/nest-auth-contracts, @ackplus/nest-auth-client, @ackplus/nest-auth-react, nest_auth_flutter'
title: 'Invite records: one-time key, expiry, try limit, revoke, resend, accept without a password (GitHub #33)'
---

> **Upstream:** [#33](https://github.com/ack-solutions/nest-auth/issues/33). For 2.21.0. Accepting with a passkey waits for [#32](https://github.com/ack-solutions/nest-auth/issues/32).

## Summary

An invite was only a set-password token on `USER_INVITED`. It always ended in a password, could not be listed, revoked or sent again, had no limit on wrong tries, and left an empty account behind when never used.

## Where

- `auth/entities/invite.entity.ts` (new table `nest_auth_invites`), `auth/services/invite.service.ts`, `auth/events/invite.events.ts`.
- `auth/controllers/auth.controller.ts`: `POST /auth/invite` (`roleIds`), `GET /auth/invites`, `POST /auth/invites/:id/resend|revoke`, `POST /auth/invite/check`, `POST /auth/invite/accept`.
- `auth/services/auth.service.ts` (`signInAcceptedInvite`, the normal login path), `audit/services/audit.service.ts` (five audit kinds).
- Clients: JS `checkInvite` / `acceptInvite` / `inviteMember` / `listInvites` / `resendInvite` / `revokeInvite`; React `checkInvite` / `acceptInvite`; Flutter `checkInvite` / `acceptInvite` / `InviteCheck`.

## Fix

Opt-in `invite: { enabled, expiresIn, maxAttempts, keyFormat, acceptWith, createUserOnAccept }`. Off, `inviteUser` is unchanged.

- The key (link token or `XXXX-XXXX` code) is HMAC-hashed and bound to the invite id; the readable key is only on the event.
- Check needs the address and the key. A wrong key always answers `INVITE_INVALID` and is counted; only the right key learns expired / used / revoked / locked.
- The acceptance token is its own token type, lasts 15 minutes, and carries part of the key hash, so a resend or revoke voids it.
- Accepting spends the invite with one conditional update, never overwrites an existing password, marks the invited address verified, adds roles and signs in through the normal login path (MFA still applies).
- `roleIds` on the HTTP route needs `users.invite.roles`; a role of another tenant is refused.

## Security review (final diff)

Three findings, all fixed with tests:
- **Mixed email + phone invite:** the key could go to one address while the account was found by the other, signing an inviter in as someone else. An invite record now takes one address, and the account is always resolved by that address, never by a stored user id.
- **Pre-registered account:** a stranger's account on the invited email got the invite's roles and a verified mark while their password still worked. Refused now with `INVITE_ACCOUNT_UNVERIFIED` until the address is verified.
- **Cross-tenant roles:** `roleIds` with a body `tenantId` granted global roles in another tenant. Roles are now only granted in the caller's session tenant.

Also: an invite at `maxAttempts` is refused even if the lock write lost a race; accepting always creates the tenant membership; the jwt login provider refuses acceptance tokens.

## Not done

- Accepting with a passkey (needs #32). `acceptWith` is `password` or `passwordless` for now.
- `registration.requireInvitation` is still only reported in client-config; signup does not check for an invite.

## Verification

- `packages/nest-auth/test/integration/invite-records.test.ts` (18 tests) and the unchanged `invite.test.ts` (4).
- Mutation checks caught: no wrong-try counting, a resend not voiding the acceptance token, accept skipping the state check, a cross-tenant role, the earlier invite not revoked.
- Client tests: `nest-auth-client/test/client/invites.test.ts` (3), Flutter `test/invite_test.dart` (2).
