import { describe, it, expect, expectTypeOf, vi, beforeEach } from "vitest";
import { render, renderHook } from "@testing-library/react";
import type { ComponentProps, ReactNode } from "react";
import { PROJECTS_LABELS } from "@/lib/projects/labels";
import { gateRow } from "../gates";
import {
  Can,
  GATES,
  RequirePermission,
  useCan,
  useCanProject,
  type GateId,
  type ProjectGateContext,
  type ProjectGateId,
  type RouteGateId,
} from "@v2/access";
import {
  GATE_MATRIX,
  MATRIX_ROLES,
  MATRIX_TEAMS,
  caseAuth,
  caseSurface,
  deniedOutcome,
  expectedOutcome,
  roleAuth,
  runRoleMatrix,
  type GateMatrixCase,
  type MatrixRole,
} from "@v2/access/testing";

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
const mockIsMobile = vi.fn(() => false);
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mockIsMobile() }));

function signInAs(role: MatrixRole) {
  mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { id: "matrix-user" } });
}

function signInFor(c: GateMatrixCase, role: MatrixRole) {
  mockUseAuth.mockReturnValue({ ...caseAuth(c, role), user: { id: "matrix-user" } });
  mockIsMobile.mockReturnValue(caseSurface(c) === "mobile");
}

function signInWith(permissions: string[]) {
  mockUseAuth.mockReturnValue({ ...roleAuth("viewer"), permissions, user: { id: "matrix-user" } });
}

const isRoute = (c: GateMatrixCase) => gateRow(c.gate).kind === "route";
const isProject = (c: GateMatrixCase) => gateRow(c.gate).expression.type === "project";

// ---- Probes: mount one wrapper as `role` and report the outcome it produced ----------------------

function probeUseCan(c: GateMatrixCase, role: MatrixRole): string {
  signInFor(c, role);
  // A matrix case holds any gate: call through the project overload (one implementation for every row).
  const { result, unmount } = renderHook(() =>
    useCan(c.gate as ProjectGateId, { projectTeamId: undefined, projectStatus: undefined, ...c.context }),
  );
  unmount();
  return result.current ? "render" : "denied";
}

function probeCan(c: GateMatrixCase, role: MatrixRole): string {
  signInFor(c, role);
  const gateProps = { gate: c.gate, context: { projectTeamId: undefined, projectStatus: undefined, ...c.context } } as ComponentProps<typeof Can>;
  const view = render(
    <Can {...gateProps} fallback={<span data-testid="denied" />}>
      <span data-testid="granted" />
    </Can>,
  );
  const granted = view.queryByTestId("granted") !== null;
  const denied = view.queryByTestId("denied") !== null;
  view.unmount();
  if (granted && !denied) return "render";
  if (denied && !granted) return deniedOutcome(c.gate);
  // Nothing at all: the control is absent in v1 here (parent gate denied or another surface).
  if (!granted && !denied) return "hidden";
  return "inconsistent (children and fallback)";
}

function probeUseCanProject(c: GateMatrixCase, role: MatrixRole): string {
  signInFor(c, role);
  const { projectTeamId, projectStatus, epicStatus, specStatus } = c.context ?? {};
  const { result, unmount } = renderHook(() =>
    useCanProject({ projectTeamId, projectStatus }).can(c.gate as ProjectGateId, { epicStatus, specStatus }),
  );
  unmount();
  return result.current ? "render" : "denied";
}

function renderGuarded(gate: RouteGateId) {
  const screenSpy = vi.fn((): ReactNode => <span data-testid="gated-screen" />);
  function GatedScreen() {
    return <>{screenSpy()}</>;
  }
  const view = render(
    <RequirePermission gate={gate}>
      <GatedScreen />
    </RequirePermission>,
  );
  return { view, screenSpy };
}

function probeRequirePermission(c: GateMatrixCase, role: MatrixRole): string {
  signInFor(c, role);
  const { view, screenSpy } = renderGuarded(c.gate as RouteGateId);
  const outcome = view.container.querySelector("[data-access-outcome]")?.getAttribute("data-access-outcome");
  const rendered = screenSpy.mock.calls.length > 0;
  view.unmount();
  if (rendered && !outcome) return "render";
  if (!rendered && outcome) return outcome;
  return `inconsistent (screen rendered=${rendered}, outcome=${outcome})`;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockIsMobile.mockReturnValue(false);
});

describe("gate inventory (D-13)", () => {
  it("has unique ids, a route or action, an expression and a v1 outcome on every row", () => {
    const ids = GATES.map((row) => row.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const row of GATES) {
      expect(row.routeOrAction, row.id).not.toBe("");
      expect(row.expression, row.id).toBeDefined();
      expect(row.v1Outcome, row.id).toBeDefined();
    }
  });

  it("records the v1 surfaces of every row; desktop-only and mobile-only controls are pinned (a change is a decision)", () => {
    for (const row of GATES) {
      expect(row.surfaces.length, row.id).toBeGreaterThan(0);
      for (const surface of row.surfaces) expect(["desktop", "mobile"], row.id).toContain(surface);
    }
    const only = (surface: string) => GATES.filter((row) => row.surfaces.length === 1 && row.surfaces[0] === surface).map((row) => row.id);
    expect(only("desktop")).toEqual(["user-menu.organization", "api-catalog.manage"]);
    expect(only("mobile")).toEqual(["team.create.mobile-action"]);
  });

  it("pins every row's v1 outcome (hand-written table; every action row not listed is hidden)", () => {
    const pinned: Record<string, string[]> = {
      "no-access": ["route.projects", "route.project", "route.epic", "route.spec", "route.task"],
      "access-denied": ["route.organization"],
      "read-only": ["project.details.edit", "epic.description.edit", "spec.content.edit", "task.fields.edit", "kb.page.edit", "kb.page.title.edit"],
      disabled: ["team.access-group.change", "team.groups.delete-enabled"],
      inert: ["team.create.mobile-action"],
    };
    const listed = new Set(Object.values(pinned).flat());
    const table = Object.fromEntries(GATES.map((row) => [row.id, row.v1Outcome]));
    for (const [outcome, ids] of Object.entries(pinned)) for (const id of ids) expect(table[id], id).toBe(outcome);
    expect(GATES.filter((row) => !listed.has(row.id) && row.v1Outcome !== "hidden").map((row) => row.id)).toEqual([]);
  });

  it("nests only the v1 controls that live inside another one", () => {
    const nested = GATES.filter((row) => "within" in row && row.within).map((row) => [row.id, "within" in row ? row.within : null]);
    expect(nested).toEqual([
      ["team.access-group.change", "team.update"],
      ["team.groups.delete-enabled", "team.delete"],
    ]);
  });

  it("derives skill rows from the live Skills screen only (pages/Skills.tsx → SkillsLibrary + SkillEditor)", () => {
    expect(GATES.filter((row) => row.id.startsWith("skill.")).map((row) => row.id)).toEqual(["skill.edit", "skill.trash"]);
  });

  it("lets only kb.space.listed treat unknown capabilities as allowed", () => {
    const permissive = GATES.filter((row) => row.expression.type === "capability" && "unknownAllows" in row.expression && row.expression.unknownAllows);
    expect(permissive.map((row) => row.id)).toEqual(["kb.space.listed"]);
  });

  it("has at least one role-matrix case for every row, and no case for an unknown gate", () => {
    const covered = new Set(GATE_MATRIX.map((c) => c.gate));
    expect(GATES.filter((row) => !covered.has(row.id)).map((row) => row.id)).toEqual([]);
    expect([...covered].filter((id) => !GATES.some((row) => row.id === id))).toEqual([]);
  });

  it("rejects an unknown gate id with a clear error", () => {
    signInAs("admin");
    const unknown = "no.such.gate" as string as GateId;
    expect(() => gateRow(unknown)).toThrow('Unknown access gate "no.such.gate"');
    expect(() => renderHook(() => useCan(unknown as ProjectGateId, { projectTeamId: undefined, projectStatus: undefined }))).toThrow('Unknown access gate "no.such.gate"');
    expect(() => expectedOutcome({ gate: unknown, scenario: "x", allowed: [] }, "viewer")).toThrow('Unknown access gate "no.such.gate"');
  });
});

describe("role matrix: wrappers reproduce the recorded v1 outcome (AC-07)", () => {
  // Boolean wrappers report a decision ("render" / "denied"); <Can> and <RequirePermission> report the outcome.
  const decision = (outcome: string) => (outcome === "render" ? "render" : "denied");
  const wrappers: [string, (c: GateMatrixCase, role: MatrixRole) => string, (c: GateMatrixCase) => boolean, (expected: string) => string][] = [
    ["useCan", probeUseCan, () => true, decision],
    ["<Can>", probeCan, () => true, (expected) => expected],
    ["useCanProject", probeUseCanProject, isProject, decision],
    ["<RequirePermission>", probeRequirePermission, isRoute, (expected) => expected],
  ];

  // One test per wrapper and applicable inventory case, all four roles inside: the time per test stays flat
  // as the screens specs add rows, and a mismatch names its wrapper, gate and scenario.
  describe.each(wrappers)("%s", (_name, probe, applies, expect_) => {
    it.each(GATE_MATRIX.filter(applies).map((c) => [c.gate, c.scenario, c] as const))(
      "%s (%s) gives viewer, member, projects:manage and admin the recorded v1 outcome",
      (_gate, _scenario, matrixCase) => {
        const results = runRoleMatrix([matrixCase], probe);
        expect(results.length).toBe(MATRIX_ROLES.length);
        expect(results.filter((r) => r.actual !== expect_(r.expected))).toEqual([]);
      },
    );
  });

  it("covers every route row with <RequirePermission> and every project row with useCanProject", () => {
    const routeGates = new Set(GATE_MATRIX.filter(isRoute).map((c) => c.gate));
    const projectGates = new Set(GATE_MATRIX.filter(isProject).map((c) => c.gate));
    expect(GATES.filter((row) => row.kind === "route" && !routeGates.has(row.id))).toEqual([]);
    expect(GATES.filter((row) => row.expression.type === "project" && !projectGates.has(row.id))).toEqual([]);
  });
});

describe("guarded routes without permission (AC-07)", () => {
  const routeRows = GATES.filter((row) => row.kind === "route");

  it.each(routeRows.map((row) => [row.id, row.v1Outcome] as const))(
    "%s renders the v1 %s outcome and never renders the gated screen",
    (gate, outcome) => {
      signInWith([]);
      const { view, screenSpy } = renderGuarded(gate as RouteGateId);
      expect(screenSpy).not.toHaveBeenCalled();
      expect(view.queryByTestId("gated-screen")).toBeNull();
      expect(view.container.querySelector("[data-access-outcome]")?.getAttribute("data-access-outcome")).toBe(outcome);
    },
  );

  it("shows the v1 Projects no-access copy", () => {
    signInWith([]);
    const { view } = renderGuarded("route.spec");
    expect(view.getByRole("status")).toHaveTextContent(PROJECTS_LABELS.noAccess);
  });

  it("shows the v1 Organization access-denied copy with the missing permission", () => {
    signInAs("member");
    const { view } = renderGuarded("route.organization");
    const status = view.getByRole("status");
    expect(status).toHaveTextContent("Access Denied");
    expect(status).toHaveTextContent("You need the organization:manage permission to access this page.");
  });

  it("renders the screen once the permission is there", () => {
    signInWith(["projects:select"]);
    const { view, screenSpy } = renderGuarded("route.projects");
    expect(screenSpy).toHaveBeenCalled();
    expect(view.getByTestId("gated-screen")).toBeInTheDocument();
    expect(view.queryByRole("status")).toBeNull();
  });
});

describe("knowledge base gates (BR-06)", () => {
  const kbRows = GATES.filter((row) => row.expression.type === "capability" && row.expression.scope === "kb");

  it("never guards a KB route and never maps a KB gate to a no-access state", () => {
    expect(GATES.filter((row) => row.kind === "route" && row.routeOrAction.startsWith("/kb"))).toEqual([]);
    expect(kbRows.length).toBeGreaterThan(0);
    for (const row of kbRows) expect(["no-access", "access-denied"]).not.toContain(row.v1Outcome);
  });

  it("decides on server capabilities only: admin without the capability is denied, viewer with it is allowed", () => {
    signInAs("admin");
    expect(renderHook(() => useCan("kb.page.delete", { kbCapabilities: { read: true, write: true, delete: false } })).result.current).toBe(false);
    signInWith([]);
    expect(renderHook(() => useCan("kb.page.delete", { kbCapabilities: { read: true, write: true, delete: true } })).result.current).toBe(true);
  });

  it("denies when no capabilities are known yet and renders nothing generic", () => {
    signInAs("admin");
    const view = render(
      <Can gate="kb.page.edit">
        <span data-testid="editor" />
      </Can>,
    );
    expect(view.queryByTestId("editor")).toBeNull();
    expect(view.container.querySelector("[data-access-outcome]")).toBeNull();
    expect(view.container).not.toHaveTextContent(PROJECTS_LABELS.noAccess);
  });
});

describe("project action lists through useCanProject (D-06)", () => {
  const draftSpec = { status: "draft" as const, content: "# Spec", current_version: 1, approvals: [], open_items: [] };
  const todoTask = { status: "todo" as const, blocked: false, blocked_by: [], spec: { id: "s1", key: "ALY-1", title: "Spec", status: "approved" as const } };

  function projectAs(role: MatrixRole, projectStatus: "active" | "archived" = "active", projectTeamId: string = MATRIX_TEAMS.own) {
    signInAs(role);
    return renderHook(() => useCanProject({ projectTeamId, projectStatus })).result.current;
  }

  it("gives a viewer only Copy link and no task, epic or row actions", () => {
    const access = projectAs("viewer");
    expect(access.specActions(draftSpec).map((a) => a.id)).toEqual(["copy-link"]);
    expect(access.specRowActions("draft")).toEqual([]);
    expect(access.epicActions({ status: "planned" })).toEqual([]);
    expect(access.taskActions(todoTask)).toEqual([]);
  });

  it("gives a member the v1 state actions on an active own-team project", () => {
    const access = projectAs("member");
    expect(access.specActions(draftSpec).map((a) => a.id)).toEqual(["submit", "edit", "cancel", "copy-link"]);
    expect(access.specRowActions("in_review")).toEqual(["back-to-draft", "edit", "cancel"]);
    expect(access.epicActions({ status: "cancelled" }).map((a) => a.id)).toEqual(["reopen"]);
    expect(access.taskActions(todoTask).map((a) => a.id)).toEqual(["start", "cancel"]);
  });

  it("drops state actions on an archived project, as v1 does", () => {
    const access = projectAs("member", "archived");
    expect(access.specActions(draftSpec).map((a) => a.id)).toEqual(["copy-link"]);
    expect(access.taskActions(todoTask)).toEqual([]);
  });

  it("uses the signed-in user for Remove approval", () => {
    const access = projectAs("member");
    const reviewed = {
      ...draftSpec,
      status: "in_review" as const,
      approvals: [{ user: { id: "matrix-user", name: "Me" }, version: 1, is_current_version: true }],
    };
    expect(access.specActions(reviewed as Parameters<typeof access.specActions>[0]).map((a) => a.id)).toContain("remove-approval");
  });

  it("needs projects:manage for another team's project", () => {
    expect(projectAs("member", "active", MATRIX_TEAMS.other).taskActions(todoTask)).toEqual([]);
    expect(projectAs("projects:manage", "active", MATRIX_TEAMS.other).taskActions(todoTask).map((a) => a.id)).toEqual(["start", "cancel"]);
  });
});

describe("<Can> without a fallback (non-KB gate)", () => {
  it("renders nothing when denied and the children when allowed", () => {
    signInAs("viewer");
    const denied = render(
      <Can gate="team.create">
        <span data-testid="invite" />
      </Can>,
    );
    expect(denied.container).toBeEmptyDOMElement();
    denied.unmount();

    signInAs("admin");
    const allowed = render(
      <Can gate="team.create">
        <span data-testid="invite" />
      </Can>,
    );
    expect(allowed.getByTestId("invite")).toBeInTheDocument();
  });
});

describe("surfaces", () => {
  it("never offers a mobile-only control on desktop, nor a desktop-only one on mobile", () => {
    signInAs("admin");
    mockIsMobile.mockReturnValue(false);
    expect(renderHook(() => useCan("team.create.mobile-action")).result.current).toBe(false);
    expect(renderHook(() => useCan("api-catalog.manage")).result.current).toBe(true);
    mockIsMobile.mockReturnValue(true);
    expect(renderHook(() => useCan("team.create.mobile-action")).result.current).toBe(true);
    expect(renderHook(() => useCan("api-catalog.manage")).result.current).toBe(false);
  });
});

describe("required project key", () => {
  it("rejects a project scope or context without projectTeamId at compile time", () => {
    type Scope = Parameters<typeof useCanProject>[0];
    expectTypeOf<{ projectStatus: "active" }>().not.toExtend<Scope>();
    expectTypeOf<{ projectTeamId: string | null | undefined; projectStatus: "active" | undefined }>().toExtend<Scope>();
    expectTypeOf<{ specStatus: "draft" }>().not.toExtend<ProjectGateContext>();
    expectTypeOf<{ projectTeamId: null; projectStatus: undefined; specStatus: "draft" }>().toExtend<ProjectGateContext>();
  });

  it("requires projectStatus as an explicit key too", () => {
    type Scope = Parameters<typeof useCanProject>[0];
    expectTypeOf<{ projectTeamId: string }>().not.toExtend<Scope>();
    expectTypeOf<{ projectTeamId: null; specStatus: "draft" }>().not.toExtend<ProjectGateContext>();
  });
});
