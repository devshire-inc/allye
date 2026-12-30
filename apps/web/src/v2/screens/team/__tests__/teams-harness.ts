import type { TModule } from "@/hooks/use-modules";
import type { TAccessGroup, TGroupPermission, TTeam } from "@/types/team";

import { GROUPS, TEAMS, makeGroup, makeTeam } from "./harness";

export { GROUPS, TEAMS, makeGroup, makeTeam };

/** Two modules: `projects` allows every action, `skills` only select and update (T31 "only the actions each module allows"). */
export const MODULES: TModule[] = [
  { id: "projects", name: "Projects", description: "Projects" },
  { id: "skills", name: "Skills", description: "Skills", allowed_actions: ["select", "update"] },
];

const ACTIONS = ["select", "insert", "update", "delete", "export", "import", "manage"] as const;

/** Every module x action entry of the stored group, granted when listed in `granted` (`module:action`). */
export function permissionsOf(granted: string[], modules: TModule[] = MODULES): TGroupPermission[] {
  return modules.flatMap((m) =>
    ACTIONS.filter((a) => !m.allowed_actions || m.allowed_actions.includes(a)).map((a) => ({
      module: m.id,
      action: a,
      is_granted: granted.includes(`${m.id}:${a}`),
    })),
  );
}

export const PERM_GROUPS: TAccessGroup[] = [
  makeGroup({ id: "g1", name: "Admin", description: "Everything", usersCount: 2, group_permissions: permissionsOf(["projects:select", "projects:update", "skills:select"]) }),
  makeGroup({ id: "g2", name: "Member", description: "Fallback group", is_default: true, usersCount: 5, group_permissions: permissionsOf([]) }),
];

export const INACTIVE_TEAM: TTeam = makeTeam({ id: "t9", name: "Zeta", prefix: "ZET", description: "Old team", deleted_at: "2026-09-01T00:00:00Z" });

export const ADMIN_ONLY_SELECT = ["access_management:select"];
