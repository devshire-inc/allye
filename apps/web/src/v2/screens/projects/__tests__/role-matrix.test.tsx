import { render, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PROJECTS_LABELS } from "@/lib/projects/labels";
import { GATES, RequirePermission, useCan, useCanProject, type GateId, type ProjectGateId, type RouteGateId } from "@v2/access";
import {
  GATE_MATRIX,
  MATRIX_ROLES,
  MATRIX_TEAMS,
  caseAuth,
  caseSurface,
  deniedOutcome,
  roleAuth,
  runRoleMatrix,
  type GateMatrixCase,
  type MatrixRole,
} from "@v2/access/testing";

// Role matrix of the Projects area (ALY-72.1: AC-13, AC-16, BR-01, D-04).
// Expected results below are HAND-DERIVED from v1; they are
// never computed from the v2 wrappers.

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
const mockIsMobile = vi.fn(() => false);
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mockIsMobile() }));

const USER = { id: "matrix-user" };

function signInAs(role: MatrixRole) {
  mockUseAuth.mockReturnValue({ ...roleAuth(role), user: USER });
}

function signInWith(permissions: string[]) {
  mockUseAuth.mockReturnValue({ ...roleAuth("viewer"), permissions, user: USER });
}

function signInFor(c: GateMatrixCase, role: MatrixRole) {
  mockUseAuth.mockReturnValue({ ...caseAuth(c, role), user: USER });
  mockIsMobile.mockReturnValue(caseSurface(c) === "mobile");
}

beforeEach(() => {
  vi.clearAllMocks();
  mockIsMobile.mockReturnValue(false);
});

// ---- The Projects rows of the gate inventory -------------------------------------------------------

const ROUTE_GATES = ["route.projects", "route.project", "route.epic", "route.spec", "route.task"] as const satisfies readonly RouteGateId[];

/** Project-scoped action rows (GATES order, `kb.spec-pages` aside). */
const PROJECT_ACTIONS = [
  "projects.create",
  "projects.card-actions",
  "project.archive",
  "project.details.edit",
  "project.apps.create",
  "project.apps.update",
  "project.danger-zone",
  "project.epic.create",
  "project.spec.create",
  "project.spec.update",
  "project.task.create",
  "project.task.update",
  "epic.update",
  "epic.title.edit",
  "epic.description.edit",
  "epic.spec.create",
  "spec.update",
  "spec.content.edit",
  "spec.task.create",
  "task.update",
  "task.fields.edit",
] as const satisfies readonly ProjectGateId[];

const AREA_IDS: readonly GateId[] = [...ROUTE_GATES, ...PROJECT_ACTIONS, "kb.spec-pages"];

const OWN_ACTIVE = { projectTeamId: MATRIX_TEAMS.own, projectStatus: "active" } as const;
const OWN_ARCHIVED = { projectTeamId: MATRIX_TEAMS.own, projectStatus: "archived" } as const;
const OTHER_ACTIVE = { projectTeamId: MATRIX_TEAMS.other, projectStatus: "active" } as const;
/** A planned epic and a draft spec: every state rule of the inventory is satisfied. */
const OPEN_STATE = { epicStatus: "planned", specStatus: "draft" } as const;

const WRITERS: readonly MatrixRole[] = ["member", "projects:manage", "admin"];
const CROSS_TEAM: readonly MatrixRole[] = ["projects:manage", "admin"];

type Scope = Pick<Parameters<typeof useCanProject>[0], "projectTeamId" | "projectStatus">;
type State = { epicStatus?: "planned" | "in_progress" | "done" | "cancelled"; specStatus?: "draft" | "in_review" | "approved" | "in_progress" | "done" | "cancelled" };

/** The Projects action rows `role` is offered in `scope` with `state`, through the one project-access hook. */
function visibleActions(role: MatrixRole, scope: Scope, state: State): readonly ProjectGateId[] {
  signInAs(role);
  const { result, unmount } = renderHook(() => {
    const access = useCanProject(scope);
    return PROJECT_ACTIONS.filter((id) => access.can(id, state));
  });
  unmount();
  return result.current;
}

function routeOutcome(gate: RouteGateId): string {
  const view = render(
    <RequirePermission gate={gate}>
      <span data-testid="screen" />
    </RequirePermission>,
  );
  const outcome = view.container.querySelector("[data-access-outcome]")?.getAttribute("data-access-outcome");
  const rendered = view.queryByTestId("screen") !== null;
  view.unmount();
  return rendered ? "render" : (outcome ?? "nothing");
}

/** One probe for every Projects matrix case: the wrapper the screens use for that kind of row. */
function probe(c: GateMatrixCase, role: MatrixRole): string {
  signInFor(c, role);
  const row = GATES.find((r) => r.id === c.gate);
  if (!row) throw new Error(`Unknown gate ${c.gate}`);
  if (row.kind === "route") return routeOutcome(c.gate as RouteGateId);
  const context = { projectTeamId: undefined, projectStatus: undefined, ...c.context };
  const { result, unmount } = renderHook(() => {
    // Both hooks always run; project rows are read through `useCanProject`, as the screens do.
    const access = useCanProject({ projectTeamId: context.projectTeamId, projectStatus: context.projectStatus });
    const viaCan = useCan(c.gate as ProjectGateId, context);
    return row.expression.type === "project"
      ? access.can(c.gate as ProjectGateId, { epicStatus: context.epicStatus, specStatus: context.specStatus })
      : viaCan;
  });
  unmount();
  return result.current ? "render" : deniedOutcome(c.gate);
}

describe("Projects gate inventory", () => {

  it("has a role-matrix case for every Projects row", () => {
    const covered = new Set(GATE_MATRIX.map((c) => c.gate));
    expect(AREA_IDS.filter((id) => !covered.has(id))).toEqual([]);
  });
});

describe("Projects role matrix (AC-13, BR-01)", () => {
  it("each role sees exactly the gate-inventory actions of the Projects area", () => {
    // Own-team active project with an open epic and an editable spec: every state rule is satisfied.
    expect(visibleActions("viewer", OWN_ACTIVE, OPEN_STATE)).toEqual([]);
    for (const role of WRITERS) expect(visibleActions(role, OWN_ACTIVE, OPEN_STATE), role).toEqual([...PROJECT_ACTIONS]);

    // Every recorded v1 case, every role: the wrapper the screens use gives the hand-derived outcome.
    const cases = GATE_MATRIX.filter((c) => AREA_IDS.includes(c.gate));
    expect(cases.length).toBeGreaterThan(0);
    const results = runRoleMatrix(cases, probe);
    expect(results.length).toBe(cases.length * MATRIX_ROLES.length);
    expect(results.filter((r) => r.actual !== r.expected)).toEqual([]);
  });

  it("project state rules follow the inventory", () => {
    // Archived: only the rows v1 does not tie to an active project (Archive / Unarchive, New project, card menu).
    const archivedOnly = ["projects.create", "projects.card-actions", "project.archive", "project.danger-zone"];
    expect(visibleActions("viewer", OWN_ARCHIVED, OPEN_STATE)).toEqual([]);
    for (const role of WRITERS) expect(visibleActions(role, OWN_ARCHIVED, OPEN_STATE), role).toEqual(archivedOnly);

    // Another team's project needs projects:manage (lib/projects/permissions.ts).
    expect(visibleActions("member", OTHER_ACTIVE, OPEN_STATE)).toEqual([]);
    for (const role of CROSS_TEAM) expect(visibleActions(role, OTHER_ACTIVE, OPEN_STATE), role).toEqual([...PROJECT_ACTIONS]);
  });

  it("epic state rules follow the inventory", () => {
    const editsAndSpecs = ["epic.title.edit", "epic.description.edit", "epic.spec.create"];
    const cancelled = PROJECT_ACTIONS.filter((id) => !editsAndSpecs.includes(id));
    for (const role of WRITERS) {
      expect(visibleActions(role, OWN_ACTIVE, { ...OPEN_STATE, epicStatus: "cancelled" }), role).toEqual(cancelled);
      expect(visibleActions(role, OWN_ACTIVE, { ...OPEN_STATE, epicStatus: "in_progress" }), role).toEqual([...PROJECT_ACTIONS]);
      // v1 always knows the epic status on its page; an unknown one fails closed.
      expect(visibleActions(role, OWN_ACTIVE, { specStatus: "draft" }), role).toEqual(cancelled);
    }
  });

  it("spec state rules follow the inventory", () => {
    const contentAndTasks = ["spec.content.edit", "spec.task.create"];
    const closed = PROJECT_ACTIONS.filter((id) => !contentAndTasks.includes(id));
    for (const role of WRITERS) {
      expect(visibleActions(role, OWN_ACTIVE, { ...OPEN_STATE, specStatus: "done" }), role).toEqual(closed);
      expect(visibleActions(role, OWN_ACTIVE, { ...OPEN_STATE, specStatus: "cancelled" }), role).toEqual(closed);
      expect(visibleActions(role, OWN_ACTIVE, { ...OPEN_STATE, specStatus: "in_review" }), role).toEqual([...PROJECT_ACTIONS]);
      expect(visibleActions(role, OWN_ACTIVE, { ...OPEN_STATE, specStatus: "approved" }), role).toEqual([...PROJECT_ACTIONS]);
      expect(visibleActions(role, OWN_ACTIVE, { ...OPEN_STATE, specStatus: "in_progress" }), role).toEqual([...PROJECT_ACTIONS]);
    }
  });

  it("the KB pages panel follows the server capability for every role", () => {
    const panel = (role: MatrixRole, kbCapabilities: { read?: boolean } | null) => {
      signInAs(role);
      return renderHook(() => useCan("kb.spec-pages", { kbCapabilities })).result.current;
    };
    for (const role of MATRIX_ROLES) {
      expect(panel(role, { read: true }), role).toBe(true);
      // KB_FORBIDDEN / 403 hides the panel for everyone, admin included (BR-06).
      expect(panel(role, { read: false }), role).toBe(false);
      expect(panel(role, null), role).toBe(false);
    }
  });

  it("guarded Projects routes render the v1 no-access state without projects:select", () => {
    signInWith([]);
    for (const gate of ROUTE_GATES) {
      const view = render(
        <RequirePermission gate={gate}>
          <span data-testid="screen" />
        </RequirePermission>,
      );
      expect(view.queryByTestId("screen"), gate).toBeNull();
      expect(view.getByRole("status"), gate).toHaveTextContent(PROJECTS_LABELS.noAccess);
      expect(view.container.querySelector("[data-access-outcome]")?.getAttribute("data-access-outcome"), gate).toBe("no-access");
      view.unmount();
    }
    for (const role of MATRIX_ROLES) {
      signInAs(role);
      for (const gate of ROUTE_GATES) expect(routeOutcome(gate), `${role} ${gate}`).toBe("render");
    }
  });

  it("lifecycle action lists follow the update gates for each role", () => {
    const draftSpec = { status: "draft" as const, content: "# Spec", current_version: 1, approvals: [], open_items: [] };
    const todoTask = { status: "todo" as const, blocked: false, blocked_by: [], spec: { id: "s1", key: "ALY-1", title: "Spec", status: "approved" as const } };
    for (const role of MATRIX_ROLES) {
      signInAs(role);
      const access = renderHook(() => useCanProject(OWN_ACTIVE)).result.current;
      const writer = role !== "viewer";
      expect(access.specActions(draftSpec).map((a) => a.id), role).toEqual(writer ? ["submit", "edit", "cancel", "copy-link"] : ["copy-link"]);
      expect(access.specRowActions("draft"), role).toEqual(writer ? ["submit", "edit", "cancel"] : []);
      expect(access.epicActions({ status: "planned" }).map((a) => a.id), role).toEqual(writer ? ["cancel"] : []);
      expect(access.taskActions(todoTask).map((a) => a.id), role).toEqual(writer ? ["start", "cancel"] : []);
    }
  });

  it("ungated v1 controls are not given a gate", () => {
    // Copy link, Open, the KB link, app chips, J / K, filters and the comment and attachment controls have no
    // inventory row: every signed-in user sees them.
    expect(AREA_IDS.filter((id) => /comment|attachment|copy|link|open|history|kb\.page|filter/.test(id))).toEqual([]);
    expect(GATES.filter((row) => /comment|attachment/i.test(row.id))).toEqual([]);
  });
});
