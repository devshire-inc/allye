import { KbPrincipal, KbSpaceDescriptor } from "./kb-policy.types.js";

/**
 * The ONLY place where the knowledge base learns what a "project role" is (spec ALY-42 D-22, BR-02,
 * decided on 2026-10-10). allye-api has no project viewer, member, editor or admin role and
 * no tenant-admin flag, so the roles of the spec are mapped onto the real checks of the projects
 * module (src/modules/projects/shared/project-access.service.ts):
 *
 * - reader (viewer or member)  = same predicate as `ProjectAccessService.assertCanRead`, non-throwing:
 *                                 team membership (`project.team_id` in the caller's teams) OR
 *                                 `projects:manage`;
 * - editor (write)             = membership AND `projects:update`, or an admin;
 * - admin (delete)             = membership AND `projects:delete`, OR `projects:manage`.
 *
 * The knowledge base is fail-closed always (spec v4 D-22): membership or `projects:manage`.
 *
 * Archived state and deleted flags are NOT decided here (they are space rules in kb-policy.ts).
 * Nothing in this file throws, reads the environment or touches a database.
 */
export interface KbProjectRoles {
  reader: boolean;
  editor: boolean;
  admin: boolean;
}

const NO_PROJECT_ROLES: Readonly<KbProjectRoles> = Object.freeze({ reader: false, editor: false, admin: false });

function holds(principal: KbPrincipal, permission: string): boolean {
  return principal.permissions.has(permission);
}

export function projectRolesOf(principal: KbPrincipal, space: KbSpaceDescriptor): KbProjectRoles {
  if (!space.projectId) return NO_PROJECT_ROLES;
  const manager = holds(principal, "projects:manage");
  const member = !!space.projectTeamId && principal.teamIds.includes(space.projectTeamId);

  const admin = (member && holds(principal, "projects:delete")) || manager;
  const editor = (member && holds(principal, "projects:update")) || admin;
  return { reader: member || manager, editor, admin };
}
