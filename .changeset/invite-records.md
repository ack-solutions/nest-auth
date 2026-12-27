---
"@ackplus/nest-auth": minor
"@ackplus/nest-auth-contracts": minor
"@ackplus/nest-auth-client": minor
"@ackplus/nest-auth-react": minor
"@ackplus/nest-auth-skill": minor
---

Invite records (#33), opt-in with `invite.enabled`: each invite is a row (`nest_auth_invites`) with a one-time key (link token or short typed code, only its hash stored), `expiresIn`, `maxAttempts`, list / resend / revoke routes, `roleIds` (permission `users.invite.roles`), and acceptance through `POST /auth/invite/check` + `POST /auth/invite/accept`, with or without a password (`acceptWith`), which signs the member in. `createUserOnAccept` creates the account only on acceptance. Clients: `checkInvite` / `acceptInvite` (JS, React, Flutter) and the admin calls on the JS client. Without `invite.enabled` nothing changes.
