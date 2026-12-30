import { screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeEpic, makeSpecDetail } from "@/test/fixtures/projects";
import { MATRIX_ROLES, MATRIX_TEAMS, roleAuth, type MatrixRole } from "@v2/access/testing";

import { getCreateFlowRequest } from "../create/create-flow";
import { makeApp, makeProject, restoreViewport, setViewport } from "./project-test-utils";
import { renderHost, resetHost } from "./create-test-utils";

// Role matrix of the create flows (ALY-72.11: AC-11, AC-13, BR-02, BR-06). Expected results are hand-derived
// from the gate inventory rows projects.create, project.epic.create, project.spec.create and
// spec.task.create (v1: a writer of the project's team, or projects:manage, on an active project; tasks
// also need a spec in Draft, In review, Approved or In progress): a flow the user cannot perform renders
// nothing and closes its request.

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));
const projectService = vi.hoisted(() => ({ get: vi.fn(), listApps: vi.fn() }));
const epicService = vi.hoisted(() => ({ list: vi.fn() }));
const specService = vi.hoisted(() => ({ get: vi.fn(), list: vi.fn(), anchors: vi.fn() }));
const taskService = vi.hoisted(() => ({ list: vi.fn() }));
const memberService = vi.hoisted(() => ({ searchMembers: vi.fn() }));
vi.mock("@/services/project.service", () => ({ projectService }));
vi.mock("@/services/epic.service", () => ({ epicService }));
vi.mock("@/services/spec.service", () => ({ specService }));
vi.mock("@/services/task.service", () => ({ taskService }));
vi.mock("@/services/member.service", () => ({ memberService }));

type Flow = "project" | "epic" | "spec" | "task";
const OPEN: Record<Flow, string> = {
  project: "new project",
  epic: "new epic in ALY",
  spec: "new spec in ALY",
  task: "new task in ALY-7",
};

/** Roles that may create, by team of the project (hand-derived). */
const OWN: Record<MatrixRole, boolean> = { viewer: false, member: true, "projects:manage": true, admin: true };
const OTHER: Record<MatrixRole, boolean> = { viewer: false, member: false, "projects:manage": true, admin: true };

beforeEach(() => {
  setViewport(true);
  projectService.listApps.mockResolvedValue([makeApp()]);
  epicService.list.mockResolvedValue([makeEpic()]);
  specService.list.mockResolvedValue([]);
  specService.anchors.mockResolvedValue([]);
  taskService.list.mockResolvedValue([]);
  memberService.searchMembers.mockResolvedValue([]);
});
afterEach(() => {
  resetHost();
  restoreViewport();
  vi.clearAllMocks();
});

async function request(flow: Flow, role: MatrixRole, setup: { team?: string; status?: "active" | "archived"; specStatus?: "draft" | "done" } = {}) {
  mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { id: "u1" } });
  projectService.get.mockResolvedValue(
    makeProject({ team: { id: setup.team ?? MATRIX_TEAMS.own, name: "T" }, status: setup.status ?? "active" }),
  );
  specService.get.mockResolvedValue(makeSpecDetail({ key: "ALY-7", status: setup.specStatus ?? "draft" }));
  const host = renderHost("/projects/ALY");
  host.open((create) => {
    if (flow === "project") create.openProject();
    else if (flow === "epic") create.openEpic({ projectKey: "ALY" });
    else if (flow === "spec") create.openSpec({ projectKey: "ALY" });
    else create.openTask({ projectKey: "ALY", specKey: "ALY-7" });
  });
  return host;
}

async function settle(allowed: boolean, flow: Flow) {
  if (allowed) {
    expect(await screen.findByRole("dialog", { name: OPEN[flow] })).toBeInTheDocument();
    expect(getCreateFlowRequest()).not.toBeNull();
  } else {
    await waitFor(() => expect(getCreateFlowRequest()).toBeNull());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  }
}

describe("create flows role matrix", () => {
  describe.each(["project", "epic", "spec", "task"] as const)("%s", (flow) => {
    it.each(MATRIX_ROLES)("%s on a project of the own team", async (role) => {
      await request(flow, role);
      await settle(OWN[role], flow);
    });

    if (flow !== "project") {
      it.each(MATRIX_ROLES)("%s on a project of another team", async (role) => {
        await request(flow, role, { team: MATRIX_TEAMS.other });
        await settle(OTHER[role], flow);
      });

      it.each(MATRIX_ROLES)("%s on an archived project", async (role) => {
        await request(flow, role, { status: "archived" });
        await settle(false, flow);
      });
    }
  });

  it.each(MATRIX_ROLES)("%s cannot create a task in a spec that no longer accepts them", async (role) => {
    await request("task", role, { specStatus: "done" });
    await settle(false, "task");
  });
});

describe("create flow request lifetime", () => {
  it("unmounting the host with an open request leaves no request behind", async () => {
    await request("epic", "member");
    await settle(true, "epic");
    resetHost();
    expect(getCreateFlowRequest()).toBeNull();
  });

  it("a change of the signed-in user clears the open request", async () => {
    const host = await request("epic", "member");
    await settle(true, "epic");
    mockUseAuth.mockReturnValue({ ...roleAuth("member"), user: { id: "u2" } });
    host.rerender();
    await waitFor(() => expect(getCreateFlowRequest()).toBeNull());
  });
});
