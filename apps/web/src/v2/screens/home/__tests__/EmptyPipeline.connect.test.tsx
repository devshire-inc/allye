import { MATRIX_ROLES, roleAuth } from "@v2/access/testing";
import { connectStore } from "@v2/shell";
import { fireEvent, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { teamScopeStore } from "@/lib/team-scope-store";
import { renderWithProviders } from "@/test/render";

import Dashboard from "../Dashboard";

/**
 * Home empty pipeline, Connect an agent (ALY-254.4, AC-29, D-18, NFR-06): the empty-pipeline panel gains a secondary
 * "Connect an agent" button that opens the connect dialog through the shell barrel, for every role (it does not depend
 * on the New epic permission). The existing copy and New epic action stay.
 */
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const mockApi = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock("@/services/api", () => ({ default: mockApi }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));

const page = (items: unknown[]) => ({
  data: { data: { statusCode: 200, message: "ok", data: items, pagination: { limit: 20, offset: 0, total: items.length } } },
});

describe("Home empty pipeline: Connect an agent (AC-29)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    connectStore.reset();
    teamScopeStore.setReady("team-own", true);
    mockApi.get.mockImplementation((url: string) =>
      Promise.resolve(url.startsWith("/api/todo-items") ? { data: { data: [] } } : page([])),
    );
  });

  it("opens the dialog on the last harness and keeps the copy and New epic", async () => {
    window.localStorage.setItem("allye:connect:harness", "codex");
    auth.current = { ...roleAuth("admin"), user: { id: "u1", name: "Test User" } };
    renderWithProviders(<Dashboard />);
    const panel = await screen.findByRole("region", { name: "Empty pipeline" });
    expect(within(panel).getByText(/Every lane collapses/)).toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: "New epic" })).toBeInTheDocument();
    const connect = within(panel).getByRole("button", { name: "Connect an agent" });
    expect(connectStore.getState().open).toBe(false);
    fireEvent.click(connect);
    expect(connectStore.getState().open).toBe(true);
    expect(connectStore.getState().harness).toBe("codex");
  });

  it.each(MATRIX_ROLES)("is offered to %s, also without the New epic permission", async (role) => {
    auth.current = { ...roleAuth(role), user: { id: "u1", name: "Test User" } };
    const view = renderWithProviders(<Dashboard />);
    const panel = await screen.findByRole("region", { name: "Empty pipeline" });
    expect(within(panel).getByRole("button", { name: "Connect an agent" })).toBeInTheDocument();
    view.unmount();
  });
});
