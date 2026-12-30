import { projectRolesOf } from "./kb-project-access.adapter.js";
import { KB_NO_CAPABILITIES, KbCapabilities, KbPrincipal, KbSpaceDescriptor } from "./kb-policy.types.js";

/**
 * Knowledge base policy (ALY-42 BR-02, BR-03, D-01, D-07, D-18, D-20, D-22). Pure, non-throwing
 * functions of (principal, space descriptor); they return booleans and never decide the HTTP answer:
 * an unreadable space is KB_NOT_FOUND, a readable one without the right is KB_FORBIDDEN, both are
 * the caller's job. `readableSpaceIds` (readable-space-ids.ts) applies the same rules set-based.
 *
 * Space rules, then the module action table of D-18 intersected on top for company and project
 * spaces. The personal space never consults a module permission.
 */

const DOC = "documentation_items";

/** D-18 action table: `manage` covers every action of the module. */
function docAllows(principal: KbPrincipal, ...actions: string[]): boolean {
  const has = (a: string) => principal.permissions.has(`${DOC}:${a}`);
  return has("manage") || actions.some(has);
}

/**
 * Tenant admin: holds documentation_items:manage, fallback projects:manage (D-22). Permissions only:
 * callers outside the space rules (usage, tenant settings) also require `principal.active`.
 */
export function isTenantAdmin(principal: KbPrincipal): boolean {
  return principal.permissions.has(`${DOC}:manage`) || principal.permissions.has("projects:manage");
}

/** Space-rule answers before the action table; `read` false implies no write or delete. */
function spaceRules(principal: KbPrincipal, space: KbSpaceDescriptor): KbCapabilities {
  if (!principal || !principal.active || !space || space.tenantId !== principal.tenantId || space.deletedAt) return KB_NO_CAPABILITIES;

  switch (space.kind) {
    case "personal": {
      const open = !!space.ownerUserId && space.ownerUserId === principal.userId && !space.orphanedAt;
      return open ? { read: true, write: true, delete: true } : KB_NO_CAPABILITIES;
    }
    case "company": {
      const admin = isTenantAdmin(principal);
      return { read: true, write: admin, delete: admin };
    }
    case "project": {
      if (space.projectDeleted || space.teamDeleted) return KB_NO_CAPABILITIES;
      const roles = projectRolesOf(principal, space);
      if (!roles.reader) return KB_NO_CAPABILITIES;
      const writable = !space.projectArchived;
      return { read: true, write: writable && roles.editor, delete: writable && roles.admin };
    }
    default:
      return KB_NO_CAPABILITIES;
  }
}

export function capabilitiesOf(principal: KbPrincipal, space: KbSpaceDescriptor): KbCapabilities {
  const rules = spaceRules(principal, space);
  if (!rules.read) return KB_NO_CAPABILITIES;
  if (space.kind === "personal") return rules;
  // Company and project spaces: the module action table is intersected on top, and a role without
  // select gets nothing here (no write or delete without read).
  if (!docAllows(principal, "select")) return KB_NO_CAPABILITIES;
  return {
    read: true,
    write: rules.write && docAllows(principal, "insert", "update"),
    delete: rules.delete && docAllows(principal, "delete"),
  };
}

export function canRead(principal: KbPrincipal, space: KbSpaceDescriptor): boolean {
  return capabilitiesOf(principal, space).read;
}

export function canWrite(principal: KbPrincipal, space: KbSpaceDescriptor): boolean {
  return capabilitiesOf(principal, space).write;
}

export function canDelete(principal: KbPrincipal, space: KbSpaceDescriptor): boolean {
  return capabilitiesOf(principal, space).delete;
}
