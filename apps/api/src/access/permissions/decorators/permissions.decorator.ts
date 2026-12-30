import { SetMetadata } from '@nestjs/common';
import { PermissionMetadata } from '../guards/permissions.guard.js';
import { ClientModule, ModuleAction } from '../access-groups/dto/create-access-group-permission.dto.js';

// Lógica OR - usuário precisa ter PELO MENOS UMA das permissões
export const RequirePermissions = (...permissions: PermissionMetadata[]) =>
  SetMetadata('permissions', permissions);

// Lógica AND - usuário precisa ter TODAS as permissões
export const RequireAllPermissions = (...permissions: PermissionMetadata[]) =>
  SetMetadata('allPermissions', permissions);

// Decorators específicos para operações comuns
export const RequireRead = (module: ClientModule) =>
  RequirePermissions({ module, action: ModuleAction.SELECT });

export const RequireWrite = (module: ClientModule) =>
  RequirePermissions({ module, action: ModuleAction.INSERT });

export const RequireUpdate = (module: ClientModule) =>
  RequirePermissions({ module, action: ModuleAction.UPDATE });

export const RequireDelete = (module: ClientModule) =>
  RequirePermissions({ module, action: ModuleAction.DELETE });

export const RequireManage = (module: ClientModule) =>
  RequirePermissions({ module, action: ModuleAction.MANAGE });

/** Metadata keys read by PermissionsGuard and by the route census. */
export const PERMISSIONS_KEY = 'permissions';
export const ALL_PERMISSIONS_KEY = 'allPermissions';
export const NO_PERMISSION_REQUIRED_KEY = 'noPermissionRequired';

/**
 * ALY-223.3 (D-04): explicit opt-out for a route (or a whole controller) under PermissionsGuard that has no
 * module permission and relies on AuthGuard plus service-level checks. The reason is mandatory and recorded in
 * the route inventory. A handler-level opt-out beats a class-level requirement; a handler-level requirement
 * beats a class-level opt-out.
 */
export const NoPermissionRequired = (reason: string) => {
  if (typeof reason !== 'string' || reason.trim().length === 0) {
    throw new Error('@NoPermissionRequired needs a non-empty reason');
  }
  return SetMetadata(NO_PERMISSION_REQUIRED_KEY, reason.trim());
};
