---
id: 028
priority: P1
area: auth
status: fixed
package: nest-auth, nest-auth-contracts, nest-auth-client, nest-auth-react, nest_auth_flutter
title: ISOLATED login without naming the tenant (GitHub #17) + two security fixes found on the way
---

## Summary

GitHub issue #17: under `tenant.mode: ISOLATED`, members must name their tenant before a password can be checked. Requested: an opt-in way to sign in with email/phone and password (and, from review, social providers by provider account id) and pick the tenant afterwards when several match.

Found while reviewing:

1. **Login timing reveals registered emails.** `EmailAuthProvider` / `PhoneAuthProvider` returned `401` immediately for an unknown identifier (or an account without a password), but ran a full Argon2id verify for a real one. Same status and body, different response time.
2. **Social login could resolve another tenant's account.** `SocialAuthProvider.findLinkedIdentity` (and `JwtAuthProvider`'s) looked the identity up without the tenant. In ISOLATED mode one provider account can be linked to a separate user in each tenant, so a login to tenant B could pick tenant A's user — `403 ACCESS_DENIED` for a legitimate member, or, with `createUserIfNotExists`, tenant A's user silently added to tenant B.

## Where

- `packages/nest-auth/src/lib/core/providers/email-auth.provider.ts`, `phone-auth.provider.ts` — early return without hashing.
- `packages/nest-auth/src/lib/core/providers/social-auth.provider.ts`, `jwt-auth.provider.ts` — unscoped `findIdentity(validated.userId)`.
- `packages/nest-auth/src/lib/auth/services/auth.service.ts` `login` — tenant required in ISOLATED.

## Fix

- `utils/password-timing.util.ts` `burnPasswordCheck()` — a miss runs one verify against a throwaway hash built with the same settings (Argon2 options or the app's `password.hash`/`verify`).
- `findLinkedIdentity(validated, tenantId)` — scoped by tenant for social and `jwt` providers.
- `tenant.discoverOnLogin: boolean | { enabled?, maxTenants? (10), selectionTokenTtl? ('5m') }` — `LoginTenantDiscoveryService`; `POST /auth/login/select-tenant`; `requiresTenantSelection` response; client `selectLoginTenant`, `AccountTenantSelectionRequiredError`; React `selectLoginTenant`, `completeTenantSelection`; Flutter `selectLoginTenant`, `LoginTenantOption`.

## Verification

- `packages/nest-auth/test/integration/login-tenant-discovery.test.ts` (20). With either fix reverted, the regression tests fail (checked).
- `packages/nest-auth-client/test/client/login-tenant-selection.test.ts` (3), `packages/nest_auth_flutter/test/tenant_selection_test.dart` (4).
