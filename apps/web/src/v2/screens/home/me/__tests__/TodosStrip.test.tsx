import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { roleAuth } from "@v2/access/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { teamScopeStore } from "@/lib/team-scope-store";
import { renderWithProviders } from "@/test/render";

import Dashboard from "../../Dashboard";
import { makeTodo } from "../../__tests__/harness";
import { LocationProbe } from "../../__tests__/LocationProbe";
import { emptyMeWorld, makeSpec, routeMe, type MeWorld } from "./me-world";

/** Todos strip and ownership note of the Me view (ALY-187.4, AC-05, BR-04, BR-05), through the real screen. */
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const mockApi = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));

vi.mock("@/services/api", () => ({ default: mockApi }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));

let world: MeWorld;
const urls = () => mockApi.get.mock.calls.map((call) => call[0] as string);

function renderMe(url = "/?view=me") {
  auth.current = { ...roleAuth("admin"), user: { id: "u1", name: "Test User" } };
  return renderWithProviders(
    <>
      <Dashboard />
      <LocationProbe />
    </>,
    { routerProps: { initialEntries: [url] } },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  world = emptyMeWorld();
  world.mine = [makeSpec({ id: "b1", key: "ALY-5", status: "in_progress" })];
  world.todos = [
    makeTodo({ id: "t1", title: "Review the PRs", priority: "urgent", due_date: "2020-01-01T00:00:00Z" }),
    makeTodo({ id: "t2", title: "Write docs", priority: "low" }),
    makeTodo({ id: "t3", title: "Already done", status: "completed" }),
  ];
  mockApi.get.mockImplementation((url: string) => routeMe(world, url));
  mockApi.post.mockResolvedValue({ data: { data: makeTodo({ id: "new", title: "Call Ana" }) } });
  mockApi.patch.mockResolvedValue({ data: { data: makeTodo({ id: "t1", status: "completed" }) } });
  teamScopeStore.setReady("team-1", true);
});
afterEach(() => teamScopeStore.reset());

describe("Todos strip (AC-05, BR-04)", () => {
  it("shows the pending todos below the lanes with the count, 'All todos' and 'only you see these'", async () => {
    renderMe();
    const strip = await screen.findByRole("region", { name: "My todos" });
    await waitFor(() => expect(within(strip).getByText("Review the PRs")).toBeInTheDocument());
    expect(within(strip).getByRole("heading", { name: "my todos" })).toBeInTheDocument();
    expect(within(strip).getByText("2")).toBeInTheDocument();
    expect(within(strip).queryByText("Already done")).toBeNull();
    expect(within(strip).getByText("only you see these")).toBeInTheDocument();
    expect(within(strip).getByText("Overdue")).toBeInTheDocument();
    expect(within(strip).getByRole("link", { name: /All todos/ })).toHaveAttribute("href", "/todos");
    // Below the lane row, in the DOM order of the board.
    const row = screen.getByRole("group", { name: "Pipeline lanes" });
    expect(row.compareDocumentPosition(strip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Three columns on desktop (token classes; layout itself is owed evidence).
    expect(within(strip).getByRole("list").className).toContain("lg:grid-cols-3");
  });

  it("reads the todos from the lanes' own request: Home never asks for them twice", async () => {
    renderMe();
    await screen.findByText("Review the PRs");
    expect(urls().filter((u) => u.startsWith("/api/todo-items"))).toHaveLength(1);
    expect(urls().filter((u) => u.startsWith("/api/todo-items")).every((u) => !u.includes("team_id"))).toBe(true);
  });

  it("states the ownership rules on the page (BR-05)", async () => {
    renderMe();
    const note = await screen.findByRole("region", { name: "What is mine" });
    expect(note).toHaveTextContent("My Work is this view. /my-work redirects to ?view=me; empty lanes collapse.");
    expect(note).toHaveTextContent("Mine = spec.owner (defaults to the creator) and task.assignee (defaults to nobody: unassigned tasks never show here)");
    expect(note).toHaveTextContent("Epics have no owner: an epic is mine when I own one of its specs.");
  });

  it("never shows My Today, Quick access or Team activity, in Me or in Team", async () => {
    const view = renderMe();
    await screen.findByRole("region", { name: "My todos" });
    for (const name of [/my today/i, /quick access/i, /team activity/i, /active projects/i]) {
      expect(screen.queryByRole("region", { name })).toBeNull();
      expect(screen.queryByRole("heading", { name })).toBeNull();
    }
    view.unmount();
    renderMe("/");
    await screen.findByRole("heading", { level: 1, name: "pipeline" });
    expect(screen.queryByRole("region", { name: "My todos" })).toBeNull();
    expect(screen.queryByRole("region", { name: "What is mine" })).toBeNull();
  });

  it("adds a todo from the quick add on Enter and clears the field", async () => {
    renderMe();
    const strip = await screen.findByRole("region", { name: "My todos" });
    const input = within(strip).getByRole("textbox", { name: "New todo" });
    await userEvent.type(input, "Call Ana");
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledTimes(1));
    expect(mockApi.post.mock.calls[0]![1]).toMatchObject({ title: "Call Ana" });
    await waitFor(() => expect(input).toHaveValue(""));
  });

  it("keeps the typed text when the create fails", async () => {
    mockApi.post.mockRejectedValue(new Error("nope"));
    renderMe();
    const strip = await screen.findByRole("region", { name: "My todos" });
    const input = within(strip).getByRole("textbox", { name: "New todo" });
    await userEvent.type(input, "Call Ana{Enter}");
    await waitFor(() => expect(mockApi.post).toHaveBeenCalled());
    expect(input).toHaveValue("Call Ana");
  });

  it("completes a todo from its check", async () => {
    renderMe();
    const strip = await screen.findByRole("region", { name: "My todos" });
    fireEvent.click(await within(strip).findByRole("checkbox", { name: "Complete Review the PRs" }));
    await waitFor(() => expect(mockApi.patch).toHaveBeenCalledTimes(1));
    expect(mockApi.patch.mock.calls[0]![0]).toContain("t1");
  });

  it("a failed todos request shows the error with Retry in the strip and leaves the lanes alone", async () => {
    world.failUrl = /todo-items/;
    renderMe();
    const strip = await screen.findByRole("region", { name: "My todos" });
    expect(await within(strip).findByRole("button", { name: /retry/i })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId("lane-count-building")).toHaveTextContent("1"));
    world.failUrl = null;
    fireEvent.click(within(strip).getByRole("button", { name: /retry/i }));
    expect(await within(strip).findByText("Review the PRs")).toBeInTheDocument();
  });

  it("says so when nothing is pending, and keeps the quick add", async () => {
    world.todos = [];
    renderMe();
    const strip = await screen.findByRole("region", { name: "My todos" });
    expect(await within(strip).findByText("No pending todos")).toBeInTheDocument();
    expect(within(strip).getByRole("textbox", { name: "New todo" })).toBeInTheDocument();
  });
});
