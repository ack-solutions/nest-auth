---
id: 030
priority: P2
area: auth
status: fixed
package: '@ackplus/nest-auth, @ackplus/nest-auth-contracts, nest_auth_flutter'
title: 'tenant.discoverOnLogin follow-ups: inactive answers, guard, tenant metadata, cap, trusted device, reset, social first sign-in (GitHub #18–#24)'
---

> **Upstream:** [#18](https://github.com/ack-solutions/nest-auth/issues/18) · [#19](https://github.com/ack-solutions/nest-auth/issues/19) · [#20](https://github.com/ack-solutions/nest-auth/issues/20) · [#21](https://github.com/ack-solutions/nest-auth/issues/21) · [#22](https://github.com/ack-solutions/nest-auth/issues/22) · [#23](https://github.com/ack-solutions/nest-auth/issues/23) · [#24](https://github.com/ack-solutions/nest-auth/issues/24). Fixed for 2.20.0.

## Summary

Gaps found after `tenant.discoverOnLogin` shipped in 2.19.0:

- **#18** A switched-off account, tenant or membership answered `INVALID_CREDENTIALS`, even after the right password, so members reset passwords instead of calling an admin.
- **#19** The guard filter came only from the request body, which the client controls.
- **#20** The tenant picker had only `id` / `slug` / `name`; apps needed a second request for logos or towns.
- **#21** Tenants beyond `maxTenants` were silently left out, and apps couldn't count tenants the way discovery does.
- **#22** Server side, trusted devices already worked on discovery logins and `select-tenant`. The **Flutter SDK** never stored the `trustToken` from `verifyMfa(trustDevice: true)` and never sent it, so "remember this device" never worked there.
- **#23** Forgot password still needed `tenantId` in ISOLATED mode, so the login was tenant-free but the reset wasn't. Flutter's `forgotPassword` couldn't even pass a `tenantId`.
- **#24** A first social sign-in (provider account not linked anywhere) always got `TENANT_ID_REQUIRED`.

## Where

- `packages/nest-auth/src/lib/auth/services/login-tenant-discovery.service.ts` — candidates, inactive collection, cap event, guard, describe, count, email match, reset discovery, selection token `s`/`m`.
- `auth.service.ts` (`loginWithTenantDiscovery`, `selectLoginTenant`), `password.service.ts`, `otp-flow.service.ts` (`plainCode`).
- Contracts: `INestAuthTenantDiscoveryOptions`, `ILoginTenantOption.metadata`, `IForgotPasswordRequest.tenantId`, `IVerifyOtpResponse`, `IPasswordResetTenantOption`, error codes.
- Flutter: `lib/src/nest_auth_client.dart`, `lib/src/models.dart`.

## Fix

New options on `tenant.discoverOnLogin`, all off by default: `reportInactive`, `resolveGuard`, `describeTenants`, `matchSocialByEmail`, `passwordReset`. New `NestAuthEvents.TENANT_DISCOVERY_CAPPED` and a warning log. `LoginTenantDiscoveryService` is exported, with `countLoginTenants()`. New codes `TENANT_INACTIVE`, `MEMBERSHIP_INACTIVE`. `GUARD_MISMATCH` is reused.

Security rules kept: inactive state is said only after the password or provider account is proven; email matching needs `emailVerified === true` from the provider, skips accounts that already have that provider linked, and never creates accounts; one reset code covers the accounts but each reset token is bound to one account.

## Not changed (noted)

A login that **names** an inactive tenant is not refused for the tenant being off (only the account and membership are checked). Pre-existing, outside these issues.

## Verification

- `packages/nest-auth/test/integration/login-tenant-discovery-followups.test.ts` — 28 tests. Mutation checks: dropping the verified-email check, the proof before reporting inactive, the guard-mismatch check, the already-linked skip, or the cap event each fails a test.
- `packages/nest_auth_flutter/test/trusted_device_test.dart` — 6 tests.
