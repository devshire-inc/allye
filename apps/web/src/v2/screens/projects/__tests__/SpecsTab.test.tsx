import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeSpecDetail } from "@/test/fixtures/projects";
import type { Project, SpecSummary } from "@/types/projects.types";
import { roleAuth, type MatrixRole } from "@v2/access/testing";
import { installBoardGeometry } from "@v2/patterns/board/__tests__/board-geometry";
import { ConfirmProvider, Toaster } from "@v2/ui";

import { closeCreateFlow, getCreateFlowRequest } from "../create/create-flow";
import { SpecsTab } from "../SpecsTab";
import { codedError, makeProject, pageOf, restoreViewport, setViewport } from "./project-test-utils";
import { APPS, EPIC, specFixtures } from "./specs-test-utils";

// Specs tab (ALY-72.4: AC-03, AC-12, AC-16, BR-03, BR-05, D-03). Real hooks
// and Board pattern, mocked services. jsdom has no layout: the keyboard drags install the Board test geometry.

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));
vi.mock("@/hooks/use-projects-realtime", () => ({ useProjectsRealtime: () => undefined }));
const members = vi.hoisted(() => ({ users: [{ id: "u2", name: "Bento", email: "b@x" }] as { id: string; name: string; email: string }[] }));
vi.mock("@/hooks/use-users", () => ({ useSearchMembers: () => ({ users: members.users }) }));
const specService = vi.hoisted(() => ({ listPage: vi.fn(), get: vi.fn(), transition: vi.fn() }));
const epicService = vi.hoisted(() => ({ list: vi.fn() }));
const projectService = vi.hoisted(() => ({ listApps: vi.fn() }));
vi.mock("@/services/spec.service", () => ({ specService }));
vi.mock("@/services/epic.service", () => ({ epicService }));
vi.mock("@/services/project.service", () => ({ projectService }));

let client: QueryClient;

function Where() {
  const { pathname, search } = useLocation();
  return <output data-testid="where">{`${pathname}${search}`}</output>;
}

function renderTab(path = "/projects/ALY/specs", project: Project = makeProject()) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <ConfirmProvider>
          <Toaster />
          <SpecsTab projectKey={project.key} project={project} />
          <Where />
        </ConfirmProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function signIn(role: MatrixRole = "member") {
  mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { id: "u1", name: "Ana" } });
}

const where = () => screen.getByTestId("where").textContent ?? "";
const lastFilter = () => specService.listPage.mock.calls.at(-1)?.[0] as Record<string, unknown>;

/** Titles of the cards of a desktop column. */
const titlesIn = (name: string) => within(screen.getByRole("group", { name })).queryAllByRole("listitem").map((item) => item.textContent ?? "");

// The title can also sit in dnd-kit's drag description: the card is the match inside a Board card frame.
const cardOf = (title: string) =>
  screen
    .getAllByText(title)
    .map((el) => el.closest<HTMLElement>('[data-part="card"][data-state]'))
    .find((card): card is HTMLElement => card !== null)!;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function press(card: HTMLElement, ...codes: string[]) {
  for (const code of codes) {
    act(() => {
      fireEvent.keyDown(card, { code, key: code === "Space" ? " " : code });
    });
    await flush();
  }
}

async function keyboardDrag(title: string, ...codes: string[]) {
  const card = cardOf(title);
  card.focus();
  await press(card, "Space", ...codes);
}

let restoreGeometry: (() => void) | undefined;
let specs: SpecSummary[];

beforeEach(() => {
  setViewport(true);
  signIn();
  specs = specFixtures();
  specService.transition.mockReset();
  specService.listPage.mockImplementation(async () => pageOf(specs));
  specService.get.mockResolvedValue(makeSpecDetail({ key: "ALY-1", id: "s1", content: "# Spec", open_items: [] }));
  epicService.list.mockResolvedValue([EPIC]);
  projectService.listApps.mockResolvedValue(APPS);
  members.users = [{ id: "u2", name: "Bento", email: "b@x" }];
});
afterEach(() => {
  cleanup();
  restoreGeometry?.();
  restoreGeometry = undefined;
  restoreViewport();
  closeCreateFlow();
  vi.clearAllMocks();
});

describe("specs tab filters and toggles", () => {
  it("view toggle switches between board and list through the URL", async () => {
    renderTab();
    await screen.findByText("Login with magic link");
    expect(screen.getByRole("tab", { name: "Board" })).toHaveAttribute("aria-selected", "true");
    await userEvent.click(screen.getByRole("tab", { name: "List" }));
    expect(where()).toContain("view=list");
    expect((await screen.findAllByRole("table")).length).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole("tab", { name: "Board" }));
    expect(where()).not.toContain("view=");
  });

  it("search sends q to the API", async () => {
    renderTab();
    await screen.findByText("Login with magic link");
    await userEvent.type(screen.getByRole("textbox", { name: "Search specs" }), "magic");
    await waitFor(() => expect(lastFilter()).toMatchObject({ q: "magic" }));
    expect(where()).toContain("q=magic");
  });

  it("My specs filters by owner me", async () => {
    renderTab();
    await screen.findByText("Login with magic link");
    await userEvent.click(screen.getByRole("button", { name: "My specs" }));
    await waitFor(() => expect(lastFilter()).toMatchObject({ owner_id: "me" }));
    expect(screen.getByRole("button", { name: "My specs" })).toHaveAttribute("aria-pressed", "true");
    expect(where()).toContain("owner=me");
  });

  it("epic filter narrows the specs", async () => {
    renderTab();
    await screen.findByText("Login with magic link");
    await userEvent.click(await screen.findByRole("button", { name: /^epic:/ }));
    expect(screen.getByRole("option", { name: "No epic" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("option", { name: "ALY-E1 · Shell" }));
    await waitFor(() => expect(lastFilter()).toMatchObject({ epic_id: "ALY-E1" }));
    expect(where()).toContain("epic=ALY-E1");
  });

  it("app filter offers non-archived apps only", async () => {
    renderTab();
    await screen.findByText("Login with magic link");
    await userEvent.click(await screen.findByRole("button", { name: /^app:/ }));
    expect(screen.getByRole("option", { name: "allye-app" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "legacy-app" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("option", { name: "allye-app" }));
    await waitFor(() => expect(lastFilter()).toMatchObject({ app_id: "a1" }));
  });

  it("grouping follows the view and is hidden on phone boards", async () => {
    const view = renderTab("/projects/ALY/specs?view=list");
    await screen.findAllByRole("table");
    // The list defaults to epic groups and offers status grouping.
    expect(screen.getByRole("button", { name: /^Collapse ALY-E1 · Shell/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /^group:/ }));
    expect(screen.getByRole("option", { name: "Status" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("option", { name: "Status" }));
    expect(where()).toContain("group=status");
    expect(await screen.findByRole("button", { name: "Collapse Draft" })).toBeInTheDocument();
    view.unmount();

    // The board never groups by status.
    renderTab("/projects/ALY/specs");
    await screen.findByText("Login with magic link");
    await userEvent.click(screen.getByRole("button", { name: /^group:/ }));
    expect(screen.queryByRole("option", { name: "Status" })).not.toBeInTheDocument();
    cleanup();

    setViewport(false);
    renderTab("/projects/ALY/specs");
    await screen.findByText("Login with magic link");
    await userEvent.click(screen.getByRole("button", { name: /^Filters/ }));
    expect(screen.queryByText("group")).not.toBeInTheDocument();
  });

  it("status chip filters and clears", async () => {
    renderTab("/projects/ALY/specs?status=in_review&view=list");
    expect(await screen.findByRole("button", { name: "Remove status: In review" })).toBeInTheDocument();
    await waitFor(() => expect(lastFilter()).toMatchObject({ status: "in_review" }));
    // An explicit status replaces the done / cancelled toggles.
    expect(screen.queryByRole("button", { name: "Show done" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Remove status: In review" }));
    await waitFor(() => expect(lastFilter()).not.toHaveProperty("status"));
    expect(screen.getByRole("button", { name: "Show done" })).toBeInTheDocument();
  });

  it("done and cancelled toggles follow the URL", async () => {
    renderTab();
    await screen.findByText("Login with magic link");
    // ALY-179: open specs only, one page, until "Show done" is on.
    expect(lastFilter()).toMatchObject({ include_done: false, include_cancelled: false, limit: 100, offset: 0 });
    expect(screen.getByRole("button", { name: "Show done" })).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(screen.getByRole("button", { name: "Show done" }));
    await waitFor(() => expect(lastFilter()).toMatchObject({ include_done: true }));
    expect(where()).toContain("done=1");
    await userEvent.click(screen.getByRole("button", { name: "Show cancelled" }));
    await waitFor(() => expect(lastFilter()).toMatchObject({ include_cancelled: true }));
    expect(where()).toContain("cancelled=1");
  });

  it("phone collects secondary filters in a sheet with the active count", async () => {
    setViewport(false);
    renderTab("/projects/ALY/specs?type=bugfix&priority=high");
    await screen.findByText("Login with magic link");
    const trigger = screen.getByRole("button", { name: "Filters, 2 active" });
    await userEvent.click(trigger);
    expect(await screen.findByRole("group", { name: "epic" })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "type" })).toBeInTheDocument();
  });
});

describe("specs tab board", () => {
  it("board shows the fixed columns following the toggles", async () => {
    renderTab();
    await screen.findByText("Login with magic link");
    for (const name of ["Draft", "In review", "Approved", "In progress"]) {
      expect(screen.getByRole("group", { name })).toBeInTheDocument();
    }
    // Done and Cancelled are opt-in (ALY-179 BR-02).
    expect(screen.queryByRole("group", { name: "Done" })).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Cancelled" })).not.toBeInTheDocument();
    cleanup();
    renderTab("/projects/ALY/specs?done=1&cancelled=1");
    await screen.findByText("Login with magic link");
    expect(screen.getByRole("group", { name: "Done" })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Cancelled" })).toBeInTheDocument();
  });

  it("card shows key, title, stats, tasks and approvals", async () => {
    renderTab();
    await screen.findByText("Billing portal");
    const card = cardOf("Billing portal");
    expect(within(card).getByText("ALY-3")).toBeInTheDocument();
    expect(within(card).getByText("Technical")).toBeInTheDocument();
    expect(within(card).getByText("AC 2/4")).toBeInTheDocument();
    expect(within(card).getByTitle("Tasks done / total (excluding cancelled)")).toHaveTextContent("1/3");
    expect(within(card).getByTitle("Approvals on the current version")).toHaveTextContent("2");
    expect(within(cardOf("Login with magic link")).getByText("+1")).toBeInTheDocument();
  });

  it("dragging offers only submit and back-to-draft targets", async () => {
    restoreGeometry = installBoardGeometry();
    specService.transition.mockResolvedValue({ spec: { ...specs[0], status: "in_review" }, transition: { from: "draft", to: "in_review" } });
    renderTab();
    await screen.findByText("Login with magic link");
    // Approved and In progress cards cannot be picked up; only draft and in_review ones can.
    expect(cardOf("Billing portal")).not.toHaveAttribute("aria-roledescription", "draggable");
    await keyboardDrag("Login with magic link", "ArrowRight", "Space");
    await waitFor(() => expect(specService.transition).toHaveBeenCalledWith("ALY-1", "submit", undefined));
    expect(specService.transition).toHaveBeenCalledTimes(1);
  });

  it("a draft without content cannot be dropped on In review and says why", async () => {
    restoreGeometry = installBoardGeometry();
    specs = specFixtures().map((s) => (s.id === "s1" ? { ...s, stats: { ...s.stats!, has_content: false } } : s));
    renderTab();
    await screen.findByText("Login with magic link");
    await keyboardDrag("Login with magic link", "ArrowRight");
    expect(within(screen.getByRole("group", { name: "In review" })).getByText("Write content first")).toBeInTheDocument();
    await press(cardOf("Login with magic link"), "Space");
    expect(specService.transition).not.toHaveBeenCalled();
  });

  it("a move updates optimistically and rolls back on rejection", async () => {
    setViewport(false);
    let reject: (reason: unknown) => void = () => undefined;
    specService.transition.mockImplementation(() => new Promise((_, no) => (reject = no)));
    renderTab();
    await screen.findByText("Login with magic link");
    const statusOf = () => {
      // The tab's list is a first-page-first (infinite) entry: rows live in its pages (ALY-179).
      const [, data] = client.getQueriesData<{ pages: { items: SpecSummary[] }[] }>({ queryKey: ["specs"] }).find(([, d]) => Array.isArray(d?.pages)) ?? [];
      return data?.pages.flatMap((page) => page.items).find((s) => s.key === "ALY-1")?.status;
    };
    await userEvent.click(screen.getByRole("button", { name: "ALY-1 move" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Move to In review" }));
    await waitFor(() => expect(statusOf()).toBe("in_review"));
    await act(async () => reject(codedError(409, "SPEC_INVALID_TRANSITION", "Cannot submit")));
    await waitFor(() => expect(statusOf()).toBe("draft"));
    expect(await screen.findByText("This action isn't available for the spec right now.")).toBeInTheDocument();
  });

  it("keyboard drag announces the move", async () => {
    restoreGeometry = installBoardGeometry();
    specService.transition.mockResolvedValue({ spec: { ...specs[0], status: "in_review" }, transition: { from: "draft", to: "in_review" } });
    renderTab();
    await screen.findByText("Login with magic link");
    await keyboardDrag("Login with magic link");
    const region = document.querySelector('[id^="DndLiveRegion"]')!;
    expect(region.textContent).toContain("Spec ALY-1 · Login with magic link");
    await press(cardOf("Login with magic link"), "ArrowRight");
    expect(region.textContent).toContain("In review");
    // End the drag: a pending one would leak its document listeners into the next test.
    await press(cardOf("Login with magic link"), "Escape");
  });

});

describe("specs tab submit pre-guard without has_content", () => {
  const unknownStats = () => {
    specs = specFixtures().map((s) => {
      if (s.id !== "s1") return s;
      const { has_content: _hasContent, ...stats } = s.stats!;
      return { ...s, stats };
    });
  };
  const dropOnReview = async () => {
    restoreGeometry = installBoardGeometry();
    renderTab();
    await screen.findByText("Login with magic link");
    await keyboardDrag("Login with magic link", "ArrowRight", "Space");
  };

  it("keeps the card in Draft when the loaded detail has no content or open items", async () => {
    unknownStats();
    specService.get.mockResolvedValue(makeSpecDetail({ key: "ALY-1", id: "s1", content: "", open_items: [] }));
    await dropOnReview();
    await waitFor(() => expect(specService.get).toHaveBeenCalledWith("ALY-1"));
    expect((await screen.findAllByText("ALY-1 stays in Draft")).length).toBeGreaterThan(0);
    expect(screen.getAllByText("Write content first").length).toBeGreaterThan(0);
    expect(specService.transition).not.toHaveBeenCalled();
    expect(titlesIn("Draft").join(" ")).toContain("Login with magic link");
  });

  it("submits when the loaded detail is fine", async () => {
    unknownStats();
    specService.get.mockResolvedValue(makeSpecDetail({ key: "ALY-1", id: "s1", content: "# Spec", open_items: [] }));
    specService.transition.mockResolvedValue({ spec: { ...specs[0], status: "in_review" }, transition: { from: "draft", to: "in_review" } });
    await dropOnReview();
    await waitFor(() => expect(specService.transition).toHaveBeenCalledWith("ALY-1", "submit", undefined));
  });

});

describe("specs tab list", () => {
  it("list sorts by header and keeps the sort in the URL", async () => {
    renderTab("/projects/ALY/specs?view=list&group=none");
    await screen.findByText("Login with magic link");
    await userEvent.click(screen.getByRole("button", { name: "Sort by priority" }));
    expect(where()).toContain("sort=priority");
    await waitFor(() => expect(lastFilter()).toMatchObject({ sort: "priority" }));
    await userEvent.click(screen.getByRole("button", { name: "Sort by priority, ascending" }));
    expect(where()).toContain("sort=-priority");
    const rows = screen.getAllByRole("row").slice(1);
    expect(rows[0]).toHaveTextContent("ALY-2");
    for (const header of ["key", "title", "type", "AC", "tasks", "owner"]) {
      expect(screen.getByRole("columnheader", { name: new RegExp(header, "i") })).toBeInTheDocument();
    }
  });

  it("row menu offers exactly the specRowActions with confirmations", async () => {
    specService.transition.mockResolvedValue({ spec: specs[0], transition: { from: "draft", to: "cancelled" } });
    renderTab("/projects/ALY/specs?view=list&group=none");
    await screen.findByText("Login with magic link");
    await userEvent.click(screen.getByRole("button", { name: "ALY-1 actions" }));
    const items = (await screen.findAllByRole("menuitem")).map((item) => item.textContent);
    expect(items).toEqual(["Open", "Copy link", "Submit for review", "Edit", "Cancel spec"]);
    await userEvent.click(screen.getByRole("menuitem", { name: "Cancel spec" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Cancel ALY-1?")).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Keep spec" }));
    expect(specService.transition).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "ALY-1 actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Cancel spec" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel spec" }));
    await waitFor(() => expect(specService.transition).toHaveBeenCalledWith("ALY-1", "cancel", undefined));
    // Done specs offer Reopen behind a confirmation.
    await userEvent.click(screen.getByRole("button", { name: "ALY-4 actions" }));
    expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual(["Open", "Copy link", "Reopen"]);
    await userEvent.click(screen.getByRole("menuitem", { name: "Reopen" }));
    expect(await screen.findByText("Reopen ALY-4?")).toBeInTheDocument();
  });

  it("a row opens the spec and Edit opens the editor", async () => {
    renderTab("/projects/ALY/specs?view=list&group=none");
    await userEvent.click(await screen.findByText("Reset password flow"));
    expect(where()).toBe("/projects/ALY/specs/ALY-2");
    cleanup();
    renderTab("/projects/ALY/specs?view=list&group=none");
    await userEvent.click(await screen.findByRole("button", { name: "ALY-1 actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));
    expect(where()).toBe("/projects/ALY/specs/ALY-1?edit=1");
  });

});

describe("specs tab create, empty and loading states", () => {
  it("New spec opens the create flow with the epic filter as default", async () => {
    renderTab("/projects/ALY/specs?epic=ALY-E1");
    await screen.findByText("Login with magic link");
    await userEvent.click(screen.getByRole("button", { name: "New spec" }));
    expect(getCreateFlowRequest()).toEqual({ kind: "spec", projectKey: "ALY", epicKey: "ALY-E1" });
  });

});

describe("specs tab errors (AC-16)", () => {
  it("a rejected submit shows SPEC_HAS_OPEN_ITEMS with its open item links", async () => {
    setViewport(false);
    specService.transition.mockRejectedValue(
      codedError(422, "SPEC_HAS_OPEN_ITEMS", "Spec has open items", { open_items: [{ type: "question", anchor: "Q-01", line: 12 }] }),
    );
    renderTab();
    await screen.findByText("Login with magic link");
    await userEvent.click(screen.getByRole("button", { name: "ALY-1 move" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Move to In review" }));
    expect(await screen.findByText(/open item|open question/i)).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Q-01 (line 12)" })).toBeInTheDocument();
  });

  it("a rejected submit shows SPEC_EMPTY_CONTENT with the edit action", async () => {
    specService.transition.mockRejectedValue(codedError(422, "SPEC_EMPTY_CONTENT", "Spec content is empty"));
    renderTab("/projects/ALY/specs?view=list&group=none");
    await userEvent.click(await screen.findByRole("button", { name: "ALY-1 actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Submit for review" }));
    expect(await screen.findByText("This spec has no content yet. Write it before sending for review.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit content" })).toBeInTheDocument();
  });

  it("a rejected move returns the card and toasts the server reason", async () => {
    restoreGeometry = installBoardGeometry();
    specService.transition.mockRejectedValue(codedError(403, "MISSING_PERMISSION", "Missing projects:update"));
    renderTab();
    await screen.findByText("Login with magic link");
    await keyboardDrag("Login with magic link", "ArrowRight", "Space");
    await waitFor(() => expect(specService.transition).toHaveBeenCalled());
    expect((await screen.findAllByText("You don't have permission to do this.")).length).toBeGreaterThan(0);
    await waitFor(() => expect(titlesIn("Draft").join(" ")).toContain("Login with magic link"));
    expect(titlesIn("In review").join(" ")).not.toContain("Login with magic link");
  });

  it("a rejected specs query shows the server message in an error state", async () => {
    specService.listPage.mockRejectedValue(codedError(403, "MISSING_PERMISSION", "Missing projects:select"));
    renderTab();
    expect(await screen.findByText(/Missing projects:select/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

});
