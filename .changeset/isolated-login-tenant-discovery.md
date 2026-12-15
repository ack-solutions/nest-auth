---
"@ackplus/nest-auth": minor
"@ackplus/nest-auth-contracts": minor
"@ackplus/nest-auth-client": minor
"@ackplus/nest-auth-react": minor
"@ackplus/nest-auth-skill": minor
---

ISOLATED mode: sign in without naming the tenant (`tenant.discoverOnLogin`, opt-in), for email/phone + password and for social providers by provider account id. `POST /auth/login/select-tenant`, client/React/Flutter `selectLoginTenant`. Fixes: an unknown email no longer answers faster than a wrong password (timing enumeration); a social login to one tenant no longer resolves another tenant's account for the same provider account.
