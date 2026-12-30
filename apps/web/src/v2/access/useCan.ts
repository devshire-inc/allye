/**
 * Gate evaluation for v2 (ALY-67: AC-07, BR-06, D-06). v2 decides access only through gate ids of the
 * inventory (gates.ts); this module wraps the v1 sources: `usePermissions` (module:action),
 * `useProjectPermissions` (lib/projects/permissions.ts) and `TASK_CREATABLE_SPEC_STATUSES`.
 */
import { useMemo } from "react";
import { useAuth } from "@/contexts/auth.context";
import { useIsMobile } from "@/hooks/use-mobile";
import { usePermissions } from "@/hooks/use-permissions";
import { useProjectPermissions } from "@/hooks/use-project-permissions";
import type { ProjectAccess } from "@/lib/projects/permissions";
import { TASK_CREATABLE_SPEC_STATUSES } from "@/lib/projects/task-transitions";
import type { KbCapabilities } from "@/types/kb.types";
import type { EpicStatus, ProjectStatus, SpecStatus } from "@/types/projects.types";
import type { SkillCapability } from "@/types/skills.types";
import type { UserStatus } from "@/types/team";
import { gateRow, type GateId, type GateRow, type Permission, type ProjectGateId, type StateRule, type Surface } from "./gates";

/** What a gate needs to know about the thing acted on. Pass only what the row's expression reads. */
export interface GateContext {
  /** Project gates: `project?.team?.id`; null or undefined for creation in the current team (v1 `useProjectPermissions()`). */
  projectTeamId?: string | null;
  /** Project gates: the project's status; an unknown project counts as active, as in v1. */
  projectStatus?: ProjectStatus;
  /** Unknown epic / spec status fails closed. */
  epicStatus?: EpicStatus;
  specStatus?: SpecStatus;
  /** Team-owned items (API catalog): `api.team_id ?? api.team?.id`. */
  ownerTeamId?: string | null;
  /** KB capability gates: server capabilities of the open page or space; none known means denied. */
  kbCapabilities?: Partial<KbCapabilities> | null;
  /** Skill capability gates: the skill's capabilities; undefined when v1 would not read them (see the row's note). */
  skillCapabilities?: SkillCapability | null;
  /** Team rows: `team.deleted_at ? "inactive" : "active"`; unknown fails closed. */
  teamStatus?: "active" | "inactive";
  /** Access group rows: `group.is_default`; unknown fails closed. */
  groupIsDefault?: boolean;
  /** User rows: the user's status; unknown fails closed. */
  userStatus?: UserStatus;
}

/**
 * Project rows must name the project explicitly: `projectTeamId: project?.team?.id` (null for creation in
 * the current team) and `projectStatus: project?.status` (undefined while loading counts as active, as in v1).
 */
export type ProjectGateContext = GateContext & { projectTeamId: string | null | undefined; projectStatus: ProjectStatus | undefined };

/**
 * `allowed`: render the control; `denied`: v1 shows the row's `v1Outcome`; `absent`: v1 has no such control
 * here (another surface, or its `within` parent is denied), so nothing renders (`hidden`).
 */
export type GateResolution = "allowed" | "denied" | "absent";

/** The v1 permission sources a gate is evaluated against. */
export interface GateSources {
  can: (module: string, action: string) => boolean;
  project: ProjectAccess;
  currentTeamId: string | undefined;
  /** v1 layout in use (`useIsMobile()`, as AppLayout picks AppSidebar or MobileSidebar). */
  surface: Surface;
}

const known = <T>(value: T | null | undefined): value is T => value !== undefined && value !== null;

const RULES: Record<StateRule, (ctx: GateContext) => boolean> = {
  // pages/EpicPage.tsx:89, pages/SpecPage.tsx:140, pages/TaskPage.tsx:81: `(project?.status ?? "active") === "active"`.
  "project-active": (ctx) => (ctx.projectStatus ?? "active") === "active",
  // pages/EpicPage.tsx:91-92: `epic.status !== "cancelled"`; fails closed when unknown (v1 always knows it there).
  "epic-open": (ctx) => known(ctx.epicStatus) && ctx.epicStatus !== "cancelled",
  // pages/SpecPage.tsx:142-143: done and cancelled specs are read-only; fails closed when unknown.
  "spec-editable": (ctx) => known(ctx.specStatus) && ctx.specStatus !== "done" && ctx.specStatus !== "cancelled",
  // pages/SpecPage.tsx:144: `TASK_CREATABLE_SPEC_STATUSES.includes(spec.status)`.
  "spec-accepts-tasks": (ctx) => TASK_CREATABLE_SPEC_STATUSES.includes(ctx.specStatus),
  // components/team/TeamsGrid.tsx:88,138,181: inactive (deleted) teams have no actions.
  "team-active": (ctx) => ctx.teamStatus === "active",
  // components/team/AccessGroupsList.tsx:118,129: the default group cannot be set default nor deleted.
  "group-not-default": (ctx) => ctx.groupIsDefault === false,
  // components/team/UsersTable.tsx:136,149,154.
  "user-invite-pending": (ctx) => ctx.userStatus === "pending" || ctx.userStatus === "invited",
  "user-active": (ctx) => ctx.userStatus === "active",
  "user-inactive": (ctx) => ctx.userStatus === "inactive" || ctx.userStatus === "suspended",
};

const meets = (rules: readonly StateRule[] | undefined, ctx: GateContext) => (rules ?? []).every((rule) => RULES[rule](ctx));

/** `usePermissions().can` for a `module:action` string. */
export function hasPermission(can: GateSources["can"], permission: Permission): boolean {
  const separator = permission.indexOf(":");
  return can(permission.slice(0, separator), permission.slice(separator + 1));
}

/** Pure resolution of one inventory row. */
export function resolveGate(row: GateRow, sources: GateSources, ctx: GateContext): GateResolution {
  // A control v1 does not offer on this layout is absent (e.g. desktop-only user-menu Organization).
  if (!row.surfaces.includes(sources.surface)) return "absent";
  if (row.within && resolveGate(gateRow(row.within as GateId), sources, ctx) !== "allowed") return "absent";
  return expressionAllows(row, sources, ctx) ? "allowed" : "denied";
}

function expressionAllows(row: GateRow, sources: GateSources, ctx: GateContext): boolean {
  const has = (permission: Permission) => hasPermission(sources.can, permission);
  const expression = row.expression;
  switch (expression.type) {
    case "permission":
      return expression.permissions.every(has) && meets(expression.requires, ctx);
    case "owned":
      // pages/ApiCatalogView.tsx:89: `can(update) && (api team === current team || can(manage))`, fail-closed teams.
      return (
        has(expression.permission) &&
        ((known(ctx.ownerTeamId) && ctx.ownerTeamId === sources.currentTeamId) || has(expression.override))
      );
    case "project":
      return sources.project[expression.access] && meets(expression.requires, ctx);
    case "capability":
      // Role permissions are never read here (BR-06); each scope reads only its own capabilities.
      if (expression.scope === "kb") {
        const value = ctx.kbCapabilities?.[expression.capability];
        return expression.unknownAllows ? value !== false : value === true;
      }
      return ctx.skillCapabilities?.[expression.capability] === true;
  }
}

/** v1 sources for the current user; `projectTeamId` scopes the project access (v1 `useProjectPermissions`). */
export function useGateSources(projectTeamId: string | null | undefined): GateSources {
  const { can } = usePermissions();
  const { team } = useAuth();
  const project = useProjectPermissions(projectTeamId);
  const currentTeamId = team?.id;
  const surface: Surface = useIsMobile() ? "mobile" : "desktop";
  return useMemo(() => ({ can, project, currentTeamId, surface }), [can, project, currentTeamId, surface]);
}

/** Resolution shared by the wrappers (no per-row context typing); v2 code uses `useCan`, `<Can>` or `<RequirePermission>`. */
export function useGateResolution(gate: GateId, ctx: GateContext = {}): GateResolution {
  const sources = useGateSources(ctx.projectTeamId);
  return resolveGate(gateRow(gate), sources, ctx);
}

/** Whether the current user passes the inventory gate `gate` (v1 outcome otherwise, see GATES). */
export function useCan(gate: ProjectGateId, ctx: ProjectGateContext): boolean;
export function useCan(gate: Exclude<GateId, ProjectGateId>, ctx?: GateContext): boolean;
export function useCan(gate: GateId, ctx?: GateContext): boolean {
  return useGateResolution(gate, ctx) === "allowed";
}
