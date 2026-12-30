import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Link, Outlet } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Skills through the real App route table (ALY-75.10; BR-06 switch, AC-06). Only the
// providers and guards are stubbed; skills is registered as v2-ready like a fresh boot.
vi.mock("@/lib/desktop", () => ({ isDesktop: () => false, isElectron: () => false }));
vi.mock("@/hooks/use-theme", () => ({
  ThemeProvider: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/contexts/auth.context", () => ({
  AuthProvider: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  useAuth: () => ({ permissions: [], user: { id: "u1" }, team: { id: "t1" }, currentTeamId: "t1", isAuthenticated: true }),
}));
vi.mock("@/contexts/sse.context", () => ({
  SSEProvider: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/contexts/sudo.context", () => ({
  SudoProvider: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/components/auth/ProtectedRoute", () => ({
  ProtectedRoute: () => <Outlet />,
  GuestRoute: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));
// The real AppShell mounts the ConfirmProvider the screens rely on; the stub keeps that and the Outlet.
vi.mock("@v2/shell/AppShell", async () => {
  const { ConfirmProvider } = await vi.importActual<{ ConfirmProvider: React.ComponentType<{ children?: React.ReactNode }> }>("@v2/ui");
  return {
    AppShell: () => (
      <ConfirmProvider>
        <div data-testid="app-shell"><Link to="/todos">shell to todos</Link><Outlet /></div>
      </ConfirmProvider>
    ),
  };
});

vi.mock("@/hooks/use-media-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-media-query")>()),
  useMediaQuery: () => true,
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

// The lazy v2 Todos screen is a marker: the discard test only needs a destination route.
vi.mock("@v2/screens/todos/TodosScreen", () => ({ default: () => <div data-testid="v2-todos" /> }));

const svc = vi.hoisted(() => ({
  listAuthorized: vi.fn(), getById: vi.fn(), create: vi.fn(), update: vi.fn(), restoreRevision: vi.fn(), listRevisions: vi.fn(), trash: vi.fn(),
}));
vi.mock("@/services/skills.service", () => ({ skillsService: svc }));

import App from "../App";

const alpha = {
  id: "s1", slug: "s1", name: "Alpha skill", description: "About alpha", content: "# body", scope: "personal", category: "testing",
  version: "1.0.0", authorId: "u1", owner: { id: "u1", name: "Bento" }, isActive: true, sourceType: "custom", sourceRepo: null,
  sourcePath: null, sourceCommit: null, sourceUrl: null, importedAt: null, supportedAgents: [],
  createdAt: "2026-01-02T00:00:00Z", updatedAt: "2026-01-03T00:00:00Z", capabilities: { view: true, edit: true },
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  svc.listAuthorized.mockResolvedValue({ data: [alpha], total: 1, limit: 20, offset: 0 });
  svc.getById.mockResolvedValue(alpha);
  svc.listRevisions.mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  window.history.pushState({}, "", "/");
});

const open = (path: string) => {
  window.history.pushState({}, "", `/hq${path}`);
  return render(<App />);
};

describe("Skills through the real route table (BR-06)", () => {
  it("/skills renders the v2 library inside the shell", async () => {
    open("/skills");
    // First render of the lazy screen pays a cold module transform (~1.4 s under load, measured; ~20 ms warm): this first lookup gets a longer timeout.
    const link = await screen.findByRole("link", { name: /Alpha skill/ }, { timeout: 10_000 });
    expect(screen.getByTestId("app-shell")).toContainElement(link);
    expect(window.location.pathname).toBe("/hq/skills");
  });

  it("deep link /skills/:id on a cold load renders the v2 detail inside the shell", async () => {
    open("/skills/s1");
    const doc = await screen.findByRole("region", { name: "Skill document" });
    expect(screen.getByTestId("app-shell")).toContainElement(doc);
    expect(await screen.findByRole("heading", { name: /Alpha skill/ })).toBeInTheDocument();
    expect(svc.getById).toHaveBeenCalledWith("s1");
  });

  it.each(["/skills", "/skills/s1"])("%s ignores a stale value of the retired UI keys (AC-02)", async (path) => {
    localStorage.setItem("allye_ui_version", "v1");
    localStorage.setItem("allye_ui_route_overrides", JSON.stringify({ skills: "v1" }));
    open(path);
    const marker = path === "/skills" ? await screen.findByRole("link", { name: /Alpha skill/ }) : await screen.findByRole("region", { name: "Skill document" });
    expect(screen.getByTestId("app-shell")).toContainElement(marker);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a dirty skill form asks 'Discard changes?' before a navigation to another route, and Discard proceeds", async () => {
    const user = userEvent.setup();
    open("/skills");
    await user.click(await screen.findByRole("button", { name: "New skill" }));
    await user.type(await screen.findByRole("textbox", { name: /^Name/ }), "draft");
    await user.click(screen.getByRole("link", { name: "shell to todos" }));
    expect(await screen.findByText("Discard changes?")).toBeInTheDocument();
    expect(window.location.pathname).toBe("/hq/skills");
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.getByRole("textbox", { name: /^Name/ })).toHaveValue("draft");
    await user.click(screen.getByRole("link", { name: "shell to todos" }));
    await user.click(await screen.findByRole("button", { name: "Discard changes" }));
    expect(await screen.findByTestId("v2-todos")).toBeInTheDocument();
    expect(window.location.pathname).toBe("/hq/todos");
  });
});
