---
id: 025
priority: P1
area: backend / performance
status: fixed
package: '@ackplus/nest-auth'
title: 'Redis-backed auth still costs a DB query per request, and authz state goes stale across instances (GitHub #13)'
---

> **Upstream:** [ack-solutions/nest-auth#13](https://github.com/ack-solutions/nest-auth/issues/13).
>
> Five separate problems were reported together. **All five are fixed**: problem 4 in 2.16.0, problem 1 in 2.18.0, problems 2, 3 and 5 in 2.19.0.

## Summary

The library advertises Redis session storage as the answer to horizontal scale, but with Redis configured an authenticated request was still doing per-request database work, and some authorization state was cached in a way that only one process could see.

| # | Problem | Status |
| --- | --- | --- |
| 1 | The guard read the user row (`isActive`, `mustChangePassword`, `emailVerifiedAt`) on **every** authenticated request — one `SELECT` per API call | **fixed in 2.18.0** |
| 2 | `sessionAuthzCache` is a per-process `Map`, so a role or permission change is picked up by whichever instance handled the write and ignored by the rest until its entry ages out | **fixed in 2.19.0** |
| 3 | API-key auth makes three separate calls (`validateAccessKey`, `getAccessKey`, `updateAccessKeyLastUsed`) per request | **fixed in 2.19.0** |
| 4 | A Redis outage was read as "no session", silently opening optional-auth routes; and the library could not reuse an app's existing ioredis connection | **fixed in 2.16.0** |
| 5 | No documented consistency table for what is live vs. snapshotted on an active session — and the session lifecycle gaps found while writing it | **fixed in 2.19.0** |

## Where

- `packages/nest-auth/src/lib/auth/guards/auth.guard.ts` — the guard. Problem 1's read was at the `NestAuthUser.findOne` call; problem 2's `sessionAuthzCache` `Map` is still there; problem 3's three API-key calls are in `handleApiKeyAuth`.
- `packages/nest-auth/src/lib/session/repositories/redis-session.repository.ts` — problem 4's typed `SessionStoreUnavailableError` and the connection lifecycle.

## Impact

Problem 1 meant the database pool still scaled with API traffic after a customer had paid for Redis — the exact cost Redis was supposed to remove. Problem 2 is the more serious of the remainder: a revoked role keeps working on every instance that did not serve the write.

## Fix

**Problem 1 (2.18.0) — cache the user state, and invalidate it everywhere.**

Caching `isActive` is only safe if every write drops the entry, otherwise a stale entry is an authentication bypass. So:

- `NestAuthCacheService` (`core/services/nest-auth-cache.service.ts`) holds the three fields behind an `AuthStateCache`. The Redis backend reuses the **session store's own connection** (`RedisSessionStore.getClient()`), so there is one pool; everything else gets an in-process cache.
- `NestAuthUserCacheSubscriber` (`user/subscribers/user-cache.subscriber.ts`) is a TypeORM entity subscriber on `NestAuthUser`. This is the chokepoint: it fires for `UserService` writes **and** for a bare `user.save()` such as the admin console's.
- `NestAuthCacheService.invalidateUser(userId)` is exported for the writes TypeORM cannot see — `repository.update()` and other bulk `UPDATE`s, raw SQL, migrations, another app on the same database.
- Defaults follow reachability, not speed: **on** for Redis (shared, so an invalidation reaches every instance), **off** for the database/memory stores (per-process, so instance B would serve a deactivated account until its TTL expired). `session.userStateCache.enabled` overrides either way.
- A missing account is never cached, so a deleted user is refused immediately.

Also fixed in passing: a Redis connection the library opened was never closed on shutdown, leaking a socket per app instance (`ECONNRESET` noise on teardown). `RedisSessionStore.onModuleDestroy` now closes a client it owns, and still leaves an app-supplied `session.redis.client` alone.

**Problem 2 (2.19.0) — version markers in the shared cache.** The per-process `Map` is gone. A session's resolved grants are cached in the auth-state cache (`authz:s:<sessionId>`) together with two markers, one per user (`authz-v:u:<userId>`) and one for the role catalog (`authz-v:roles`). Markers are random tokens, not counters, so two instances can never produce the same value. The guard reads user state, both markers and the cached grants in **one** `mget`; an entry is reused only while both markers match, and markers are read *before* the rows, so a write racing a resolve leaves the entry under the old marker. `NestAuthAuthzCacheSubscriber` moves markers on `NestAuthUserAccess` / `NestAuthPlatformAccess` / role / role-permission / permission writes — and on the two role **join tables**, because TypeORM fires no `afterUpdate` for a many-to-many-only save (verified with a probe). Inside a transaction the move waits for commit. `RoleService` / `PermissionService` update events cover the bulk permission delete the subscriber cannot see. A tenant- or platform-pinned session whose access is gone is revoked (`SESSION_REVOKED`, reason `access_revoked`).

**Problem 3 (2.19.0) — one read, throttled write.** `AccessKeyService.authenticateAccessKey()` replaces the three calls: cached under the owner's markers when `accessKeys.cache` is on (default with Redis), otherwise one read with relations; the secret is always verified; `lastUsedAt` is a column-only `UPDATE` at most every `accessKeys.lastUsedUpdateInterval` (5m). A cached key is rebuilt as entity instances so `request.user` is unchanged.

**Problem 5 (2.19.0) — consistency table plus the lifecycle gaps.** The "What is live on an active session" table is in `concepts/sessions-and-tokens.mdx`. Writing it exposed gaps, also fixed: revocation markers (`SESSION_REVOKED` on every instance), `SESSION_EXPIRED` for lazily-expired sessions (store `onExpired` hook) and `TOKEN_EXPIRED` for an expired JWT; `session.absoluteLifetime`; `maxSessionsPerUser` racing under concurrent sign-ins; password change keeping the current session (`password.revokeSessionsOnChange`); MFA changes signing out other sessions; admin-console set-password not revoking; `onRevoked` skipped by bulk revocations; an infinite `delete()`↔`findById()` recursion in the Redis store on an expired session; the Redis per-user index never expiring.

## Verification

Real Postgres + real Redis via Testcontainers, two app instances sharing them, and a SQL counter. Suites **skip** (never silently pass) without Docker.

- `test/integration/redis-real-infra-baseline.test.ts` — asserts a warm authenticated request costs **0** database queries, and names the `nest_auth_users` read specifically so a regression says what broke. This file recorded the pre-fix baseline of 1 query.
- `test/integration/user-state-cache.test.ts` — 10 tests: an ORM write deactivating an account is refused on the next request; `mustChangePassword` and `emailVerifiedAt` propagate; a deleted account is refused; a deactivation on instance A is enforced by instance B; a bulk `UPDATE` is shown **not** to invalidate (the documented limitation, asserted rather than left as a footnote) and `invalidateUser()` shown to fix it; `enabled: false` restores the per-request read; the per-process default is proven OFF; and the library's own Redis client is closed on shutdown.
- `test/integration/redis-connection-and-failclosed.test.ts` — problem 4, including that an app-supplied client survives app shutdown.

Mutation-tested: removing the subscriber registration turns 6 tests red; defaulting the per-process cache to ON turns the default test red; removing the shutdown hook turns the leak test red; removing the ownership check turns the app-owned-client test red.

- `test/integration/live-sessions-cross-instance.test.ts` (2.19.0) — 21 tests on two instances sharing real Postgres + Redis with the default 300s TTL, so a pass proves a marker moved rather than an entry expired: grant / revoke / many-to-many save / role-permission edit seen by the other instance on the next request; a raw-SQL write stays cached until `invalidateAuthz()`; zero queries on a warm request; membership loss revokes; API keys cold vs warm (0 queries), throttled `lastUsedAt`, deactivation, owner role change and owner deactivation across instances, `request.user` shape; logout / password change / MFA change across instances; 8 concurrent creates at a limit of 2; Redis index TTL; `TOKEN_EXPIRED`; `absoluteLifetime` on Redis and expiry on the database store.
- `test/integration/admin-session-revocation.test.ts` — admin-console set-password ends the user's sessions.

Mutation-tested (2.19.0): ignoring the join tables, skipping the marker check, removing the post-create trim, dropping the revoked marker, not revoking on lost access, writing `lastUsedAt` every request, revoking all sessions on password change, serving a cached key un-hydrated, and removing the admin revocation each turn at least one test red.

## Related

- Docs: [user-state cache](../apps/docs/content/docs/concepts/session-storage.mdx), [`NestAuthCacheService`](../apps/docs/content/docs/backend/services.mdx), [scaling](../apps/docs/content/docs/production/scaling.mdx), [production checklist](../apps/docs/content/docs/production/production-checklist.mdx).
- Skill: `packages/nest-auth-skill/skills/nest-auth/references/sessions-tokens.md`.
