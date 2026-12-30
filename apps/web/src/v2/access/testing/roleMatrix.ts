/**
 * Role-matrix test helper (ALY-67: AC-07, AC-08, D-13).
 *
 * Test-only (entry `@v2/access/testing`; lint keeps it out of app code). Pure data and a runner. The
 * expected results below are HAND-DERIVED from v1 (the rows' `source` in gates.ts and the sidebars cited in
 * `V1_SIDEBAR`); never compute them from the v2 wrappers. A test supplies a probe that mounts a wrapper
 * as the given role (mock `useAuth` with `roleAuth(role)`) and reports the outcome it produced.
 */
import type { AuthState } from "@/types/auth";
import { gateRow, type GateId, type Surface, type V1Outcome } from "../gates";
import type { GateContext } from "../useCan";

export const MATRIX_ROLES = ["viewer", "member", "projects:manage", "admin"] as const;
export type MatrixRole = (typeof MATRIX_ROLES)[number];

/** The user belongs to `own` (also the current team); `other` is a team the user is not a member of. */
export const MATRIX_TEAMS = { own: "team-own", other: "team-other" } as const;

const READ = ["projects:select", "skills:select", "api_catalog:select", "memories:select"];
const WRITE = ["projects:insert", "projects:update", "skills:insert", "skills:update", "api_catalog:insert", "api_catalog:update", "memories:update"];
const ALL_MODULES = ["projects", "skills", "api_catalog", "memories", "access_management", "organization"];
const ALL_ACTIONS = ["select", "insert", "update", "delete", "manage"];

/** Representative permission sets of the matrix roles (`module:action`, as served by the profile). */
export const ROLE_PERMISSIONS: Record<MatrixRole, readonly string[]> = {
  viewer: READ,
  member: [...READ, ...WRITE],
  "projects:manage": [...READ, ...WRITE, "projects:manage"],
  admin: ALL_MODULES.flatMap((module) => ALL_ACTIONS.map((action) => `${module}:${action}`)),
};

/** `useAuth()` fields read by the access layer, for a matrix role. */
export function roleAuth(role: MatrixRole): Pick<AuthState, "permissions" | "teams" | "currentTeamId" | "team"> {
  return {
    permissions: [...ROLE_PERMISSIONS[role]],
    teams: [{ id: MATRIX_TEAMS.own, name: "Own team", role: "member" }],
    currentTeamId: MATRIX_TEAMS.own,
    team: { id: MATRIX_TEAMS.own, name: "Own team" },
  };
}

export interface GateMatrixCase {
  gate: GateId;
  scenario: string;
  context?: GateContext;
  /**
   * Replaces the role's permissions (every role then signs in with this exact set), to pin the permission
   * string a row reads; `allowed` is then all roles or none.
   */
  permissions?: readonly string[];
  /** Signs in without a current team (`team` and `currentTeamId` null). */
  noCurrentTeam?: boolean;
  /** Device surface the case runs on; defaults to the row's first surface. */
  surface?: Surface;
  /** Roles v1 lets through in this scenario (hand-derived); every other role gets the row's v1 outcome. */
  allowed: readonly MatrixRole[];
  /**
   * Roles for which v1 does not render the control at all here (its parent control is denied, or the
   * surface has no such control): they get `hidden`, never the row's own `inert` / `disabled` outcome.
   */
  absentFor?: readonly MatrixRole[];
}

/** `useAuth()` fields for `role` in `matrixCase` (applies the case's permission override). */
export function caseAuth(matrixCase: GateMatrixCase, role: MatrixRole): ReturnType<typeof roleAuth> {
  const auth = roleAuth(role);
  return {
    ...auth,
    ...(matrixCase.permissions ? { permissions: [...matrixCase.permissions] } : {}),
    ...(matrixCase.noCurrentTeam ? { team: null, currentTeamId: null } : {}),
  };
}

/** Surface `matrixCase` runs on (mock `useIsMobile` with `caseSurface(c) === "mobile"`). */
export function caseSurface(matrixCase: GateMatrixCase): Surface {
  return matrixCase.surface ?? gateRow(matrixCase.gate).surfaces[0];
}

/** Every admin permission except `permission`. */
const allBut = (permission: string) => ROLE_PERMISSIONS.admin.filter((p) => p !== permission);
/** `access_management:select` plus one access_management action. */
const onlyAccess = (permission: string) => ["access_management:select", permission];
const NOT_PROJECTS = ["skills:select", "api_catalog:select"];
const PROJECT_INSERT_ONLY = ["projects:select", "projects:insert"];
const PROJECT_UPDATE_ONLY = ["projects:select", "projects:update"];

const ALL: readonly MatrixRole[] = MATRIX_ROLES;
/** `projects:insert`/`update` (or `api_catalog:insert`/`update`) holders. */
const WRITERS: readonly MatrixRole[] = ["member", "projects:manage", "admin"];
/** Writers on another team's project need `projects:manage` (lib/projects/permissions.ts:39). */
const CROSS_TEAM: readonly MatrixRole[] = ["projects:manage", "admin"];
const ADMIN: readonly MatrixRole[] = ["admin"];
const NONE: readonly MatrixRole[] = [];

const OWN: GateContext = { projectTeamId: MATRIX_TEAMS.own, projectStatus: "active" };
const OTHER: GateContext = { projectTeamId: MATRIX_TEAMS.other, projectStatus: "active" };
const ARCHIVED: GateContext = { projectTeamId: MATRIX_TEAMS.own, projectStatus: "archived" };

/** Create rows need projects:insert, never projects:update. */
const createOnly = (gate: GateId, context: GateContext): GateMatrixCase[] => [
  { gate, scenario: "insert without update", context, permissions: PROJECT_INSERT_ONLY, allowed: ALL },
  { gate, scenario: "update without insert", context, permissions: PROJECT_UPDATE_ONLY, allowed: NONE },
];
/** Update rows need projects:update, never projects:insert. */
const updateOnly = (gate: GateId, context: GateContext): GateMatrixCase[] => [
  { gate, scenario: "update without insert", context, permissions: PROJECT_UPDATE_ONLY, allowed: ALL },
  { gate, scenario: "insert without update", context, permissions: PROJECT_INSERT_ONLY, allowed: NONE },
];
/** Team rows: one access_management action alone allows, every other action without it does not. */
const accessAction = (gate: GateId, permission: string, context?: GateContext): GateMatrixCase[] => [
  { gate, scenario: `only ${permission}`, context, permissions: onlyAccess(permission), allowed: ALL },
  { gate, scenario: `everything but ${permission}`, context, permissions: allBut(permission), allowed: NONE },
];
/** KB rows: the page/space capability decides for every role, admin included (BR-06). */
const kbCapability = (gate: GateId, capability: "read" | "write" | "delete"): GateMatrixCase[] => [
  { gate, scenario: `${capability} granted`, context: { kbCapabilities: { [capability]: true } }, allowed: ALL },
  { gate, scenario: `${capability} denied`, context: { kbCapabilities: { [capability]: false } }, allowed: NONE },
  { gate, scenario: "capabilities unknown", context: { kbCapabilities: null }, allowed: NONE },
  { gate, scenario: `${capability} granted, no permissions`, context: { kbCapabilities: { [capability]: true } }, permissions: [], allowed: ALL },
];
/**
 * Skill rows: the skill's capability decides for every role; the caller passes undefined when v1 would not
 * read it (edit: loading or error, SkillEditor.tsx:116; trash: error only, :117).
 */
const skillCapability = (gate: GateId, capability: "edit" | "trash", unread: string): GateMatrixCase[] => [
  { gate, scenario: `${capability} granted`, context: { skillCapabilities: { [capability]: true } }, allowed: ALL },
  { gate, scenario: "only view", context: { skillCapabilities: { view: true } }, allowed: NONE },
  { gate, scenario: `${unread} (capabilities undefined)`, context: { skillCapabilities: undefined }, allowed: NONE },
  { gate, scenario: `${capability} granted, no permissions`, context: { skillCapabilities: { [capability]: true } }, permissions: [], allowed: ALL },
];

/** Hand-derived v1 results per gate and scenario, in GATES order. Every GATES row has at least one case. */
export const GATE_MATRIX: readonly GateMatrixCase[] = [
  // ---- Routes: every matrix role reads projects; only admin holds organization:manage -------------
  ...(["route.projects", "route.project", "route.epic", "route.spec", "route.task"] as const).flatMap((gate): GateMatrixCase[] => [
    { gate, scenario: "open", allowed: ALL },
    { gate, scenario: "reads skills and API catalog, not projects", permissions: NOT_PROJECTS, allowed: NONE },
  ]),
  { gate: "route.organization", scenario: "open", allowed: ADMIN },
  { gate: "route.organization", scenario: "everything but organization:manage", permissions: allBut("organization:manage"), allowed: NONE },
  { gate: "route.organization", scenario: "only organization:manage", permissions: ["organization:manage"], allowed: ALL },

  // ---- Navigation ---------------------------------------------------------------------------------
  { gate: "nav.projects-tree", scenario: "sidebar", allowed: ALL },
  { gate: "nav.projects-tree", scenario: "no projects:select", permissions: NOT_PROJECTS, allowed: NONE },
  { gate: "user-menu.organization", scenario: "user menu", allowed: ADMIN },
  { gate: "user-menu.organization", scenario: "everything but organization:manage", permissions: allBut("organization:manage"), allowed: NONE },
  { gate: "user-menu.organization", scenario: "only organization:manage", permissions: ["organization:manage"], allowed: ALL },
  // Desktop-only in v1 (no Organization entry in MobileSidebar): never on mobile, admin included.
  { gate: "user-menu.organization", scenario: "mobile", surface: "mobile", allowed: NONE, absentFor: ALL },

  // ---- Projects list ------------------------------------------------------------------------------
  { gate: "projects.create", scenario: "current team", context: { projectTeamId: MATRIX_TEAMS.own }, allowed: WRITERS },
  { gate: "projects.create", scenario: "team filter set to another team", context: { projectTeamId: MATRIX_TEAMS.other }, allowed: CROSS_TEAM },
  ...createOnly("projects.create", { projectTeamId: MATRIX_TEAMS.own }),
  { gate: "projects.card-actions", scenario: "own-team project", context: { projectTeamId: MATRIX_TEAMS.own }, allowed: WRITERS },
  { gate: "projects.card-actions", scenario: "other-team project", context: { projectTeamId: MATRIX_TEAMS.other }, allowed: CROSS_TEAM },
  ...updateOnly("projects.card-actions", { projectTeamId: MATRIX_TEAMS.own }),

  // ---- Project page and tabs ----------------------------------------------------------------------
  { gate: "project.archive", scenario: "own active project", context: OWN, allowed: WRITERS },
  { gate: "project.archive", scenario: "own archived project (unarchive)", context: ARCHIVED, allowed: WRITERS },
  { gate: "project.archive", scenario: "other-team project", context: OTHER, allowed: CROSS_TEAM },
  ...updateOnly("project.archive", OWN),
  { gate: "project.details.edit", scenario: "own active project", context: OWN, allowed: WRITERS },
  { gate: "project.details.edit", scenario: "own archived project", context: ARCHIVED, allowed: NONE },
  ...updateOnly("project.details.edit", OWN),
  { gate: "project.apps.create", scenario: "own active project", context: OWN, allowed: WRITERS },
  { gate: "project.apps.create", scenario: "own archived project", context: ARCHIVED, allowed: NONE },
  { gate: "project.apps.create", scenario: "other-team project", context: OTHER, allowed: CROSS_TEAM },
  ...createOnly("project.apps.create", OWN),
  { gate: "project.apps.update", scenario: "own active project", context: OWN, allowed: WRITERS },
  { gate: "project.apps.update", scenario: "own archived project", context: ARCHIVED, allowed: NONE },
  ...updateOnly("project.apps.update", OWN),
  { gate: "project.danger-zone", scenario: "own archived project", context: ARCHIVED, allowed: WRITERS },
  { gate: "project.danger-zone", scenario: "other-team project", context: OTHER, allowed: CROSS_TEAM },
  ...updateOnly("project.danger-zone", OWN),
  { gate: "project.epic.create", scenario: "own active project", context: OWN, allowed: WRITERS },
  { gate: "project.epic.create", scenario: "own archived project", context: ARCHIVED, allowed: NONE },
  { gate: "project.epic.create", scenario: "other-team project", context: OTHER, allowed: CROSS_TEAM },
  ...createOnly("project.epic.create", OWN),
  { gate: "project.spec.create", scenario: "own active project", context: OWN, allowed: WRITERS },
  { gate: "project.spec.create", scenario: "own archived project", context: ARCHIVED, allowed: NONE },
  ...createOnly("project.spec.create", OWN),
  { gate: "project.spec.update", scenario: "own active project", context: OWN, allowed: WRITERS },
  { gate: "project.spec.update", scenario: "own archived project", context: ARCHIVED, allowed: NONE },
  { gate: "project.spec.update", scenario: "other-team project", context: OTHER, allowed: CROSS_TEAM },
  ...updateOnly("project.spec.update", OWN),
  { gate: "project.task.create", scenario: "own active project", context: OWN, allowed: WRITERS },
  { gate: "project.task.create", scenario: "own archived project", context: ARCHIVED, allowed: NONE },
  ...createOnly("project.task.create", OWN),
  { gate: "project.task.update", scenario: "own active project", context: OWN, allowed: WRITERS },
  { gate: "project.task.update", scenario: "own archived project", context: ARCHIVED, allowed: NONE },
  { gate: "project.task.update", scenario: "other-team project", context: OTHER, allowed: CROSS_TEAM },
  ...updateOnly("project.task.update", OWN),

  // ---- Epic page ----------------------------------------------------------------------------------
  { gate: "epic.update", scenario: "own active project", context: OWN, allowed: WRITERS },
  { gate: "epic.update", scenario: "own archived project", context: ARCHIVED, allowed: NONE },
  ...updateOnly("epic.update", OWN),
  { gate: "epic.title.edit", scenario: "epic in progress", context: { ...OWN, epicStatus: "in_progress" }, allowed: WRITERS },
  { gate: "epic.title.edit", scenario: "epic cancelled", context: { ...OWN, epicStatus: "cancelled" }, allowed: NONE },
  // Unknown epic / spec status fails closed (v1 always knows it there: pages/EpicPage.tsx:74, pages/SpecPage.tsx:125).
  { gate: "epic.title.edit", scenario: "epic status unknown", context: OWN, allowed: NONE },
  { gate: "epic.title.edit", scenario: "other-team epic", context: { ...OTHER, epicStatus: "planned" }, allowed: CROSS_TEAM },
  ...updateOnly("epic.title.edit", { ...OWN, epicStatus: "planned" }),
  { gate: "epic.description.edit", scenario: "epic in progress", context: { ...OWN, epicStatus: "in_progress" }, allowed: WRITERS },
  { gate: "epic.description.edit", scenario: "epic cancelled", context: { ...OWN, epicStatus: "cancelled" }, allowed: NONE },
  { gate: "epic.description.edit", scenario: "epic status unknown", context: OWN, allowed: NONE },
  ...updateOnly("epic.description.edit", { ...OWN, epicStatus: "in_progress" }),
  { gate: "epic.spec.create", scenario: "epic planned", context: { ...OWN, epicStatus: "planned" }, allowed: WRITERS },
  { gate: "epic.spec.create", scenario: "epic cancelled", context: { ...OWN, epicStatus: "cancelled" }, allowed: NONE },
  { gate: "epic.spec.create", scenario: "epic status unknown", context: OWN, allowed: NONE },
  { gate: "epic.spec.create", scenario: "other-team epic planned", context: { ...OTHER, epicStatus: "planned" }, allowed: CROSS_TEAM },
  ...createOnly("epic.spec.create", { ...OWN, epicStatus: "planned" }),

  // ---- Spec page ----------------------------------------------------------------------------------
  { gate: "spec.update", scenario: "own active project", context: { ...OWN, specStatus: "in_review" }, allowed: WRITERS },
  { gate: "spec.update", scenario: "other-team project", context: { ...OTHER, specStatus: "in_review" }, allowed: CROSS_TEAM },
  { gate: "spec.update", scenario: "own archived project", context: { ...ARCHIVED, specStatus: "in_review" }, allowed: NONE },
  ...updateOnly("spec.update", { ...OWN, specStatus: "in_review" }),
  { gate: "spec.content.edit", scenario: "spec in review", context: { ...OWN, specStatus: "in_review" }, allowed: WRITERS },
  { gate: "spec.content.edit", scenario: "spec done", context: { ...OWN, specStatus: "done" }, allowed: NONE },
  { gate: "spec.content.edit", scenario: "spec cancelled", context: { ...OWN, specStatus: "cancelled" }, allowed: NONE },
  { gate: "spec.content.edit", scenario: "spec status unknown", context: OWN, allowed: NONE },
  ...updateOnly("spec.content.edit", { ...OWN, specStatus: "in_review" }),
  { gate: "spec.task.create", scenario: "spec draft", context: { ...OWN, specStatus: "draft" }, allowed: WRITERS },
  { gate: "spec.task.create", scenario: "spec approved", context: { ...OWN, specStatus: "approved" }, allowed: WRITERS },
  { gate: "spec.task.create", scenario: "spec done", context: { ...OWN, specStatus: "done" }, allowed: NONE },
  { gate: "spec.task.create", scenario: "spec cancelled", context: { ...OWN, specStatus: "cancelled" }, allowed: NONE },
  { gate: "spec.task.create", scenario: "spec status unknown", context: OWN, allowed: NONE },
  { gate: "spec.task.create", scenario: "own archived project", context: { ...ARCHIVED, specStatus: "approved" }, allowed: NONE },
  ...createOnly("spec.task.create", { ...OWN, specStatus: "approved" }),
  ...kbCapability("kb.spec-pages", "read"),

  // ---- Task page ----------------------------------------------------------------------------------
  { gate: "task.update", scenario: "own active project", context: OWN, allowed: WRITERS },
  // TaskPage.tsx:81 treats a project that has not loaded yet as active.
  { gate: "task.update", scenario: "project not loaded yet", context: { projectTeamId: undefined }, allowed: WRITERS },
  { gate: "task.update", scenario: "own archived project", context: ARCHIVED, allowed: NONE },
  ...updateOnly("task.update", OWN),
  { gate: "task.fields.edit", scenario: "own active project", context: OWN, allowed: WRITERS },
  { gate: "task.fields.edit", scenario: "own archived project", context: ARCHIVED, allowed: NONE },
  { gate: "task.fields.edit", scenario: "other-team project", context: OTHER, allowed: CROSS_TEAM },
  ...updateOnly("task.fields.edit", OWN),

  // ---- Team (access management) -------------------------------------------------------------------
  { gate: "team.create", scenario: "team page", allowed: ADMIN },
  ...accessAction("team.create", "access_management:insert"),
  // The phone/tablet action bar keeps a non-primary, inert button without insert.
  { gate: "team.create.mobile-action", scenario: "mobile action bar", allowed: ADMIN },
  // No such control on desktop: absent (hidden), never the row's `inert`.
  { gate: "team.create.mobile-action", scenario: "desktop", surface: "desktop", allowed: NONE, absentFor: ALL },
  ...accessAction("team.create.mobile-action", "access_management:insert"),
  { gate: "team.update", scenario: "team page", allowed: ADMIN },
  ...accessAction("team.update", "access_management:update"),
  { gate: "team.users.resend-invite", scenario: "invited user", context: { userStatus: "invited" }, allowed: ADMIN },
  { gate: "team.users.resend-invite", scenario: "pending user", context: { userStatus: "pending" }, allowed: ADMIN },
  { gate: "team.users.resend-invite", scenario: "active user", context: { userStatus: "active" }, allowed: NONE },
  { gate: "team.users.resend-invite", scenario: "user status unknown", allowed: NONE },
  ...accessAction("team.users.resend-invite", "access_management:update", { userStatus: "invited" }),
  { gate: "team.users.deactivate", scenario: "active user", context: { userStatus: "active" }, allowed: ADMIN },
  { gate: "team.users.deactivate", scenario: "inactive user", context: { userStatus: "inactive" }, allowed: NONE },
  ...accessAction("team.users.deactivate", "access_management:update", { userStatus: "active" }),
  { gate: "team.users.activate", scenario: "inactive user", context: { userStatus: "inactive" }, allowed: ADMIN },
  { gate: "team.users.activate", scenario: "suspended user", context: { userStatus: "suspended" }, allowed: ADMIN },
  { gate: "team.users.activate", scenario: "active user", context: { userStatus: "active" }, allowed: NONE },
  ...accessAction("team.users.activate", "access_management:update", { userStatus: "inactive" }),
  // UsersTable.tsx:142 renders Reset MFA only with canUpdate && onResetMfa (Team.tsx:609-610: manage).
  { gate: "team.reset-mfa", scenario: "team page", allowed: ADMIN },
  { gate: "team.reset-mfa", scenario: "select + manage, no update", permissions: onlyAccess("access_management:manage"), allowed: NONE },
  { gate: "team.reset-mfa", scenario: "select + update, no manage", permissions: onlyAccess("access_management:update"), allowed: NONE },
  {
    gate: "team.reset-mfa",
    scenario: "select + update + manage",
    permissions: [...onlyAccess("access_management:update"), "access_management:manage"],
    allowed: ALL,
  },
  // The select lives in the Edit user form (within team.update): without update there is no form at all.
  { gate: "team.access-group.change", scenario: "editing a user", allowed: ADMIN, absentFor: ["viewer", "member", "projects:manage"] },
  { gate: "team.access-group.change", scenario: "manage without update", permissions: onlyAccess("access_management:manage"), allowed: NONE, absentFor: ALL },
  { gate: "team.access-group.change", scenario: "update without manage", permissions: onlyAccess("access_management:update"), allowed: NONE },
  { gate: "team.access-group.change", scenario: "everything but manage", permissions: allBut("access_management:manage"), allowed: NONE },
  {
    gate: "team.access-group.change",
    scenario: "update + manage",
    permissions: [...onlyAccess("access_management:update"), "access_management:manage"],
    allowed: ALL,
  },
  { gate: "team.delete", scenario: "team page", allowed: ADMIN },
  ...accessAction("team.delete", "access_management:delete"),
  { gate: "team.teams.update", scenario: "active team", context: { teamStatus: "active" }, allowed: ADMIN },
  { gate: "team.teams.update", scenario: "inactive team", context: { teamStatus: "inactive" }, allowed: NONE },
  { gate: "team.teams.update", scenario: "team status unknown", allowed: NONE },
  ...accessAction("team.teams.update", "access_management:update", { teamStatus: "active" }),
  { gate: "team.teams.delete", scenario: "active team", context: { teamStatus: "active" }, allowed: ADMIN },
  { gate: "team.teams.delete", scenario: "inactive team", context: { teamStatus: "inactive" }, allowed: NONE },
  ...accessAction("team.teams.delete", "access_management:delete", { teamStatus: "active" }),
  { gate: "team.groups.set-default", scenario: "non-default group", context: { groupIsDefault: false }, allowed: ADMIN },
  { gate: "team.groups.set-default", scenario: "default group", context: { groupIsDefault: true }, allowed: NONE },
  { gate: "team.groups.set-default", scenario: "group default flag unknown", allowed: NONE },
  ...accessAction("team.groups.set-default", "access_management:update", { groupIsDefault: false }),
  // The item lives within team.delete: without delete it is hidden (AccessGroupsList.tsx:124-125), not disabled.
  { gate: "team.groups.delete-enabled", scenario: "non-default group", context: { groupIsDefault: false }, allowed: ADMIN, absentFor: ["viewer", "member", "projects:manage"] },
  { gate: "team.groups.delete-enabled", scenario: "default group", context: { groupIsDefault: true }, allowed: NONE, absentFor: ["viewer", "member", "projects:manage"] },
  { gate: "team.groups.delete-enabled", scenario: "only delete, non-default group", context: { groupIsDefault: false }, permissions: onlyAccess("access_management:delete"), allowed: ALL },
  { gate: "team.groups.delete-enabled", scenario: "only delete, default group", context: { groupIsDefault: true }, permissions: onlyAccess("access_management:delete"), allowed: NONE },
  { gate: "team.groups.delete-enabled", scenario: "everything but delete", context: { groupIsDefault: false }, permissions: allBut("access_management:delete"), allowed: NONE, absentFor: ALL },

  // ---- API catalog --------------------------------------------------------------------------------
  { gate: "api-catalog.manage", scenario: "catalog page", allowed: ADMIN },
  // pages/ApiCatalog.tsx:162 renders the header actions only when `!isMobile`.
  { gate: "api-catalog.manage", scenario: "mobile", surface: "mobile", allowed: NONE, absentFor: ALL },
  { gate: "api-catalog.manage", scenario: "only api_catalog:manage", permissions: ["api_catalog:select", "api_catalog:manage"], allowed: ALL },
  { gate: "api-catalog.manage", scenario: "everything but api_catalog:manage", permissions: allBut("api_catalog:manage"), allowed: NONE },
  { gate: "api-catalog.import", scenario: "catalog page", allowed: WRITERS },
  { gate: "api-catalog.import", scenario: "mobile action bar", surface: "mobile", allowed: WRITERS },
  { gate: "api-catalog.import", scenario: "insert without update", permissions: ["api_catalog:select", "api_catalog:insert"], allowed: ALL },
  { gate: "api-catalog.import", scenario: "update without insert", permissions: ["api_catalog:select", "api_catalog:update"], allowed: NONE },
  { gate: "api-catalog.import.empty-state", scenario: "no APIs yet", allowed: WRITERS },
  { gate: "api-catalog.import.empty-state", scenario: "insert without update", permissions: ["api_catalog:select", "api_catalog:insert"], allowed: ALL },
  { gate: "api-catalog.import.empty-state", scenario: "select only", permissions: ["api_catalog:select"], allowed: NONE },
  { gate: "api-catalog.bulk-status", scenario: "manage page", allowed: WRITERS },
  { gate: "api-catalog.bulk-status", scenario: "update without insert", permissions: ["api_catalog:select", "api_catalog:update"], allowed: ALL },
  { gate: "api-catalog.bulk-status", scenario: "insert without update", permissions: ["api_catalog:select", "api_catalog:insert"], allowed: NONE },
  { gate: "api-catalog.bulk-delete", scenario: "manage page", allowed: ADMIN },
  { gate: "api-catalog.bulk-delete", scenario: "only api_catalog:delete", permissions: ["api_catalog:select", "api_catalog:delete"], allowed: ALL },
  { gate: "api-catalog.bulk-delete", scenario: "everything but api_catalog:delete", permissions: allBut("api_catalog:delete"), allowed: NONE },
  ...(
    [
      ["api-catalog.edit", "api_catalog:update", WRITERS],
      ["api-catalog.delete", "api_catalog:delete", ADMIN],
    ] as const
  ).flatMap(([gate, permission, ownTeam]): GateMatrixCase[] => [
    { gate, scenario: "own-team API", context: { ownerTeamId: MATRIX_TEAMS.own }, allowed: ownTeam },
    { gate, scenario: "other-team API", context: { ownerTeamId: MATRIX_TEAMS.other }, allowed: ADMIN },
    { gate, scenario: `own-team API, only ${permission}`, context: { ownerTeamId: MATRIX_TEAMS.own }, permissions: ["api_catalog:select", permission], allowed: ALL },
    { gate, scenario: `own-team API, everything but ${permission}`, context: { ownerTeamId: MATRIX_TEAMS.own }, permissions: allBut(permission), allowed: NONE },
    // Owned rows fail closed when either team is unknown.
    { gate, scenario: "owner unknown", context: { ownerTeamId: undefined }, allowed: ADMIN },
    { gate, scenario: "no current team", context: { ownerTeamId: MATRIX_TEAMS.own }, noCurrentTeam: true, allowed: ADMIN },
    { gate, scenario: "no current team, owner unknown", context: { ownerTeamId: null }, noCurrentTeam: true, allowed: ADMIN },
    { gate, scenario: "no current team, owner undefined", context: {}, noCurrentTeam: true, allowed: ADMIN },
  ]),

  // ---- Memories: hidden without memories:update -------------------------------------------------------
  ...(["memories.create", "memories.edit", "memories.delete"] as const).flatMap((gate): GateMatrixCase[] => [
    { gate, scenario: "memories list", allowed: WRITERS },
    { gate, scenario: "only memories:update", permissions: ["memories:select", "memories:update"], allowed: ALL },
    { gate, scenario: "everything but memories:update", permissions: allBut("memories:update"), allowed: NONE },
    { gate, scenario: "select only", permissions: ["memories:select"], allowed: NONE },
  ]),

  // ---- Knowledge base: capabilities decide for every role, admin included (BR-06) ----------------
  // v1 lists a space unless its read capability is explicitly false (KbSidebar.tsx:77).
  { gate: "kb.space.listed", scenario: "read granted", context: { kbCapabilities: { read: true } }, allowed: ALL },
  { gate: "kb.space.listed", scenario: "read false", context: { kbCapabilities: { read: false, write: true } }, allowed: NONE },
  { gate: "kb.space.listed", scenario: "capabilities missing", context: { kbCapabilities: null }, allowed: ALL },
  ...kbCapability("kb.page.read", "read"),
  ...kbCapability("kb.page.copy-to-space", "read"),
  ...kbCapability("kb.copy.target", "write"),
  ...kbCapability("kb.page.edit", "write"),
  ...kbCapability("kb.page.title.edit", "write"),
  ...kbCapability("kb.page.history.restore", "write"),
  ...kbCapability("kb.page.create-child", "write"),
  ...kbCapability("kb.tree.reorder", "write"),
  ...kbCapability("kb.space.trash-link", "write"),
  ...kbCapability("kb.space.empty.create", "write"),
  ...kbCapability("kb.page.empty.templates", "write"),
  ...kbCapability("kb.page.presence", "write"),
  ...kbCapability("kb.page.capture", "write"),
  ...kbCapability("kb.palette.create", "write"),
  ...kbCapability("kb.page.delete", "delete"),
  { gate: "kb.page.delete", scenario: "writable, no delete", context: { kbCapabilities: { read: true, write: true, delete: false } }, allowed: NONE },

  // ---- Skills: the live editor's capabilities (SkillEditor.tsx:116-117) ---------------------------
  ...skillCapability("skill.edit", "edit", "detail loading or load error"),
  ...skillCapability("skill.trash", "trash", "load error"),
];

/** `render` when allowed, else the v1 outcome recorded on the row. */
export type MatrixOutcome = "render" | V1Outcome;

/** What a probe reports when a wrapper denies `gate`: the row's v1 outcome. */
export function deniedOutcome(gate: GateId): V1Outcome {
  return gateRow(gate).v1Outcome;
}

export function expectedOutcome(matrixCase: GateMatrixCase, role: MatrixRole): MatrixOutcome {
  if (matrixCase.allowed.includes(role)) return "render";
  return matrixCase.absentFor?.includes(role) ? "hidden" : gateRow(matrixCase.gate).v1Outcome;
}

export interface MatrixResult {
  gate: GateId;
  scenario: string;
  role: MatrixRole;
  expected: MatrixOutcome;
  actual: string;
}

/** Runs `probe` for every case and role; a test asserts `actual === expected` on every result. */
export function runRoleMatrix(
  cases: readonly GateMatrixCase[],
  probe: (matrixCase: GateMatrixCase, role: MatrixRole) => string,
): MatrixResult[] {
  return cases.flatMap((matrixCase) =>
    MATRIX_ROLES.map((role) => ({
      gate: matrixCase.gate,
      scenario: matrixCase.scenario,
      role,
      expected: expectedOutcome(matrixCase, role),
      actual: probe(matrixCase, role),
    })),
  );
}

/**
 * Visible v1 sidebar items per role, hand-derived from the v1 lists and filters:
 * desktop components/layout/AppSidebar.tsx:69-87 (primary = workspace + KB + tools, line 187;
 * secondary = bottom items, line 201; filter line 103-104), mobile components/layout/MobileSidebar.tsx:46-64
 * (Workspace line 150, Tools line 172, Admin lines 179-185; filter lines 77-78).
 */
type V1Sidebar = { desktop: { primary: string[]; secondary: string[] }; mobile: { workspace: string[]; tools: string[]; admin: string[] } };

/** Desktop (AppSidebar.tsx:187 primary, :201 secondary) and mobile (MobileSidebar.tsx:150 Workspace, :172 Tools, :185 Admin), written separately. */
const sidebar = (desktopSecondary: string[], mobileAdmin: string[]): V1Sidebar => ({
  desktop: { primary: ["Dashboard", "My Work", "Projects", "Knowledge base", "Todos", "Memories", "Skills"], secondary: desktopSecondary },
  mobile: { workspace: ["Dashboard", "My Work", "Projects", "Knowledge base"], tools: ["Todos", "Memories", "Skills"], admin: mobileAdmin },
});

/** Every matrix role holds projects:select, skills:select and api_catalog:select; only admin holds access_management:select. */
export const V1_SIDEBAR: Record<MatrixRole, V1Sidebar> = {
  viewer: sidebar(["API Catalog"], ["API Catalog"]),
  member: sidebar(["API Catalog"], ["API Catalog"]),
  "projects:manage": sidebar(["API Catalog"], ["API Catalog"]),
  admin: sidebar(["Team", "API Catalog"], ["Team", "API Catalog"]),
};
