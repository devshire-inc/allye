import { cleanup, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeTaskDetail } from "@/test/fixtures/projects";
import { roleAuth } from "@v2/access/testing";

import { makeApp, makeProject, restoreViewport, setViewport } from "./project-test-utils";
import { renderTaskDrawer } from "./task-test-utils";

// ALY-120.5 (AC-06, BR-04, D-06): the task drawer keeps exactly one desktop padding layer, owned by TaskDetail's
// article (`px-ay-20`); SheetContent is not `padded`, so the Sheet adds none. Real hooks, mocked services.

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));
vi.mock("@/hooks/use-projects-realtime", () => ({ useProjectsRealtime: () => undefined }));
vi.mock("@/hooks/use-users", () => ({
  useSearchMembers: () => ({ users: [] }),
  useTeamMembers: () => ({ members: [] }),
}));
vi.mock("../group/MarkdownField", () => ({
  MarkdownField: () => <div />,
  MarkdownText: ({ content }: { content: string }) => <div>{content}</div>,
}));

const taskService = vi.hoisted(() => ({
  get: vi.fn(),
  list: vi.fn(),
  update: vi.fn(),
  transition: vi.fn(),
  addDependency: vi.fn(),
  removeDependency: vi.fn(),
}));
const projectService = vi.hoisted(() => ({ get: vi.fn(), listApps: vi.fn() }));
const specService = vi.hoisted(() => ({ anchors: vi.fn() }));
const commentService = vi.hoisted(() => ({ getComments: vi.fn() }));
const activityEventService = vi.hoisted(() => ({ getActivityEvents: vi.fn() }));
const storageService = vi.hoisted(() => ({ listAttachments: vi.fn() }));
vi.mock("@/services/task.service", () => ({ taskService }));
vi.mock("@/services/project.service", () => ({ projectService }));
vi.mock("@/services/spec.service", () => ({ specService }));
vi.mock("@/services/comment.service", () => ({ commentService }));
vi.mock("@/services/activity-event.service", () => ({ activityEventService }));
vi.mock("@/services/storage.service", () => ({ storageService }));

/** A padding utility (`p-`, `px-`, `pt-` ... with or without `md:`) on the element's own classes. */
const PADDING = /(^|\s)(md:)?p[xytblr]?-ay-(?!0(\s|$))\d+(\s|$)/;
const hasPadding = (el: Element) => PADDING.test(el.getAttribute("class") ?? "");

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(true);
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  window.HTMLElement.prototype.hasPointerCapture = vi.fn();
  mockUseAuth.mockReturnValue({ ...roleAuth("member"), user: { id: "u1", name: "Ana" } });
  const task = makeTaskDetail({ title: "Create endpoint" });
  taskService.get.mockResolvedValue(task);
  taskService.list.mockResolvedValue([]);
  projectService.get.mockResolvedValue(makeProject());
  projectService.listApps.mockResolvedValue([makeApp()]);
  specService.anchors.mockResolvedValue([]);
  commentService.getComments.mockResolvedValue([]);
  activityEventService.getActivityEvents.mockResolvedValue([]);
  storageService.listAttachments.mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  restoreViewport();
});

describe("task drawer padding ownership (AC-06)", () => {
  it("has one desktop padding layer: TaskDetail owns it and the Sheet is not padded", async () => {
    renderTaskDrawer();
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("heading", { level: 1, name: "Create endpoint" });
    const body = within(dialog).getByTestId("task-drawer-body");
    const article = body.querySelector("article");
    expect(article).not.toBeNull();
    // Layers from the Sheet down to the article: the sheet content, the body wrapper and the article.
    expect([dialog, body, article as Element].filter(hasPadding)).toEqual([article]);
    expect(dialog.className).not.toContain("md:p-ay-24");
    expect(dialog.className).not.toContain("md:gap-ay-12");
  });
});

// ALY-175.4 (BR-04, AC-06): recon of the "blank drawer below Notes" seen on a phone. Reproduced in code: not a DOM or
// CSS defect. On a phone the Sheet is a vaul bottom sheet; every section is in the DOM and no ancestor between the
// body and the sheet clips, hides or defers painting, so the capture (taken while vaul's slide transform was
// compositing) is the suspect. Real computed styles at 400px are manual evidence (PR body). This pins the DOM and
// the class chain so a real defect cannot slip in.
describe("task drawer on a phone (ALY-175.4)", () => {
  it("renders every section in a scrolling, unclipped bottom sheet", async () => {
    setViewport(false);
    taskService.get.mockResolvedValue(
      makeTaskDetail({ title: "Create endpoint", notes: "Some notes", branch_name: "feature/x", pr_url: "https://github.com/o/r/pull/1" }),
    );
    renderTaskDrawer();
    const dialog = await screen.findByRole("dialog");
    const body = await within(dialog).findByTestId("task-drawer-body");
    for (const name of ["Notes", "Dependencies", "Branch and pull request", "Comments and activity"]) {
      expect(within(body).getByRole("region", { name }), name).toBeInTheDocument();
    }
    expect(body).toHaveAttribute("data-layout", "mobile");
    // The sheet scrolls (overflow-y-auto, max-h-ay-dvh-safe: 100dvh below the top inset, ALY-272.6 AC-13); nothing
    // between it and the sections clips or hides. From md it is the drawer, full height by its edges (md:h-dvh).
    expect(dialog).toHaveClass("overflow-y-auto", "h-ay-dvh-safe", "max-h-ay-dvh-safe", "md:h-dvh", "md:max-h-dvh");
    expect(dialog).not.toHaveClass("h-dvh", "max-h-dvh", "max-h-ay-sheet");
    const CLIPPING = /(^|\s)(overflow-hidden|overflow-clip|hidden|invisible|content-visibility\S*|opacity-0|h-0|max-h-ay-0)(\s|$)/;
    for (let el: Element | null = body; el && el !== dialog.parentElement; el = el.parentElement) {
      expect(el.getAttribute("class") ?? "", el.tagName).not.toMatch(CLIPPING);
    }
  });
});
