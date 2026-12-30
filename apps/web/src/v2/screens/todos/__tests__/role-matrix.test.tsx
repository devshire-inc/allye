import { cleanup, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { MATRIX_ROLES, roleAuth, type MatrixRole } from "@v2/access/testing";

import type { TodoItem } from "@/services/todo.service";
import { renderWithProviders } from "@/test/render";

/**
 * Todos has no permission gate (BR-04, D-01, v1 parity: /todos has no route gate and no control reads a permission),
 * so GATES and gate-sources carry no entry. Every role must see the same rows and controls (AC-12).
 */
const h = vi.hoisted(() => ({
  auth: { current: {} as Record<string, unknown> },
  getView: vi.fn(),
  getCounts: vi.fn(),
  getTodos: vi.fn(),
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => h.auth.current }));
vi.mock("../data/use-local-today", () => ({ useLocalToday: () => ({ today: "2026-10-18", utcOffset: 0 }), readLocalToday: () => ({ today: "2026-10-18", utcOffset: 0 }) }));
vi.mock("@/services/todo.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/todo.service")>();
  return { ...actual, todoService: { ...actual.todoService, getView: h.getView, getCounts: h.getCounts, getTodos: h.getTodos } };
});

import { TodosScreen } from "../TodosScreen";

function todo(id: string, title: string): TodoItem {
  return {
    id,
    user_id: "u1",
    title,
    content: "",
    status: "pending",
    priority: "high",
    tags: [],
    created_at: "2026-10-01T00:00:00Z",
    updated_at: "2026-10-01T00:00:00Z",
    scheduled_for: "2026-10-18",
    closed_at: null,
    position: null,
    checklist_total: 0,
    checklist_done: 0,
    spec: null,
  } as TodoItem;
}

function renderAs(role: MatrixRole) {
  h.auth.current = { user: { id: "u1" }, ...roleAuth(role) };
  return renderWithProviders(<TodosScreen />, { routerProps: { initialEntries: ["/todos"] } });
}

/** Accessible names of every control on the screen, in DOM order. */
function controls(): string[] {
  return screen
    .getAllByRole("button")
    .map((b) => b.getAttribute("aria-label") ?? b.textContent ?? "")
    .concat(screen.queryAllByRole("textbox").map((t) => `textbox:${t.getAttribute("aria-label") ?? t.getAttribute("placeholder") ?? ""}`));
}

beforeEach(() => {
  window.localStorage.clear();
  h.getView.mockReset().mockResolvedValue({ items: [todo("t1", "Ship the release"), todo("t2", "Write the changelog")], next_cursor: null });
  h.getCounts
    .mockReset()
    .mockResolvedValue({ today: { total: 2, overdue: 0, now: 2, later: 0, closed_today: 0 }, upcoming: 0, someday: 0, logbook: 0, version: "v1" });
  h.getTodos.mockReset().mockResolvedValue([]);
});

describe("Todos role matrix (AC-12, BR-04, D-01)", () => {
  it.each(MATRIX_ROLES)("%s sees the rows and the full controls (no gate)", async (role) => {
    renderAs(role);
    expect((await screen.findAllByText("Ship the release")).length).toBeGreaterThan(0);
    expect((await screen.findAllByText("Write the changelog")).length).toBeGreaterThan(0);
    expect(screen.getByRole("heading", { level: 1, name: "todos" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New todo" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeInTheDocument();
  });

  it("renders identical rows and controls for every role", async () => {
    const seen: Record<string, { rows: string; controls: string[] }> = {};
    for (const role of MATRIX_ROLES) {
      renderAs(role);
      await screen.findAllByText("Ship the release");
      seen[role] = {
        rows: screen.getAllByText(/Ship the release|Write the changelog/).map((n) => n.textContent).join("|"),
        controls: controls(),
      };
      cleanup();
    }
    const [first, ...rest] = MATRIX_ROLES;
    expect(seen[first]!.controls.length).toBeGreaterThan(5);
    for (const role of rest) expect(seen[role], role).toEqual(seen[first]);
  });
});
