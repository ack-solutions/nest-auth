---
"@ackplus/nest-auth": minor
"@ackplus/nest-auth-contracts": minor
"@ackplus/nest-auth-client": minor
"@ackplus/nest-auth-react": minor
"@ackplus/nest-auth-skill": minor
---

A person's own sessions: `GET /auth/sessions`, `DELETE /auth/sessions/:id`, `POST /auth/sessions/revoke-others`, with `listSessions()` / `revokeSession()` / `revokeOtherSessions()` on the JS and Flutter clients. `registration.requireInvitation: true` is now enforced on every self-service way to make an account (`403 INVITATION_REQUIRED`), and a first social sign-in respects `registration.enabled: false`.
