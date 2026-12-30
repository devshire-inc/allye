import { ForbiddenException } from "@nestjs/common";
import { ClientModule, ModuleAction, Prisma } from "@prisma/client";

export const ACCESS_MANAGER_PROTECTED = "users.access_manager_protected";

/** 403: the caller does not manage access and the target does (ALY-302 AC-01, AC-06). */
export class AccessManagerProtectedException extends ForbiddenException {
  constructor() {
    super({ code: ACCESS_MANAGER_PROTECTED, message: ACCESS_MANAGER_PROTECTED });
  }
}

/** Whether the caller's rights (req.user.permissions) include managing access; a missing list holds nothing (D-01). */
export function callerManagesAccess(permissions: readonly string[] | undefined): boolean {
  return permissions?.includes(`${ClientModule.access_management}:${ModuleAction.manage}`) ?? false;
}

/**
 * Refuses when the person's group in this tenant gives access_management:manage (BR-01, D-03). For a caller who does
 * not manage access; call it on the transaction, after its locks and before the write (D-01, D-05).
 */
export async function refuseAccessManager(tx: Prisma.TransactionClient, tenantId: string, userId: string): Promise<void> {
  const manage = await tx.accessGroupPermission.findFirst({
    where: {
      is_granted: true,
      module: ClientModule.access_management,
      action: ModuleAction.manage,
      group: { tenant_id: tenantId, tenant_users: { some: { user: { tenant_id: tenantId, user_id: userId } } } },
    },
    select: { id: true },
  });
  if (manage) throw new AccessManagerProtectedException();
}

/**
 * Bringing a person back (ALY-302 AC-04): refused when they manage access and an active person of the tenant already
 * does (ALY-300 D-05). With nobody active managing access it goes through, so the tenant can be repaired (BR-03,
 * AC-09). For a caller who does not manage access; call it under the tenant lock, before the write.
 */
export async function refuseReactivatingAccessManager(tx: Prisma.TransactionClient, tenantId: string, userId: string): Promise<void> {
  const activeManager = await tx.accessGroupPermission.findFirst({
    where: {
      is_granted: true,
      module: ClientModule.access_management,
      action: ModuleAction.manage,
      group: { tenant_id: tenantId, tenant_users: { some: { user: { tenant_id: tenantId, status: "active", user: { status: "active" } } } } },
    },
    select: { id: true },
  });
  if (activeManager) await refuseAccessManager(tx, tenantId, userId);
}
