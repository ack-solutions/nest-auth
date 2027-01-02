import { NestAuthRole } from '../entities/role.entity';

export function getRolePermissionNames(
    role: Pick<NestAuthRole, 'rolePermissions'> | null | undefined,
): string[] {
    const permissions = new Set<string>();

    for (const rolePermission of role?.rolePermissions ?? []) {
        const name = rolePermission?.permission?.name?.trim();
        if (name) {
            permissions.add(name);
        }
    }

    return Array.from(permissions).sort((a, b) => a.localeCompare(b));
}

/**
 * The permissions a role GRANTS: none while the role is switched off.
 * Use this wherever access is decided; {@link getRolePermissionNames} is what
 * the role holds (for showing and editing it).
 */
export function getGrantedPermissionNames(
    role: (Pick<NestAuthRole, 'rolePermissions'> & { isActive?: boolean }) | null | undefined,
): string[] {
    return role?.isActive === false ? [] : getRolePermissionNames(role);
}

export function mapRoleToResponse(
    role: NestAuthRole & { tenant?: { id: string; name: string; slug: string } },
) {
    return {
        id: role.id,
        name: role.name,
        guard: role.guard,
        isSystem: role.isSystem,
        isActive: role.isActive,
        tenantId: role.tenantId,
        tenant: role.tenant ? { id: role.tenant.id, name: role.tenant.name, slug: role.tenant.slug } : undefined,
        permissions: getRolePermissionNames(role),
        createdAt: role.createdAt,
        updatedAt: role.updatedAt,
    };
}

export function mapRoleToSessionSnapshot(role: NestAuthRole): Partial<NestAuthRole> {
    return {
        id: role.id,
        name: role.name,
        guard: role.guard,
        tenantId: role.tenantId,
        isSystem: role.isSystem,
        isActive: role.isActive,
    };
}
