/**
 * Gate inventory (ALY-67: AC-07, BR-06, D-06, D-13): route or action → permission expression → what the screen shows
 * when the expression is false. Written by hand; the role matrix (`testing/roleMatrix.ts`) checks the wrappers against
 * these rows. Ids are never renamed.
 *
 * A `requires` StateRule is an entity status that counts together with the permission. The API decides every action
 * again: these rows only choose what a screen offers.
 */
import type { KbCapabilities } from "@/types/kb.types";
import type { SkillCapability } from "@/types/skills.types";

/** A `module:action` permission string, as served by /api/auth/profile. */
export type Permission = `${string}:${string}`;

/** v1 layouts: `desktop` (AppSidebar, `useIsMobile()` false) and `mobile` (phone and tablet, MobileSidebar). */
export type Surface = "desktop" | "mobile";

/** State conditions v1 adds on top of the permission (see `useCan.ts` for each rule's v1 source). */
export type StateRule =
  | "project-active"
  | "epic-open"
  | "spec-editable"
  | "spec-accepts-tasks"
  | "team-active"
  | "group-not-default"
  | "user-invite-pending"
  | "user-active"
  | "user-inactive";

/** `usePermissions().can(module, action)` on every listed permission (all of them, at least one), plus state rules. */
export interface PermissionExpression {
  type: "permission";
  permissions: readonly [Permission, ...Permission[]];
  requires?: readonly StateRule[];
}

/**
 * Team-owned item (API catalog): `can(permission) && (item team === current team || can(override))`.
 * The current team is `useAuth().team?.id`, as in v1; callers pass `ownerTeamId: api.team_id ?? api.team?.id`.
 * Fails closed when either team is unknown on purpose.
 */
export interface OwnedExpression {
  type: "owned";
  permission: Permission;
  override: Permission;
}

/** `resolveProjectAccess` (lib/projects/permissions.ts) for the project's team, plus state rules. */
export interface ProjectExpression {
  type: "project";
  access: "canCreate" | "canUpdate";
  requires: readonly StateRule[];
}

/**
 * Server capabilities of the thing acted on; role permissions are never read (BR-06). `scope` picks the
 * context field: `kbCapabilities` (KB page or space) or `skillCapabilities` (skill). Allowed when the
 * capability is `true`; with `unknownAllows` (kb.space.listed only), v1's `capabilities?.x !== false`.
 * Skill capabilities: pass undefined when v1 would not read them (skill.edit: while the detail loads or
 * after an error, SkillEditor.tsx:116; skill.trash: after an error only, :117), so the gate denies.
 */
export type CapabilityExpression =
  | { type: "capability"; scope: "kb"; capability: keyof KbCapabilities; unknownAllows?: boolean }
  | { type: "capability"; scope: "skill"; capability: keyof SkillCapability };

export type GateExpression = PermissionExpression | OwnedExpression | ProjectExpression | CapabilityExpression;

/**
 * What v1 shows when the expression is false:
 * - `no-access`: Projects empty state "You don't have access to Projects." (PROJECTS_LABELS.noAccess);
 * - `access-denied`: the Organization inline "Access Denied" panel;
 * - `hidden`: the control is not rendered;
 * - `read-only`: the content renders as a viewer instead of an editor;
 * - `disabled`: the control renders disabled;
 * - `inert`: the control renders (not highlighted) and does nothing.
 */
export type V1Outcome = "no-access" | "access-denied" | "hidden" | "read-only" | "disabled" | "inert";

interface GateRowBase {
  id: string;
  routeOrAction: string;
  /**
   * Layouts where v1 offers the control at all. Elsewhere the control is ABSENT: the wrappers render
   * nothing and report `hidden`, never the row's own `inert` / `disabled` / `read-only` outcome.
   */
  surfaces: readonly Surface[];
  /**
   * Parent control this one lives inside (e.g. a menu item of an Edit form). When the parent gate denies,
   * this control is ABSENT (`hidden`); its own `v1Outcome` applies only once the parent allows.
   */
  within?: string;
}

/** Route rows are guarded by `<RequirePermission>`; KB routes never are (BR-06). */
export interface RouteGateRow extends GateRowBase {
  kind: "route";
  expression: PermissionExpression;
  v1Outcome: "no-access" | "access-denied";
}

export interface ActionGateRow extends GateRowBase {
  kind: "action";
  expression: GateExpression;
  v1Outcome: "hidden" | "read-only" | "disabled" | "inert";
}

export type GateRow = RouteGateRow | ActionGateRow;

const BOTH = ["desktop", "mobile"] as const;
const DESKTOP = ["desktop"] as const;
const MOBILE = ["mobile"] as const;

export const GATES = [
  // ---- Routes -------------------------------------------------------------------------------------
  {
    id: "route.projects",
    surfaces: BOTH,
    kind: "route",
    routeOrAction: "/projects",
    expression: { type: "permission", permissions: ["projects:select"] },
    v1Outcome: "no-access",
  },
  {
    id: "route.project",
    surfaces: BOTH,
    kind: "route",
    routeOrAction: "/projects/:projectKey (tabs overview, specs, tasks, settings)",
    expression: { type: "permission", permissions: ["projects:select"] },
    v1Outcome: "no-access",
  },
  {
    id: "route.epic",
    surfaces: BOTH,
    kind: "route",
    routeOrAction: "/projects/:projectKey/epics/:epicKey",
    expression: { type: "permission", permissions: ["projects:select"] },
    v1Outcome: "no-access",
  },
  {
    id: "route.spec",
    surfaces: BOTH,
    kind: "route",
    routeOrAction: "/projects/:projectKey/specs/:specKey",
    expression: { type: "permission", permissions: ["projects:select"] },
    v1Outcome: "no-access",
  },
  {
    id: "route.task",
    surfaces: BOTH,
    kind: "route",
    routeOrAction: "/projects/:projectKey/tasks/:taskKey",
    expression: { type: "permission", permissions: ["projects:select"] },
    v1Outcome: "no-access",
  },
  {
    id: "route.organization",
    surfaces: BOTH,
    kind: "route",
    routeOrAction: "/organization",
    expression: { type: "permission", permissions: ["organization:manage"] },
    v1Outcome: "access-denied",
  },

  // ---- Navigation outside the nav map (the sidebar items live in nav-permissions.ts) ---------------
  {
    id: "nav.projects-tree",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Sidebar projects tree (projects → epics → specs)",
    expression: { type: "permission", permissions: ["projects:select"] },
    v1Outcome: "hidden",
  },
  {
    id: "user-menu.organization",
    surfaces: DESKTOP,
    kind: "action",
    routeOrAction: "User menu: Organization item",
    expression: { type: "permission", permissions: ["organization:manage"] },
    v1Outcome: "hidden",
  },

  // ---- Projects list ------------------------------------------------------------------------------
  {
    id: "projects.create",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Projects list: New project (header, phone header, empty state)",
    expression: { type: "project", access: "canCreate", requires: [] },
    v1Outcome: "hidden",
  },
  {
    id: "projects.card-actions",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Projects list: card menu (Open, Archive / Unarchive)",
    expression: { type: "project", access: "canUpdate", requires: [] },
    v1Outcome: "hidden",
  },

  // ---- Project page and tabs ----------------------------------------------------------------------
  {
    id: "project.archive",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Project header: actions menu (Archive / Unarchive)",
    expression: { type: "project", access: "canUpdate", requires: [] },
    v1Outcome: "hidden",
  },
  {
    id: "project.details.edit",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Project settings: details form (name, description)",
    expression: { type: "project", access: "canUpdate", requires: ["project-active"] },
    v1Outcome: "read-only",
  },
  {
    id: "project.apps.create",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Project settings: add app",
    expression: { type: "project", access: "canCreate", requires: ["project-active"] },
    v1Outcome: "hidden",
  },
  {
    id: "project.apps.update",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Project settings: app row actions",
    expression: { type: "project", access: "canUpdate", requires: ["project-active"] },
    v1Outcome: "hidden",
  },
  {
    id: "project.danger-zone",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Project settings: danger zone (archive / unarchive)",
    expression: { type: "project", access: "canUpdate", requires: [] },
    v1Outcome: "hidden",
  },
  {
    id: "project.epic.create",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Project overview: New epic",
    expression: { type: "project", access: "canCreate", requires: ["project-active"] },
    v1Outcome: "hidden",
  },
  {
    id: "project.spec.create",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Project specs tab: New spec",
    expression: { type: "project", access: "canCreate", requires: ["project-active"] },
    v1Outcome: "hidden",
  },
  {
    id: "project.spec.update",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Project specs tab: row actions and board drag (specRowActions, specDropTargets)",
    expression: { type: "project", access: "canUpdate", requires: ["project-active"] },
    v1Outcome: "hidden",
  },
  {
    id: "project.task.create",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Project tasks tab: New task",
    expression: { type: "project", access: "canCreate", requires: ["project-active"] },
    v1Outcome: "hidden",
  },
  {
    id: "project.task.update",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Project tasks tab and task drawer: task actions, drag, assign and list bulk actions (resolveTaskActions)",
    expression: { type: "project", access: "canUpdate", requires: ["project-active"] },
    v1Outcome: "hidden",
  },

  // ---- Epic page ----------------------------------------------------------------------------------
  {
    id: "epic.update",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Epic page: Cancel / Reopen (resolveEpicActions) and task drawer",
    expression: { type: "project", access: "canUpdate", requires: ["project-active"] },
    v1Outcome: "hidden",
  },
  {
    id: "epic.title.edit",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Epic header: Edit title (menu item and inline title editor)",
    expression: { type: "project", access: "canUpdate", requires: ["project-active", "epic-open"] },
    v1Outcome: "hidden",
  },
  {
    id: "epic.description.edit",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Epic page: description editor, Edit button and Edit description menu item",
    expression: { type: "project", access: "canUpdate", requires: ["project-active", "epic-open"] },
    v1Outcome: "read-only",
  },
  {
    id: "epic.spec.create",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Epic page: + Spec",
    expression: { type: "project", access: "canCreate", requires: ["project-active", "epic-open"] },
    v1Outcome: "hidden",
  },

  // ---- Spec page ----------------------------------------------------------------------------------
  {
    id: "spec.update",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Spec page: state actions (resolveSpecActions; copy link stays), links, comment resolve, task drawer",
    expression: { type: "project", access: "canUpdate", requires: ["project-active"] },
    v1Outcome: "hidden",
  },
  {
    id: "spec.content.edit",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Spec page: header and content editing, history revert, epic field",
    expression: { type: "project", access: "canUpdate", requires: ["project-active", "spec-editable"] },
    v1Outcome: "read-only",
  },
  {
    id: "spec.task.create",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Spec page: New task (tasks panel, coverage panel)",
    expression: { type: "project", access: "canCreate", requires: ["project-active", "spec-accepts-tasks"] },
    v1Outcome: "hidden",
  },
  {
    id: "kb.spec-pages",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Spec page: KB pages that mention the spec (pass `{ read: !useKbSpecPages(specId).forbidden }`)",
    expression: { type: "capability", scope: "kb", capability: "read" },
    v1Outcome: "hidden",
  },

  // ---- Task page ----------------------------------------------------------------------------------
  {
    id: "task.update",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Task page and drawer: task actions (resolveTaskActions)",
    expression: { type: "project", access: "canUpdate", requires: ["project-active"] },
    v1Outcome: "hidden",
  },
  {
    id: "task.fields.edit",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Task page and drawer: editable fields (taskEditableFields; read-only otherwise)",
    expression: { type: "project", access: "canUpdate", requires: ["project-active"] },
    v1Outcome: "read-only",
  },

  // ---- Team (access management) -------------------------------------------------------------------
  {
    id: "team.create",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Team: Invite user / New team / New group (desktop header, mobile stat drawers)",
    expression: { type: "permission", permissions: ["access_management:insert"] },
    v1Outcome: "hidden",
  },
  {
    id: "team.create.mobile-action",
    surfaces: MOBILE,
    kind: "action",
    routeOrAction: "Team: phone/tablet action bar primary button (Invite / New Team / New Group)",
    expression: { type: "permission", permissions: ["access_management:insert"] },
    v1Outcome: "inert",
  },
  {
    id: "team.update",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Team: Edit user, Edit permissions of an access group",
    expression: { type: "permission", permissions: ["access_management:update"] },
    v1Outcome: "hidden",
  },
  {
    id: "team.users.resend-invite",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Team: Resend invite (pending or invited users)",
    expression: { type: "permission", permissions: ["access_management:update"], requires: ["user-invite-pending"] },
    v1Outcome: "hidden",
  },
  {
    id: "team.users.deactivate",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Team: Deactivate (active users)",
    expression: { type: "permission", permissions: ["access_management:update"], requires: ["user-active"] },
    v1Outcome: "hidden",
  },
  {
    id: "team.users.activate",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Team: Activate (inactive or suspended users)",
    expression: { type: "permission", permissions: ["access_management:update"], requires: ["user-inactive"] },
    v1Outcome: "hidden",
  },
  {
    id: "team.reset-mfa",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Team: Reset MFA on a user (menu, context menu, phone action sheet)",
    // onResetMfa only with manage (Team.tsx:609), rendered only with canUpdate && onResetMfa.
    expression: { type: "permission", permissions: ["access_management:update", "access_management:manage"] },
    v1Outcome: "hidden",
  },
  {
    id: "team.access-group.change",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Team: user form access group select when editing (the form opens from Edit user)",
    within: "team.update",
    expression: { type: "permission", permissions: ["access_management:manage"] },
    v1Outcome: "disabled",
  },
  {
    id: "team.delete",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Team: Remove user, Delete group item (rendered; see team.groups.delete-enabled)",
    expression: { type: "permission", permissions: ["access_management:delete"] },
    v1Outcome: "hidden",
  },
  {
    id: "team.teams.update",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Team: Edit team (active teams only; inactive teams have no actions)",
    expression: { type: "permission", permissions: ["access_management:update"], requires: ["team-active"] },
    v1Outcome: "hidden",
  },
  {
    id: "team.teams.delete",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Team: Delete team (active teams only)",
    expression: { type: "permission", permissions: ["access_management:delete"], requires: ["team-active"] },
    v1Outcome: "hidden",
  },
  {
    id: "team.groups.set-default",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Team: Set as default (non-default access groups)",
    expression: { type: "permission", permissions: ["access_management:update"], requires: ["group-not-default"] },
    v1Outcome: "hidden",
  },
  {
    id: "team.groups.delete-enabled",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Team: Delete group enabled (the item exists with delete; the default group's renders disabled)",
    within: "team.delete",
    expression: { type: "permission", permissions: ["access_management:delete"], requires: ["group-not-default"] },
    v1Outcome: "disabled",
  },

  // ---- API catalog --------------------------------------------------------------------------------
  {
    id: "api-catalog.manage",
    surfaces: DESKTOP,
    kind: "action",
    routeOrAction: "API catalog: Manage button",
    expression: { type: "permission", permissions: ["api_catalog:manage"] },
    v1Outcome: "hidden",
  },
  {
    id: "api-catalog.import",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "API catalog: Import API (list and manage pages, mobile action)",
    expression: { type: "permission", permissions: ["api_catalog:insert"] },
    v1Outcome: "hidden",
  },
  {
    id: "api-catalog.import.empty-state",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "API catalog: \"Import your first API\" in the empty state",
    expression: { type: "permission", permissions: ["api_catalog:insert"] },
    v1Outcome: "hidden",
  },
  {
    id: "api-catalog.bulk-status",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "API catalog manage: bulk Change status",
    expression: { type: "permission", permissions: ["api_catalog:update"] },
    v1Outcome: "hidden",
  },
  {
    id: "api-catalog.bulk-delete",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "API catalog manage: bulk Delete",
    expression: { type: "permission", permissions: ["api_catalog:delete"] },
    v1Outcome: "hidden",
  },
  {
    id: "api-catalog.edit",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "API catalog: Edit an API (view page button and mobile action, edit page Save, manage rows)",
    expression: { type: "owned", permission: "api_catalog:update", override: "api_catalog:manage" },
    v1Outcome: "hidden",
  },
  {
    id: "api-catalog.delete",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "API catalog manage: Delete an API (row)",
    expression: { type: "owned", permission: "api_catalog:delete", override: "api_catalog:manage" },
    v1Outcome: "hidden",
  },
  // ---- Memories: write controls (ALY-127; edit and delete also need the row's `owned` flag, read by the screen) ----
  {
    id: "memories.create",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Memories: New memory (list and dashboard actions, create sheet)",
    expression: { type: "permission", permissions: ["memories:update"] },
    v1Outcome: "hidden",
  },
  {
    id: "memories.edit",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Memories: Edit a memory (card menu, detail sheet)",
    expression: { type: "permission", permissions: ["memories:update"] },
    v1Outcome: "hidden",
  },
  {
    id: "memories.delete",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Memories: Delete a memory (card menu, detail sheet)",
    expression: { type: "permission", permissions: ["memories:update"] },
    v1Outcome: "hidden",
  },

  // ---- Knowledge base: server capabilities only, never the generic no-access state (BR-06) --------
  {
    id: "kb.space.listed",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "KB: a space in the sidebar, command palette and copy targets",
    expression: { type: "capability", scope: "kb", capability: "read", unknownAllows: true },
    v1Outcome: "hidden",
  },
  {
    id: "kb.page.read",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "KB page: right rail, rail toggle, history",
    expression: { type: "capability", scope: "kb", capability: "read" },
    v1Outcome: "hidden",
  },
  {
    id: "kb.page.copy-to-space",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "KB: Copy to space (node menu, page header)",
    expression: { type: "capability", scope: "kb", capability: "read" },
    v1Outcome: "hidden",
  },
  {
    id: "kb.copy.target",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "KB copy dialog: a target space is offered (its tree capabilities)",
    expression: { type: "capability", scope: "kb", capability: "write" },
    v1Outcome: "hidden",
  },
  {
    id: "kb.page.edit",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "KB page: editor (read-only viewer otherwise) and page-link picker",
    expression: { type: "capability", scope: "kb", capability: "write" },
    v1Outcome: "read-only",
  },
  {
    id: "kb.page.title.edit",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "KB page: title input (plain heading otherwise)",
    expression: { type: "capability", scope: "kb", capability: "write" },
    v1Outcome: "read-only",
  },
  {
    id: "kb.page.history.restore",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "KB page history: Restore a version",
    expression: { type: "capability", scope: "kb", capability: "write" },
    v1Outcome: "hidden",
  },
  {
    id: "kb.page.create-child",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "KB sidebar: add subpage",
    expression: { type: "capability", scope: "kb", capability: "write" },
    v1Outcome: "hidden",
  },
  {
    id: "kb.tree.reorder",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "KB sidebar: drag handle and drop to move a page",
    expression: { type: "capability", scope: "kb", capability: "write" },
    v1Outcome: "hidden",
  },
  {
    id: "kb.space.trash-link",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "KB sidebar: Trash link of the current space",
    expression: { type: "capability", scope: "kb", capability: "write" },
    v1Outcome: "hidden",
  },
  {
    id: "kb.space.empty.create",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "KB empty space: New page and starter buttons (read-only message otherwise)",
    expression: { type: "capability", scope: "kb", capability: "write" },
    v1Outcome: "hidden",
  },
  {
    id: "kb.page.empty.templates",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "KB empty page: template chips",
    expression: { type: "capability", scope: "kb", capability: "write" },
    v1Outcome: "hidden",
  },
  {
    id: "kb.page.presence",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "KB page: presence (who is editing)",
    expression: { type: "capability", scope: "kb", capability: "write" },
    v1Outcome: "hidden",
  },
  {
    id: "kb.page.capture",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "KB personal page: meeting capture chip",
    expression: { type: "capability", scope: "kb", capability: "write" },
    v1Outcome: "hidden",
  },
  {
    id: "kb.palette.create",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "KB command palette: Create page row (target space tree capabilities)",
    expression: { type: "capability", scope: "kb", capability: "write" },
    v1Outcome: "hidden",
  },
  {
    id: "kb.page.delete",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "KB: delete page (node menu, page header)",
    expression: { type: "capability", scope: "kb", capability: "delete" },
    v1Outcome: "hidden",
  },

  // ---- Skills: the live screen is pages/Skills.tsx → SkillsLibrary + SkillEditor ---------------------
  // (SkillDetailSheet.tsx and ClaudeDistributionSection.tsx are not mounted anywhere in v1.)
  {
    id: "skill.edit",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Skill editor: Edit button and Restore revision (pass the loaded detail's capabilities)",
    expression: { type: "capability", scope: "skill", capability: "edit" },
    v1Outcome: "hidden",
  },
  {
    id: "skill.trash",
    surfaces: BOTH,
    kind: "action",
    routeOrAction: "Skill editor: Move to trash (more menu)",
    expression: { type: "capability", scope: "skill", capability: "trash" },
    v1Outcome: "hidden",
  },
] as const satisfies readonly GateRow[];

export type GateId = (typeof GATES)[number]["id"];
export type RouteGateId = Extract<(typeof GATES)[number], { kind: "route" }>["id"];
export type ProjectGateId = Extract<(typeof GATES)[number], { expression: { type: "project" } }>["id"];

const GATE_BY_ID = new Map<string, GateRow>(GATES.map((row) => [row.id, row]));

/** The inventory row of `id`; throws on an unknown id. */
export function gateRow(id: GateId): GateRow {
  const row = GATE_BY_ID.get(id);
  if (!row) throw new Error(`Unknown access gate "${id}"`);
  return row;
}
