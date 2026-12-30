/**
 * One nav map for desktop and mobile (ALY-67: AC-08, D-06). Items, order, sections and permission
 * strings are copied from the v1 sidebars: components/layout/AppSidebar.tsx:69-87 and
 * components/layout/MobileSidebar.tsx:46-64 (identical lists; desktop shows workspace + tools as one
 * primary group and admin as the secondary group). No Docs entry (removed in ALY-63).
 */
import { useMemo } from "react";
import { usePermissions } from "@/hooks/use-permissions";
import { kbStrings } from "@/lib/kb-strings";
import type { Permission } from "./gates";
import { useTeamsComingSoon } from "./use-teams-coming-soon";
import { hasPermission } from "./useCan";

export type NavSection = "workspace" | "tools" | "admin";

export interface NavPermission {
  id: string;
  title: string;
  url: string;
  section: NavSection;
  /** Shown only with this permission (v1 `permissions.includes(item.permission)`); always shown when absent. */
  permission?: Permission;
}

export const NAV_PERMISSIONS: readonly NavPermission[] = [
  { id: "dashboard", title: "Home", url: "/", section: "workspace" },
  // Every signed-in user sees Live, no permission gate (ALY-205 BR-08, like Todos).
  { id: "live", title: "Live", url: "/live", section: "workspace" },
  { id: "projects", title: "Projects", url: "/projects", section: "workspace", permission: "projects:select" },
  // Every member has a personal space, so no permission gate (AppSidebar.tsx:75-76).
  { id: "kb", title: kbStrings.shell.menuLabel, url: "/kb", section: "workspace" },
  { id: "todos", title: "Todos", url: "/todos", section: "tools" },
  { id: "memories", title: "Memories", url: "/memories", section: "tools" },
  { id: "skills", title: "Skills", url: "/skills", section: "tools", permission: "skills:select" },
  { id: "team", title: "Team", url: "/team", section: "admin", permission: "access_management:select" },
  { id: "api-catalog", title: "API Catalog", url: "/api-catalog", section: "admin", permission: "api_catalog:select" },
];

/** Nav items visible to the current user, in order; the same list for desktop and mobile. The Team area is hidden on the Free plan (ALY-239). */
export function useNavItems(): NavPermission[] {
  const { can } = usePermissions();
  const hideTeams = useTeamsComingSoon();
  return useMemo(
    () =>
      NAV_PERMISSIONS.filter(
        (item) => !(hideTeams && item.id === "team") && (!item.permission || hasPermission(can, item.permission)),
      ),
    [can, hideTeams],
  );
}
