/**
 * usePermissions Hook - Permission checking
 * Uses permissions loaded from /api/auth/profile via auth context
 */

import { useCallback, useMemo } from "react";
import { useAuth } from "@/contexts/auth.context";

export function usePermissions() {
  const { permissions } = useAuth();

  const permissionSet = useMemo(() => {
    return new Set(permissions);
  }, [permissions]);

  const can = useCallback(
    (module: string, action: string): boolean => {
      return permissionSet.has(`${module}:${action}`);
    },
    [permissionSet]
  );

  const canRead = useCallback(
    (module: string): boolean => can(module, "select"),
    [can]
  );

  const canCreate = useCallback(
    (module: string): boolean => can(module, "insert"),
    [can]
  );

  const canUpdate = useCallback(
    (module: string): boolean => can(module, "update"),
    [can]
  );

  const canDelete = useCallback(
    (module: string): boolean => can(module, "delete"),
    [can]
  );

  const canExport = useCallback(
    (module: string): boolean => can(module, "export"),
    [can]
  );

  const canImport = useCallback(
    (module: string): boolean => can(module, "import"),
    [can]
  );

  const canManage = useCallback(
    (module: string): boolean => can(module, "manage"),
    [can]
  );

  const hasAnyPermission = useCallback(
    (module: string): boolean => {
      return permissions.some((p) => p.startsWith(`${module}:`));
    },
    [permissions]
  );

  const getActionsForModule = useCallback(
    (module: string): string[] => {
      return permissions
        .filter((p) => p.startsWith(`${module}:`))
        .map((p) => p.split(":")[1]);
    },
    [permissions]
  );

  return {
    can,
    permissions,
    canRead,
    canCreate,
    canUpdate,
    canDelete,
    canExport,
    canImport,
    canManage,
    hasAnyPermission,
    getActionsForModule,
  };
}

export type UsePermissionsReturn = ReturnType<typeof usePermissions>;
