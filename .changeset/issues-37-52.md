---
"@ackplus/nest-auth": minor
"@ackplus/nest-auth-contracts": minor
"@ackplus/nest-auth-client": minor
"@ackplus/nest-auth-react": minor
"@ackplus/nest-auth-skill": minor
---

Fixes from issues #37–#52. Client: two tabs no longer sign each other out (a tab re-reads storage before renewing); `attachToAxios` keeps `AxiosHeaders`; `logout` sends the refresh token; `verifySession()` makes no request without a stored token. Backend: platform login in ISOLATED mode finds the platform account; `deleteUser(id, manager)` no longer hangs; `updateEmail(null)` / `updatePhone(null)` clear the column; the session that turns MFA on stays signed in; `/auth/me` is exempt from `mustChangePassword.enforce`; sessions store the real User-Agent; `logout` ends the session from the refresh token and answers `sessionEnded`; rate limiting counts signed-in requests per user and keeps a class-instance store. React: a token renewal no longer unmounts guarded pages; guards take `unknownFallback`. Added: `authorization.plainForbiddenMessage`, `NestAuthUser.passwordChangedAt` (one new nullable column), `@RateLimit(bucket, { key })`, `AccountManager.getAccountClient()`.
