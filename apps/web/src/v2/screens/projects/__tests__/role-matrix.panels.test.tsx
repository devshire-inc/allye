import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeSpecDetail } from "@/test/fixtures/projects";
import type { SpecDetail } from "@/types/projects.types";
import { MATRIX_ROLES, roleAuth, type MatrixRole } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";

import { SpecPanels } from "../panels";
import { codedError, makeProject, restoreViewport, setViewport } from "./project-test-utils";

// Role matrix of the spec side panels (ALY-72.6: AC-05, BR-06). Expected controls are hand-derived from the
// gate rows `spec.update` (project canUpdate + active), `spec.task.create` (canCreate + active + spec accepts
// tasks) and `kb.spec-pages` (server capability only, roles are never read). Comment compose, edit and react
// are ungated as in v1 (GT-30), so they are not part of the matrix.

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));
vi.mock("../create/create-flow", () => ({
  useCreateFlow: () => ({ request: null, openProject: vi.fn(), openEpic: vi.fn(), openSpec: vi.fn(), openTask: vi.fn(), close: vi.fn() }),
}));
vi.mock("../group/MarkdownField", () => ({
  MarkdownField: () => <textarea aria-label="Comment editor" />,
  MarkdownText: ({ content }: { content: string }) => <p>{content}</p>,
  InlineMarkdownField: () => null,
}));
const specService = vi.hoisted(() => ({ coverage: vi.fn(), list: vi.fn() }));
const projectService = vi.hoisted(() => ({ get: vi.fn() }));
const taskService = vi.hoisted(() => ({ list: vi.fn() }));
const epicService = vi.hoisted(() => ({ list: vi.fn() }));
const commentService = vi.hoisted(() => ({ getComments: vi.fn() }));
const storageService = vi.hoisted(() => ({ listAttachments: vi.fn() }));
const kbService = vi.hoisted(() => ({ specPages: vi.fn() }));
vi.mock("@/services/spec.service", () => ({ specService }));
vi.mock("@/services/project.service", () => ({ projectService }));
vi.mock("@/services/task.service", () => ({ taskService }));
vi.mock("@/services/epic.service", () => ({ epicService }));
vi.mock("@/services/comment.service", () => ({ commentService }));
vi.mock("@/services/storage.service", () => ({ storageService }));
vi.mock("@/services/kb.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/kb.service")>()),
  kbService,
}));

interface Seen {
  submit: boolean;
  reopen: boolean;
  newTask: boolean;
  addDependency: boolean;
  resolve: boolean;
  kbPages: boolean;
}

async function seenAs(role: MatrixRole, spec: Partial<SpecDetail>, project = makeProject()): Promise<Seen> {
  mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { id: "u1", name: "Ana" } });
  projectService.get.mockResolvedValue(project);
  const detail = makeSpecDetail({ id: "s1", key: "ALY-1", project_id: "p1", ...spec });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}>
      <MemoryRouter>
        <ConfirmProvider>
          <SpecPanels projectKey="ALY" specKey="ALY-1" spec={detail} canEdit />
        </ConfirmProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByText("First thought");
  await waitFor(() => expect(kbService.specPages).toHaveBeenCalled());
  const has = (name: string) => screen.queryByRole("button", { name }) !== null;
  const seen: Seen = {
    submit: has("Submit for review"),
    // No resolved comment is loaded, so a "Reopen" button is the spec action.
    reopen: has("Reopen"),
    newTask: has("New task"),
    addDependency: has("Add dependency"),
    resolve: has("Resolve"),
    kbPages: screen.queryByRole("region", { name: "Knowledge base pages" }) !== null,
  };
  cleanup();
  return seen;
}

const NOBODY: Seen = { submit: false, reopen: false, newTask: false, addDependency: false, resolve: false, kbPages: true };
const WRITER_OPEN: Seen = { submit: true, reopen: false, newTask: true, addDependency: true, resolve: true, kbPages: true };

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(true);
  specService.coverage.mockResolvedValue({ covered: [], uncovered: [], tasks_without_refs: [], deprecated_refs: [] });
  specService.list.mockResolvedValue([]);
  taskService.list.mockResolvedValue([]);
  epicService.list.mockResolvedValue([]);
  commentService.getComments.mockResolvedValue([
    {
      id: "c1",
      entity_type: "spec",
      entity_id: "s1",
      content: "First thought",
      mentions: [],
      reactions: {},
      edited_at: null,
      created_at: "2026-09-02T10:00:00Z",
      resolved_at: null,
      resolved_by: null,
      author: { id: "u2", name: "Bento", email: "b@x" },
    },
  ]);
  storageService.listAttachments.mockResolvedValue([]);
  kbService.specPages.mockResolvedValue({ spec_id: "s1", items: [], next_cursor: null });
});

afterEach(() => {
  cleanup();
  restoreViewport();
});

describe("spec panels role matrix", () => {
  it("each role sees the controls of spec.update and spec.task.create on an open spec", async () => {
    for (const role of MATRIX_ROLES) {
      expect(await seenAs(role, { status: "draft" }), role).toEqual(role === "viewer" ? NOBODY : WRITER_OPEN);
    }
  });

  it("a done spec offers Reopen and links to writers but no new task", async () => {
    expect(await seenAs("viewer", { status: "done" })).toEqual(NOBODY);
    for (const role of ["member", "projects:manage", "admin"] as const) {
      expect(await seenAs(role, { status: "done" }), role).toEqual({
        submit: false,
        reopen: true,
        newTask: false,
        addDependency: true,
        resolve: true,
        kbPages: true,
      });
    }
  });

  it("an archived project closes every control", async () => {
    for (const role of MATRIX_ROLES) {
      expect(await seenAs(role, { status: "draft" }, makeProject({ status: "archived" })), role).toEqual(NOBODY);
    }
  });

  it("the KB pages panel follows the server capability for every role", async () => {
    kbService.specPages.mockRejectedValue(codedError(403, "KB_FORBIDDEN", "No KB access"));
    for (const role of MATRIX_ROLES) {
      const seen = await seenAs(role, { status: "draft" });
      expect(seen.kbPages, role).toBe(false);
    }
  });
});
