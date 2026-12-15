---
"@ackplus/nest-auth": minor
"@ackplus/nest-auth-contracts": minor
"@ackplus/nest-auth-client": minor
"@ackplus/nest-auth-react": minor
"@ackplus/nest-auth-skill": minor
---

`tenant.discoverOnLogin` follow-ups (#18–#24), all opt-in: `reportInactive` (ACCOUNT_INACTIVE / TENANT_INACTIVE / MEMBERSHIP_INACTIVE after a proven sign-in), `resolveGuard` (server-chosen guard, GUARD_MISMATCH), `describeTenants` (metadata on each tenant option), `matchSocialByEmail` (first social sign-in by verified email, links, never creates), `passwordReset` (forgot password without the tenant, one code, reset token per tenant). `TENANT_DISCOVERY_CAPPED` event and `LoginTenantDiscoveryService.countLoginTenants()`. Flutter: "remember this device" now works (trust token stored and sent), `forgotPassword(tenantId)`, `LoginTenantOption.metadata`.
