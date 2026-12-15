---
"@ackplus/nest-auth": minor
"@ackplus/nest-auth-contracts": minor
"@ackplus/nest-auth-skill": minor
---

Live sessions across instances (#13). Role, permission and membership changes reach every signed-in session on its next request on every instance (shared version markers instead of a per-process map); a session whose tenant membership is removed is revoked (`SESSION_REVOKED`). API-key requests make no database query when warm and write `lastUsedAt` at most every 5 minutes (`accessKeys.cache`, `accessKeys.lastUsedUpdateInterval`). Revocations answer `SESSION_REVOKED` everywhere; an expired access token answers `TOKEN_EXPIRED`; new `session.absoluteLifetime`; password change keeps the current session (`password.revokeSessionsOnChange`); MFA changes sign out other sessions (`mfa.revokeOtherSessionsOnChange`); admin-console set-password revokes sessions; `maxSessionsPerUser` holds under concurrent sign-ins; Redis `delete()` recursion on an expired session fixed. New events `AUTHZ_CHANGED`, `SESSION_REVOKED`, `SESSION_EXPIRED`, `MFA_DEVICE_REMOVED`; `NestAuthCacheService.invalidateAuthz()` / `invalidateAllAuthz()`.
