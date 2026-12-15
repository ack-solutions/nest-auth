# Multi-tenancy

Off by default. It fits products where users, roles and data are separated per organization or workspace. For a lighter need (a company name on a profile, simple teams) an ordinary column in the app may be enough; say so, and enable tenancy if the user wants it.

## Choose the mode first

| | `SHARED` | `ISOLATED` |
|---|---|---|
| A person is | one account that can join many tenants | a separate account in each tenant |
| Same email in two tenants | same user, two memberships | two unrelated users, two passwords |
| Login needs a tenant | no (pick or switch after login) | yes, `tenantId` on login and signup |
| Switch tenant without re-login | yes, `switchTenant` | no |
| Typical product | Slack/Notion-style workspaces | white-label / per-customer portals |

If the request does not make the mode clear, ask: switching later means migrating users. Nest Auth separates identities, memberships and roles per tenant in one database. Filtering the app's own tables by tenant is done in the app (below); if the project wants a database or schema per tenant, that is the app's data layer and can sit alongside Nest Auth.

## Backend

```ts
import { TenantModeEnum } from '@ackplus/nest-auth';
import type { IAuthModuleOptions } from '@ackplus/nest-auth';

export const tenancy: Partial<IAuthModuleOptions> = {
  tenant: { enabled: true, mode: TenantModeEnum.SHARED },
};
```

Create tenants and memberships with the services:

```ts
import { Injectable } from '@nestjs/common';
import { RequestContext, TenantService, UserService } from '@ackplus/nest-auth';

@Injectable()
export class WorkspaceService {
  constructor(private readonly tenants: TenantService, private readonly users: UserService) {}

  async createWorkspace(name: string, slug: string) {
    const tenant = await this.tenants.createTenant({ name, slug }); // slug: lowercase, a-z 0-9 - _
    const userId = RequestContext.currentUserId();
    if (userId) await this.users.ensureUserAccess(userId, tenant.id); // SHARED: add the creator
    return tenant;
  }

  listMine(userId: string) {
    return this.users.getUserTenants(userId);
  }
}
```

### Scope the app's data

Every tenant-owned table needs a `tenantId` column, and every query must filter on the caller's tenant:

```ts
import { ForbiddenException } from '@nestjs/common';
import { RequestContext } from '@ackplus/nest-auth';

export function requireTenantId(): string {
  const tenantId = RequestContext.currentTenantId();
  if (!tenantId) throw new ForbiddenException('No active tenant');
  return tenantId;
}
```

`RequestContext.currentTenantId()` reads the tenant from the signed-in session, so it cannot be spoofed by the caller. Apply the filter however the project prefers: in each service, a base repository, a TypeORM subscriber, or a request-scoped helper.

## Client

```ts
import { AuthClient } from '@ackplus/nest-auth-client';

// SHARED: log in, then choose or switch the active tenant.
export async function switchWorkspace(auth: AuthClient, tenantId: string) {
  await auth.switchTenant({ tenantId }); // new tokens scoped to that tenant
}

// ISOLATED: resolve the tenant first, then pass it to login/signup.
export async function isolatedLogin(auth: AuthClient, baseUrl: string, slug: string, email: string, password: string) {
  const res = await fetch(`${baseUrl}/auth/tenants/lookup?slug=${encodeURIComponent(slug)}`);
  if (!res.ok) throw new Error('Unknown workspace');
  const tenant: { id: string } = await res.json();
  return auth.login({ providerName: 'email', credentials: { email, password }, tenantId: tenant.id });
}
```

In ISOLATED mode also pass `tenantId` to `signup`, `passwordlessSend`, `passwordlessLogin` and `verifyForgotPasswordOtp`.

Ways to find the tenant before login (ISOLATED): a subdomain per tenant, a slug field on the login form, a path segment, an email-first step where your own endpoint calls `UserService.getTenantsByEmail(email)` and lets the user pick, or `tenant.discoverOnLogin` (below).

## ISOLATED: sign in without naming the tenant (opt-in)

Off by default. Turn it on only when the user asks for "email + password only" (or social only) sign-in in ISOLATED mode:

```ts
import { TenantModeEnum } from '@ackplus/nest-auth';
import type { IAuthModuleOptions } from '@ackplus/nest-auth';

export const discovery: Partial<IAuthModuleOptions> = {
  tenant: {
    enabled: true,
    mode: TenantModeEnum.ISOLATED,
    discoverOnLogin: { maxTenants: 10, selectionTokenTtl: '5m' }, // or `true` for these defaults
  },
};

// Optional extras (2.20.0) — each is off unless set:
export const discoveryExtras: Partial<IAuthModuleOptions> = {
  tenant: {
    enabled: true,
    mode: TenantModeEnum.ISOLATED,
    discoverOnLogin: {
      reportInactive: true, // proven password + switched-off account → ACCOUNT_INACTIVE / TENANT_INACTIVE / MEMBERSHIP_INACTIVE
      resolveGuard: (request) => (request?.headers?.host?.startsWith('portal.') ? 'web' : null), // body guard differing → GUARD_MISMATCH
      describeTenants: async (tenants) => tenants.map((t) => ({ id: t.id, metadata: { logoUrl: `/logos/${t.slug}.png` } })),
      matchSocialByEmail: true, // first social sign-in: provider's VERIFIED email finds unlinked accounts, links on pick, never creates
      passwordReset: true, // forgot-password / verify-forgot-password-otp without tenantId
    },
  },
};
```

`POST /auth/login` without `tenantId` then: email/phone check the password against each tenant account for that identifier (at most `maxTenants`, inside one attempt); social and `jwt` providers match every tenant where that provider account (`sub`) is already linked. One match signs in. Several return `{ requiresTenantSelection: true, tenants, selectionToken, expiresAt }` and no session; finish with `POST /auth/login/select-tenant { selectionToken, tenantId }`. No match: `401 INVALID_CREDENTIALS` (password) or `400 TENANT_ID_REQUIRED` (social account not linked yet: ask for the tenant). It never creates accounts, and `passwordless` still needs `tenantId`. Client: `login()` then `selectLoginTenant({ selectionToken, tenantId })`. `GET /auth/client-config` reports `tenants.discoverOnLogin`.

Tell the user the trade-off before enabling it: a password is then checked across that email's tenants, and response time grows with the number of tenants checked.

The extras, when the user asks for them:

- `reportInactive` — say "suspended" instead of "wrong password", but only after the password (or the provider account) is proven. 401 `ACCOUNT_INACTIVE`, 403 `TENANT_INACTIVE` or 403 `MEMBERSHIP_INACTIVE`, with `tenants[].reason`.
- `resolveGuard(request)` — several apps on one backend: the server picks the guard so the client can't. A body `guard` that differs → 400 `GUARD_MISMATCH`.
- `describeTenants(tenants, { request })` — adds `metadata` (logo, town) to each tenant option. A throwing hook only drops the metadata.
- More active tenants than `maxTenants` → a warning log plus `NestAuthEvents.TENANT_DISCOVERY_CAPPED` (`{ providerName, userIds, found, maxTenants, droppedTenantIds }`). To enforce a limit, call `LoginTenantDiscoveryService.countLoginTenants({ email, guard? })` before adding a member. It is not capped.
- `matchSocialByEmail` — the first Google/Apple sign-in finds accounts by the provider's verified email (only accounts with no account of that provider linked), links the one picked, never creates one. Only for providers that verify email.
- `passwordReset` — `forgot-password { email }` sends ONE code covering every account and ONE `PASSWORD_RESET_REQUESTED` (with `users`, `tenantIds`). `verify-forgot-password-otp { email, code }` answers `{ resetToken }` for one account, or `{ requiresTenantSelection, tenants: [{ id, slug, name, metadata?, resetToken }] }`.
- Trusted devices work on these logins and on `select-tenant`, per account.

## Roles per tenant

A membership (`NestAuthUserAccess`) holds the user's roles for that tenant. Assign with `users.setUserAccessRoles(userId, tenantId, roleIds)`. See `roles-permissions.md`.

## Making an existing app multi-tenant

1. Confirm the mode with the user.
2. Enable the option; create a tenant for the existing data; add a membership for each existing user (`ensureUserAccess`).
3. Add `tenantId` to the app's tables with a migration and backfill it.
4. Scope queries. Then add the tenant picker / switcher UI.

Do steps 2–3 as a migration script and tell the user to back up first.
