---
"@ackplus/nest-auth": minor
"@ackplus/nest-auth-contracts": minor
"@ackplus/nest-auth-client": minor
"@ackplus/nest-auth-react": minor
"@ackplus/nest-auth-skill": minor
---

Passkey (WebAuthn) sign-in (#32), opt-in with `passkey.enabled` (needs the optional `@simplewebauthn/server` v13 and two new tables): register / sign-in / list / rename / remove routes, sign-in without an identifier, single-use stored challenges, origin / relying-party / signature / counter checks, MFA satisfied when the device verified the user, sessions ended when their passkey is removed, the last sign-in method protected, and `invite.acceptWith: 'passkey'`. Clients: `client.passkey.*`, React `usePasskey()`, Flutter `passkey…` methods. `change-password` on an account without a password now answers `PASSWORD_NOT_SET`.
