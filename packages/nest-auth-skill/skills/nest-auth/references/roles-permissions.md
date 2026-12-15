# Roles and permissions

A user has roles; a role has permissions (plain strings such as `orders.read`). Roles belong to a **guard** namespace; the default guard is `web` and most apps never need another.

## Protect backend routes

```ts
import { Controller, Delete, Get } from '@nestjs/common';
import { Auth, NestAuthPermissions, NestAuthRoles } from '@ackplus/nest-auth';

@Controller('orders')
@Auth()
export class OrdersController {
  @Get()
  @NestAuthPermissions(['orders.read'])            // any one of the list
  list() { return []; }

  @Delete()
  @NestAuthPermissions(['orders.delete', 'orders.manage'], true) // true = all required
  removeAll() { return { ok: true }; }

  @Get('report')
  @NestAuthRoles(['admin', 'manager'])              // any one of these roles
  report() { return {}; }
}
```

Missing role/permission → 403. Either style is fine: permissions give finer control and let roles change without touching code; role checks are simpler for small apps. Follow what the project already does.

## Create roles and assign them

Seed at startup or in a migration script. Permissions must exist before a role can reference them.

```ts
import { Injectable, OnApplicationBootstrap } from '@nestjs/common';
import { PermissionService, RoleService, UserService } from '@ackplus/nest-auth';

@Injectable()
export class RbacSeeder implements OnApplicationBootstrap {
  constructor(
    private readonly permissions: PermissionService,
    private readonly roles: RoleService,
    private readonly users: UserService,
  ) {}

  async onApplicationBootstrap() {
    for (const name of ['orders.read', 'orders.delete']) {
      if (!(await this.permissions.getPermissionByName(name))) {
        await this.permissions.createPermission({ name });
      }
    }
    if (!(await this.roles.getRoleByName('manager'))) {
      // (name, guard, tenantId, isSystem, permissionNames)
      await this.roles.createRole('manager', null, null, true, ['orders.read', 'orders.delete']);
    }
  }

  /** Give a user a role. Pass the tenant id in multi-tenant apps, '' otherwise. */
  async grant(userId: string, roleName: string, tenantId = '') {
    const role = await this.roles.getRoleByName(roleName);
    if (!role) throw new Error(`Unknown role: ${roleName}`);
    await this.users.setUserAccessRoles(userId, tenantId, [role.id]); // replaces the user's roles
  }
}
```

- `isSystem: true` makes a role global; `false` with a `tenantId` makes it belong to one tenant.
- Default role for new users: assign it in a `REGISTERED` event listener (see `advanced.md`).
- Seeding can live wherever the project keeps it: a bootstrap service (above), a migration, a CLI script, or the admin console UI.
- Other calls: `roles.updateRolePermissions(roleId, names)`, `roles.getRoles()`, `users.getUsersByRole(name, guard)`.

## Frontend

The session user (`GET /auth/me`) carries `roles` and `permissions`. UI checks are for display; the backend decorators are the enforcement.

- Any JS client: `hasRole(user, 'admin')` / `hasPermission(user, 'orders.read')` from `@ackplus/nest-auth-client`.
- React components and hooks (`RequireRole`, `RequirePermission`, `useHasPermission`): see the `nest-auth-react` skill.

## Other ways to authorize

- Your own guard or policy code: read `RequestContext.currentSession()?.data.permissions` / `.roles` and decide yourself (ownership checks, attribute rules).
- `authorization.resolveRoles` / `resolvePermissions` to compute them from another system instead of the database.
- Roles and permissions from an external identity provider: map them in a custom auth provider or a login hook.

## Notes

- Changes to roles, a role's permissions or a membership reach signed-in users on their next request, on every instance; no re-login needed. Writes the ORM cannot see (`repository.update()`, raw SQL) need `NestAuthCacheService.invalidateAuthz(userId)` or `invalidateAllAuthz()`; each emits `NestAuthEvents.AUTHZ_CHANGED`.
- Several role namespaces (for example separate `admin` and `web` role sets): list them in `roleGuards: ['web', 'admin']`, pass the guard to `createRole`, and to `NestAuthRoles(roles, 'admin')`.
- `authorization.liveSessionRoles`: `true` (default), `{ ttl }` (backstop for unseen writes; default 300s with Redis, 30s otherwise), or `false` to freeze roles at sign-in.
- A tenant-pinned session whose membership is removed or set inactive is revoked (`401 SESSION_REVOKED`, reason `'access_revoked'`).
- Cross-tenant super-admins use `platformAccess`, not a tenant role. See `advanced.md`.
