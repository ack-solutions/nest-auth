---
id: 033
priority: P2
area: auth
status: fixed
package: '@ackplus/nest-auth, @ackplus/nest-auth-contracts, @ackplus/nest-auth-client, @ackplus/nest-auth-react, @ackplus/nest-auth-react-native, nest_auth_flutter'
title: 'Passkey (WebAuthn) sign-in as a built-in method (GitHub #32)'
---

> **Upstream:** [#32](https://github.com/ack-solutions/nest-auth/issues/32). For 2.21.0. Also finishes the passkey part of [#33](https://github.com/ack-solutions/nest-auth/issues/33).

## Summary

No passkey support: an app wanting passwordless staff sign-in had to write its own WebAuthn routes, challenge store and credential table and join them to the package's sessions by hand.

## Where

- `auth/entities/passkey.entity.ts` (tables `nest_auth_passkeys`, `nest_auth_passkey_challenges`), `auth/services/passkey.service.ts`, `auth/controllers/passkey.controller.ts`, `auth/events/passkey.events.ts`.
- `auth/services/auth.service.ts`: `signInWithPasskey` (the normal login path; the session records the passkey), `reportPasskeyLoginFailed`.
- `auth/services/invite.service.ts`: `acceptWith: 'passkey'`, `resolveAcceptance` / `redeemAcceptance`.
- `auth/services/password.service.ts`: `PASSWORD_NOT_SET`.
- Clients: JS `client.passkey.*` and `utils/webauthn.ts`; React `usePasskey`; Flutter `passkey…` methods.

## Fix

Opt-in `passkey: { enabled, rpId, origins, rpName, userVerification, attestation, challengeTtl, revokeSessionsOnRemove }`. `@simplewebauthn/server` (v13, Node 20+) is an optional peer dependency, loaded only when passkeys are on; a missing package or a bad `rpId` / `origins` fails at startup.

- Sign-in takes no identifier (discoverable credentials): no account lookup, no enumeration.
- A challenge is a row, deleted when answered, bound to its ceremony and its user or invite, valid 5 minutes.
- Origin, relying party, signature and counter are verified; all refusals answer `PASSKEY_VERIFICATION_FAILED` and emit `LOGIN_FAILED`.
- User verification is required by default and then satisfies MFA.
- A credential has one owner. The last sign-in method can't be removed. Removing a passkey ends the sessions created with it.

## Security review (final diff)

Three findings, all fixed with tests:
- **MFA-pending session:** the register routes use optional auth (for the invite case), where the guard lets a session through that has passed the password but not MFA. It could add a passkey and then sign in without MFA. The session branch now requires a fully signed-in session.
- **Invite path on an existing MFA account:** an invite key alone could add an MFA-skipping passkey. Refused with `MFA_REQUIRED`; the routes also take an acceptance token only under `acceptWith: 'passkey'`.
- **API keys** could register a passkey for their owner. Register, rename and remove now refuse API-key requests.

Also: a raced duplicate registration answers `PASSKEY_VERIFICATION_FAILED` instead of a 500; the default tenant at sign-in only counts active memberships.

## Not done

- Sign-in with non-discoverable credentials (would need an identifier, and fake credentials to avoid enumeration).
- Admin console: listing and removing a user's passkeys.
- (Done by hand, 2026-12-29: Chrome and Safari on macOS with a real Touch ID prompt, reported working by the maintainer.) Chrome is covered by `apps/example-react/e2e/passkeys.e2e.mjs` (headless Chrome with its virtual authenticator, 26 checks).

## Final pre-release security review (whole branch)

- **Invite, pre-registered account (incomplete earlier fix):** the check only looked for a password. A stranger's account made through a social login (or holding a passkey) on the invited, unverified address still received the roles. Now any sign-in credential counts.
- **Invite, other tenant without roles:** the tenant was forced only when `roleIds` were sent. `POST /auth/invite` now always invites into the caller's tenant (platform sessions excepted).
- **Passkey session on an MFA account:** sign-in answered `isRequiresMfa: false` but the session was still MFA-pending for the guard. A user-verified passkey now marks the session MFA-complete.
- **Passkey sign-in naming a tenant the account isn't in:** a 500; now the generic 401.
- **Example backend:** passkeys with `localhost` defaults no longer turn on in production unless `PASSKEY_RP_ID` is set.

## Follow-up: examples, browser test, production checks

- Example apps: passkeys on for `localhost` in `example-nest` (env `PASSKEY_*`); sign-in button and a Passkeys tab in `example-react`; sign-in button in `example-next`.
- Startup validation (`passkeyConfigProblems`): bare-domain `rpId`; origins `https` except `localhost`; each origin on the `rpId` or a subdomain; no path; Android native origins accepted.
- `GET /auth/client-config` has `passkey: { enabled: true }` only when passkeys are on.
- The WebAuthn package is required lazily: never loaded while passkeys are off (tested).

## Verification

- `packages/nest-auth/test/integration/passkeys.test.ts` (16 tests) with `test/helpers/virtual-authenticator.ts` (real ES256 attestations and signatures; nothing in the library mocked).
- Mutation checks caught: replay, expiry, owner binding, duplicate credential, last-method check, session revocation, owner scope on manage, user verification.
- Client tests: `nest-auth-client/test/client/passkeys.test.ts` (5), Flutter `test/passkey_test.dart` (2).
