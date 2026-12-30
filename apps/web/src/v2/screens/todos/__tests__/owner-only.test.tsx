import { AxiosError, type AxiosResponse } from "axios";
import { screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TodoItem } from "@/services/todo.service";
import { renderWithProviders } from "@/test/render";

/**
 * Todos are strictly per user (D-01, BR-01, AC-12): a second account in the same session (same QueryClient) never
 * sees the first account's cached todos, counts or checklist, and the screen renders only ids the current user's
 * queries returned. Keys are ["todos", userId, ...] (ALY-148), the auth user is the real `useTodoUserId` input.
 */
const A_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const UNKNOWN_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const h = vi.hoisted(() => ({
  user: { current: { id: "user-a" } as { id: string } | null },
  getView: vi.fn(),
  getCounts: vi.fn(),
  getTodos: vi.fn(),
  getTodo: vi.fn(),
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => ({ user: h.user.current }) }));
vi.mock("../data/use-local-today", () => ({ useLocalToday: () => ({ today: "2026-10-18", utcOffset: 0 }), readLocalToday: () => ({ today: "2026-10-18", utcOffset: 0 }) }));
vi.mock("@/services/todo.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/todo.service")>();
  return { ...actual, todoService: { ...actual.todoService, getView: h.getView, getCounts: h.getCounts, getTodos: h.getTodos, getTodo: h.getTodo } };
});

import { TodosScreen } from "../TodosScreen";

function todo(id: string, title: string, partial: Partial<TodoItem> = {}): TodoItem {
  return {
    id,
    user_id: "x",
    title,
    content: "",
    status: "pending",
    priority: "medium",
    tags: [],
    created_at: "2026-10-01T00:00:00Z",
    updated_at: "2026-10-01T00:00:00Z",
    scheduled_for: "2026-10-18",
    closed_at: null,
    position: null,
    checklist_total: 0,
    checklist_done: 0,
    spec: null,
    ...partial,
  } as TodoItem;
}

const A_TODO = todo(A_ID, "Alice private plan", {
  checklist_total: 1,
  checklist_done: 0,
  checklist: [{ id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", text: "Alice secret step", done: false, position: 0, done_at: null }] as never,
});
const B_TODO = todo(B_ID, "Bob own task");

function counts(total: number, version: string) {
  return { today: { total, overdue: 0, now: total, later: 0, closed_today: 0 }, upcoming: 0, someday: 0, logbook: 0, version };
}

function notFound(): AxiosError {
  const config = { url: "/api/todo-items", method: "get" } as never;
  const response = {
    status: 404,
    data: { requestId: "req-1", error: { statusCode: 404, message: { code: "TODO_NOT_FOUND", message: "SERVER-LEAK Alice private plan" } } },
    headers: {},
    config,
    statusText: "",
  } as AxiosResponse;
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", config, {}, response);
}

const isA = () => h.user.current?.id === "user-a";

beforeEach(() => {
  window.localStorage.clear();
  h.user.current = { id: "user-a" };
  h.getView.mockReset().mockImplementation(async () => ({ items: isA() ? [A_TODO] : [B_TODO], next_cursor: null }));
  h.getCounts.mockReset().mockImplementation(async () => (isA() ? counts(41, "va") : counts(2, "vb")));
  h.getTodos.mockReset().mockResolvedValue([]);
  h.getTodo.mockReset().mockImplementation(async (id: string) => {
    if (isA() && id === A_ID) return A_TODO;
    if (!isA() && id === B_ID) return B_TODO;
    throw notFound();
  });
});

function userKeys(client: { getQueryCache: () => { getAll: () => { queryKey: readonly unknown[] }[] } }, userId: string) {
  return client.getQueryCache().getAll().filter((q) => q.queryKey[0] === "todos" && q.queryKey[1] === userId);
}

describe("Todos owner-only cache isolation (AC-12, D-01)", () => {
  it("never shows user A's todos or counts to user B after switching account in the same session", async () => {
    const { rerender, queryClient } = renderWithProviders(<TodosScreen />, { routerProps: { initialEntries: ["/todos"] } });
    await screen.findAllByText("Alice private plan");
    await waitFor(() => expect(document.body.textContent).toContain("41"));
    expect(userKeys(queryClient, "user-a").length).toBeGreaterThan(0);

    h.user.current = { id: "user-b" };
    rerender(<TodosScreen />);
    // the very first render for B shows none of A's data
    expect(screen.queryByText("Alice private plan")).toBeNull();
    await screen.findAllByText("Bob own task");
    await waitFor(() => expect(userKeys(queryClient, "user-a")).toHaveLength(0));
    expect(screen.queryByText("Alice private plan")).toBeNull();
    expect(document.body.textContent).not.toContain("41");
    expect(userKeys(queryClient, "user-b").length).toBeGreaterThan(0);
  });

  it("drops A's cache when signing out and never serves it to the next sign-in", async () => {
    const { rerender, queryClient } = renderWithProviders(<TodosScreen />, { routerProps: { initialEntries: ["/todos"] } });
    await screen.findAllByText("Alice private plan");

    h.user.current = null;
    rerender(<TodosScreen />);
    await waitFor(() => expect(userKeys(queryClient, "user-a")).toHaveLength(0));
    expect(screen.queryByText("Alice private plan")).toBeNull();

    h.user.current = { id: "user-b" };
    rerender(<TodosScreen />);
    await screen.findAllByText("Bob own task");
    expect(screen.queryByText("Alice private plan")).toBeNull();
  });

  it("never shows A's open detail or checklist to B (neutral not-found, no title, no step)", async () => {
    const { rerender } = renderWithProviders(<TodosScreen />, { routerProps: { initialEntries: [`/todos?todo=${A_ID}`] } });
    expect(await screen.findByText("Alice secret step")).toBeInTheDocument();

    h.user.current = { id: "user-b" };
    rerender(<TodosScreen />);
    expect(screen.queryByText("Alice secret step")).toBeNull();
    expect(await screen.findByText("Todo not found")).toBeInTheDocument();
    await waitFor(() => expect(h.getTodo).toHaveBeenCalledWith(A_ID));
    expect(document.body.textContent).not.toContain("Alice secret step");
    expect(document.body.textContent).not.toContain("SERVER-LEAK");
  });
});

describe("Todos renders only ids the current user's queries returned (D-01, BR-01)", () => {
  it("shows the neutral not-found for a foreign ?todo= id, identical to an unknown id", async () => {
    h.user.current = { id: "user-b" };
    const foreign = renderWithProviders(<TodosScreen />, { routerProps: { initialEntries: [`/todos?todo=${A_ID}`] } });
    expect(await screen.findByText("Todo not found")).toBeInTheDocument();
    await screen.findAllByText("Bob own task");
    expect(document.body.textContent).not.toContain("Alice private plan");
    expect(document.body.textContent).not.toContain(A_ID);
    const foreignText = document.body.textContent;
    foreign.unmount();

    renderWithProviders(<TodosScreen />, { routerProps: { initialEntries: [`/todos?todo=${UNKNOWN_ID}`] } });
    expect(await screen.findByText("Todo not found")).toBeInTheDocument();
    await screen.findAllByText("Bob own task");
    expect(document.body.textContent).toBe(foreignText);
  });
});
