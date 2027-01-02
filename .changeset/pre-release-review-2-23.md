---
"@ackplus/nest-auth": minor
"@ackplus/nest-auth-contracts": minor
"@ackplus/nest-auth-client": minor
"@ackplus/nest-auth-react": minor
"@ackplus/nest-auth-skill": minor
---

Security review before 2.23.0. Fixed: a passwordless code never expired and had no wrong-try limit; Google access-token and GitHub sign-in accepted a token issued to another app (`github.tokenCheckUrl` added); `mfa.required` was not enforced by the guard; with the Redis store a session could drop out of its owner's index and escape "sign out everywhere"; a switched-off role still gave its permissions; a pinned API key outlived its owner's membership; authenticator codes could be guessed without limit; `change-password` was open before the MFA code; an MFA-pending session read as signed in on optional-auth routes. Client fixes are listed in the changelog. Some answers change: see the 2.23.0 upgrade notes.
